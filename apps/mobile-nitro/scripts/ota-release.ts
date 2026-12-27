// oxlint-disable effecttsgo/node-builtin-import -- a build step script, not app code.
// Names the native side of the fork's Android app, so an over-the-air update reaches only an APK
// that can run it. The runtime version hashes three things:
//   - native-fingerprint.ts: Kotlin, C++, Gradle files, native modules, Nitro UI and Hermes versions
//   - the framework JavaScript that a Release build compiles to C, which the bundle must match exactly
//   - every image and font the bundle names, since the renderer finds them only among the resources
//
// Run after `vp run prepare:native`, and `check` after `assembleRelease`:
//   node scripts/ota-release.ts write <channel>         writes the asset the APK embeds
//   node scripts/ota-release.ts bundle <main.js>        bundles this checkout, prints its runtime version
//   node scripts/ota-release.ts check <apk>             fails unless the APK embeds what Gradle built
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { hashTree, nativeFingerprint } from "./native-fingerprint.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const asset = NodePath.join(root, "android/app/src/main/assets/t3-update.json");
const gradleOutput = NodePath.join(root, ".nitro/android/runtime-build/generated/nitroUI");
const expoProject = "fd29666e-aaba-4835-86a6-fb34063c496e";

function runtimeVersion(framework: string, images: string): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(nativeFingerprint("android", NodePath.resolve(root, "../..")))
    .update(NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(framework)).digest("hex"))
    .update(hashTree(images));
  return `nitro-${hash.digest("hex")}`;
}

function bundle(output: string | undefined): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nitro-ota-"));
  try {
    const main = NodePath.join(directory, "main.js");
    const images = NodePath.join(directory, "images");
    const framework = NodePath.join(directory, "framework.c");
    NodeChildProcess.execFileSync(
      NodePath.join(root, "node_modules/.bin/nitro-ui"),
      ["bundle", "--root", root, "--platform", "android", "--release"].concat(
        ["--output", main, "--android-assets-dir", images],
        ["--static-framework-output", framework],
      ),
      { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
    );
    if (output !== undefined) NodeFS.copyFileSync(main, output);
    return runtimeVersion(framework, images);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

const [command, argument] = process.argv.slice(2);
if (command === "write" && argument !== undefined) {
  const update = { projectId: expoProject, channel: argument, runtimeVersion: bundle(undefined) };
  NodeFS.mkdirSync(NodePath.dirname(asset), { recursive: true });
  NodeFS.writeFileSync(asset, `${JSON.stringify(update)}\n`);
  console.log(update.runtimeVersion);
} else if (command === "bundle" && argument !== undefined) {
  console.log(bundle(NodePath.resolve(argument)));
} else if (command === "check" && argument !== undefined) {
  const embedded = NodeChildProcess.execFileSync("unzip", [
    "-p",
    argument,
    "assets/t3-update.json",
  ]);
  const built = runtimeVersion(
    NodePath.join(gradleOutput, "framework/release/NitroUIFramework.c"),
    NodePath.join(gradleOutput, "images/release"),
  );
  NodeAssert.equal(JSON.parse(embedded.toString()).runtimeVersion, built);
  console.log(built);
} else {
  console.error(
    "Usage: node scripts/ota-release.ts <write <channel> | bundle <file> | check <apk>>",
  );
  process.exitCode = 1;
}
