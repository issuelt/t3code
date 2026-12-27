// Publishes a Nitro bundle to the fork's Expo project, for the Android app's over-the-air updates.
// Needs EXPO_TOKEN and EAS, the path of an installed eas-cli.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const usage = `Usage: publish-ota.cjs release <apk> <version>
       publish-ota.cjs bundle <main.js> <channel> <runtime version> <version> <version code>
       publish-ota.cjs delete <update group>...`;
const projectId = "fd29666e-aaba-4835-86a6-fb34063c496e";
const url = `https://u.expo.dev/${projectId}`;

// EAS reads an Expo app's config and the folder its own bundler would have written.
function project(update) {
  const directory = mkdtempSync(join(tmpdir(), "t3-ota-"));
  const write = (name, value) => writeFileSync(join(directory, name), JSON.stringify(value));
  // EAS CLI adds expo-updates to a project that does not name it. Nothing gets installed.
  write("package.json", { name: "t3-code", private: true, dependencies: { "expo-updates": "*" } });
  write("app.json", {
    expo: {
      name: "T3 Code",
      slug: "t3-code",
      owner: "eyeveil",
      version: update.version,
      runtimeVersion: update.runtimeVersion,
      updates: { url },
      android: { package: "com.t3tools.t3code.preview", versionCode: update.versionCode },
      extra: { eas: { projectId } },
    },
  });
  mkdirSync(join(directory, "dist"));
  if (update.bundle) copyFileSync(update.bundle, join(directory, "dist/main.js"));
  write("dist/metadata.json", {
    version: 0,
    bundler: "metro",
    fileMetadata: { android: { bundle: "main.js", assets: [] } },
  });
  return directory;
}

function eas(directory, args) {
  const output = execFileSync(process.env.EAS, [...args, "--non-interactive", "--json"], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, EAS_NO_VCS: "1", EAS_SKIP_AUTO_FINGERPRINT: "1" },
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 10 * 60_000,
  });
  return JSON.parse(output.slice(output.search(/^[[{]/m)));
}

/** What the server offers an installed app now, or null. */
async function served({ channel, runtimeVersion }) {
  const response = await fetch(url, {
    headers: {
      accept: "multipart/mixed",
      "expo-platform": "android",
      "expo-protocol-version": "1",
      "expo-channel-name": channel,
      "expo-runtime-version": runtimeVersion,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 204) return null;
  const body = await response.text();
  assert.equal(response.status, 200, `Expo answered ${response.status}: ${body.slice(0, 200)}`);
  const manifest = /name="manifest"[^]*?\r\n\r\n([^]*?)\r\n--/.exec(body);
  return manifest && JSON.parse(manifest[1]);
}

async function publish(update) {
  const hash = createHash("sha256").update(readFileSync(update.bundle)).digest("base64url");
  const code = (manifest) => manifest?.extra.expoClient.android?.versionCode ?? 0;
  const isOurs = (manifest) =>
    manifest?.launchAsset.hash === hash && code(manifest) === update.versionCode;
  const before = await served(update);
  if (isOurs(before)) {
    console.error(`${update.version} is already published`);
    return before.metadata.updateGroup;
  }
  assert(code(before) < update.versionCode, `Expo already offers build ${code(before)}`);
  // EAS uploads the file first and creates the update last, in one request.
  const target = ["--channel", update.channel, "--message", update.version];
  const published = eas(
    project(update),
    ["update", "--skip-bundler", "--input-dir", "dist", "--platform", "android"].concat(target),
  );
  for (let attempt = 1; ; attempt++) {
    const after = await served(update);
    if (isOurs(after)) return after.metadata.updateGroup;
    assert(attempt < 10, `Expo does not serve ${update.version} yet: ${JSON.stringify(published)}`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

async function main([command, ...args]) {
  if (command === "delete") {
    const directory = project({ version: "0.0.0", runtimeVersion: "none", versionCode: 1 });
    for (const group of args) eas(directory, ["update:delete", group]);
    return;
  }
  if (command === "bundle") {
    const [bundle, channel, runtimeVersion, version, code] = args;
    // Only a released APK may reach installed apps.
    assert.notEqual(channel, "fork");
    const update = { bundle, channel, runtimeVersion, version, versionCode: Number(code) };
    console.log(await publish(update));
    return;
  }
  assert.equal(command, "release", usage);
  const [apk, version] = args;
  const embedded = (name) =>
    execFileSync("unzip", ["-p", apk, `assets/${name}`], { maxBuffer: 256 * 1024 * 1024 });
  const app = JSON.parse(embedded("t3-update.json"));
  assert.equal(app.projectId, projectId);
  assert.equal(app.channel, "fork");
  assert.match(app.runtimeVersion, /^nitro-[0-9a-f]{64}$/);
  const versionCode = Number(/^\d+\.\d+\.\d+-nightly\.\d{8}\.([1-9]\d*)$/.exec(version)?.[1]);
  assert(Number.isSafeInteger(versionCode), `Unexpected version ${version}`);
  const bundle = join(mkdtempSync(join(tmpdir(), "t3-ota-")), "main.js");
  writeFileSync(bundle, embedded("main.js"));
  const group = await publish({ ...app, bundle, version, versionCode });
  console.log(`Published ${version} to ${app.channel} for ${app.runtimeVersion}, group ${group}`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
