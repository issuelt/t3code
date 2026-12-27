// Signs a Nitro bundle for the Android app's over-the-air updates, before anything from npm runs.
// Needs OTA_SIGNING_KEY, a P-256 key as PEM. publish-ota.cjs uploads the folder this writes.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, createPublicKey, sign, verify } = require("node:crypto");
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const usage = `Usage: sign-ota.cjs release <apk> <version> <folder>
       sign-ota.cjs bundle <main.js> <channel> <runtime version> <version> <version code> <folder> [none | forged]`;
const kotlin =
  "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/com/margelo/nitro/app/t3platform";
const [, appKey] = /RELEASE_KEY =\s+"([^"]+)"/.exec(
  readFileSync(join(__dirname, "../..", kotlin, "ForkUpdateSignature.kt"), "utf8"),
);

const hashOf = (bundle) => createHash("sha256").update(bundle).digest("base64url");

// The app rebuilds this text from Expo's answer (ForkUpdateSignature.kt).
function signedText(update, hash) {
  return Buffer.from(
    [
      "t3code-ota-v1",
      `bundle ${hash}`,
      `runtime ${update.runtimeVersion}`,
      `channel ${update.channel}`,
      `version ${update.version}`,
      `version-code ${update.versionCode}`,
    ].join("\n"),
  );
}

/** Whether an installed release accepts this update. */
function isTrusted(update, hash) {
  if (typeof update.signature !== "string") return false;
  const key = createPublicKey({ key: Buffer.from(appKey, "base64"), type: "spki", format: "der" });
  return verify("sha256", signedText(update, hash), key, Buffer.from(update.signature, "base64"));
}

module.exports = { hashOf, isTrusted };

function write(folder, bundle, update) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "main.js"), bundle);
  writeFileSync(join(folder, "update.json"), JSON.stringify(update));
}

function signature(update, bundle) {
  const text = signedText(update, hashOf(bundle));
  return sign("sha256", text, process.env.OTA_SIGNING_KEY).toString("base64");
}

function main([command, ...args]) {
  if (command === "bundle") {
    const [file, channel, runtimeVersion, version, code, folder, broken] = args;
    // Only a released APK may reach installed apps.
    assert.notEqual(channel, "fork");
    const bundle = readFileSync(file);
    const update = { channel, runtimeVersion, version, versionCode: Number(code) };
    // "forged" is signed, but for another build than the one it claims to be.
    const signed =
      broken === "forged" ? { ...update, versionCode: update.versionCode - 1 } : update;
    if (broken !== "none") update.signature = signature(signed, bundle);
    write(folder, bundle, update);
    return;
  }
  assert.equal(command, "release", usage);
  const [apk, version, folder] = args;
  const embedded = (name) =>
    execFileSync("unzip", ["-p", apk, `assets/${name}`], { maxBuffer: 256 * 1024 * 1024 });
  const { channel, runtimeVersion } = JSON.parse(embedded("t3-update.json"));
  assert.equal(channel, "fork");
  assert.match(runtimeVersion, /^nitro-[0-9a-f]{64}$/);
  const versionCode = Number(/^\d+\.\d+\.\d+-nightly\.\d{8}\.([1-9]\d*)$/.exec(version)?.[1]);
  assert(Number.isSafeInteger(versionCode), `Unexpected version ${version}`);
  const bundle = embedded("main.js");
  const update = { channel, runtimeVersion, version, versionCode };
  update.signature = signature(update, bundle);
  assert(isTrusted(update, hashOf(bundle)), "The app trusts another key");
  write(folder, bundle, update);
}

if (require.main === module) main(process.argv.slice(2));
