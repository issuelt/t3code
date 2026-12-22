import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { EnvironmentToolkit } from "./tools.ts";

// What `t3_environment_read` on fork main (before environmentName and threadGroupsEnabled) returns.
const olderPeerRead = {
  environmentId: "environment:older",
  label: "Older box",
  serverVersion: "0.1.9-nightly.20261218.236",
  platform: { os: "linux", arch: "x64" },
  preferences: {
    newWorktreesStartFromOrigin: true,
    enableProviderUpdateChecks: true,
    backgroundActivity: { profile: "balanced" },
    sourceControlWritingStyle: {
      mode: "auto",
      followChangeRequestTemplates: true,
      customInstructions: "",
      truncated: false,
    },
  },
};

it("leaves out the preferences an older linked machine does not report", () => {
  const { successSchema } = EnvironmentToolkit.tools.t3_environment_read;
  // The forwarder decodes the linked machine's answer with this schema before the agent sees it.
  const read = Schema.decodeUnknownSync(successSchema)(olderPeerRead);
  expect(read.preferences).not.toHaveProperty("threadGroupsEnabled");
  expect(read.preferences).not.toHaveProperty("environmentName");
  const reported = Schema.encodeSync(successSchema)(read);
  expect(reported.preferences).not.toHaveProperty("threadGroupsEnabled");
  expect(reported.preferences).not.toHaveProperty("environmentName");
});
