// Publishes a bundle that sign-ota.cjs signed to the fork's Expo project. Never give it the signing
// key: it runs eas-cli. Needs EXPO_TOKEN and EAS, the path of an installed eas-cli.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { hashOf, isTrusted } = require("./sign-ota.cjs");

const usage = `Usage: publish-ota.cjs publish <folder from sign-ota.cjs>
       publish-ota.cjs channel <name>
       publish-ota.cjs delete <update group>...`;
const projectId = "fd29666e-aaba-4835-86a6-fb34063c496e";
// The app stops a larger download (ForkUpdates.kt).
const maxBundleBytes = 64 * 1024 * 1024;
const url = `https://u.expo.dev/${projectId}`;
const nothing = { version: "0.0.0", runtimeVersion: "none", versionCode: 1 };

// EAS reads an Expo app's config and the folder its own bundler would have written.
function project(update, bundle = "") {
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
      extra: { eas: { projectId }, signature: update.signature },
    },
  });
  mkdirSync(join(directory, "dist"));
  writeFileSync(join(directory, "dist/main.js"), bundle);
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
  return output.trim();
}

function ask({ channel, runtimeVersion }) {
  return fetch(url, {
    headers: {
      accept: "multipart/mixed",
      "expo-platform": "android",
      "expo-protocol-version": "1",
      "expo-channel-name": channel,
      "expo-runtime-version": runtimeVersion,
    },
    signal: AbortSignal.timeout(30_000),
  });
}

/** What the server offers an installed app now, or null. */
async function served({ channel, runtimeVersion }) {
  const response = await ask({ channel, runtimeVersion });
  if (response.status === 204) return null;
  const body = await response.text();
  assert.equal(response.status, 200, `Expo answered ${response.status}: ${body.slice(0, 200)}`);
  const part = /name="manifest"[^]*?\r\n\r\n([^]*?)\r\n--/.exec(body);
  if (!part) return null;
  const { extra, launchAsset, metadata } = JSON.parse(part[1]);
  const { android, extra: own, version } = extra.expoClient;
  return {
    channel,
    runtimeVersion,
    version,
    versionCode: android?.versionCode ?? 0,
    signature: own?.signature,
    hash: launchAsset.hash,
    group: metadata.updateGroup,
  };
}

async function publish(folder) {
  const update = JSON.parse(readFileSync(join(folder, "update.json"), "utf8"));
  const bundle = readFileSync(join(folder, "main.js"));
  assert(bundle.length <= maxBundleBytes, `The bundle has ${bundle.length} bytes`);
  const hash = hashOf(bundle);
  const isRelease = update.channel === "fork";
  if (isRelease) assert(isTrusted(update, hash), "No installed app would accept this update");
  // Phones refuse an update with a wrong signature, so one that got there first does not count.
  const counts = (other) =>
    other !== null &&
    (other.signature === update.signature || !isRelease || isTrusted(other, other.hash));
  const isOurs = (other) =>
    counts(other) && other.hash === hash && other.versionCode === update.versionCode;
  const before = await served(update);
  if (isRelease && isOurs(before)) return before.group;
  assert(
    !counts(before) || before.versionCode < update.versionCode,
    `Expo already offers build ${before?.versionCode}`,
  );
  // EAS uploads the file first and creates the update last, in one request.
  const target = ["--channel", update.channel, "--message", update.version];
  const answer = eas(
    project(update, bundle),
    ["update", "--skip-bundler", "--input-dir", "dist", "--platform", "android"].concat(target),
  );
  for (let attempt = 1; ; attempt++) {
    const after = await served(update);
    if (isOurs(after) && after.signature === update.signature) return after.group;
    assert(attempt < 10, `Expo does not serve ${update.version} yet. EAS said: ${answer}`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

async function main([command, ...args]) {
  if (command === "channel") {
    const [channel] = args;
    assert.notEqual(channel, "fork");
    const { status } = await ask({ channel, runtimeVersion: "none" });
    if (status === 404) eas(project(nothing), ["channel:create", channel]);
  } else if (command === "delete") {
    const directory = project(nothing);
    for (const group of args) eas(directory, ["update:delete", group]);
  } else {
    assert.equal(command, "publish", usage);
    console.log(await publish(args[0]));
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
