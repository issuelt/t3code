import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import type { Reporter } from "vite-plus/test/node";
import server from "../vite.config.ts";

const cases = {
  "home/HomeService": [
    "deduplicates each approval when rediscovered in a different group",
    "a resolved peer approval stays resolved after a second unlink",
    "starting fresh preserves pending approvals without copying history or waking Home",
    "keeps individual approval details distinct and invalidates cleared rows across clients",
    "records routine work and delivers requested outcomes once across retries and fresh Home",
    "returns the latest answer when a send references an older request",
    "leaves a failed request to its correlated reply",
    "retries a committed batch with the original command and body after a lost acknowledgement",
  ],
  "home/HomeRemoteRequests": [
    "groups only the linked requests answered by a failed continuation",
    "follows a request still owed an answer again after a restart",
    "reports terminal failure with a source link even if the last reply was progress",
  ],
  "orchestration-v2/DelegatedCompletionDelivery": [
    "returns a restarted request's answer from its continuation",
    "persists requester results with terminal events and delivers a retried response once",
  ],
  "orchestration-v2/ThreadLaunchService": [
    "Home rejects a delayed direct answer after its worker fails",
    "Home rejects a delayed direct answer after its worker fails with 2 requests",
    "Home rejects a delayed direct answer after its worker fails with 4 requests",
    "Home records local and linked sends without creating a message or run",
    "uses one outcome across linked results and automatic replies in either order",
    "replaying a changed decision after clear returns the original receipt without restoring its text",
  ],
  "workflows/WorkflowStore": [
    "claims only the failed step attempt still alone at the journal update",
  ],
  "workflows/Workflows": [
    "ordinary Resume rejects a replaced attempt even when the pause fields match",
    "a failing step pauses its run, and resuming runs that step again and nothing before it",
    "a run that pauses gives its place back, and once resumed queues for it again",
    "a delayed Resume cannot claim the later failure reached by a targeted retry",
    "a pool grant committed before a restart preserves a requested resume",
  ],
};

const names = Object.values(cases).flat();
export default defineConfig({
  ...server,
  test: {
    ...server.test,
    include: Object.keys(cases).map((file) => `src/${file}.test.ts`),
    testNamePattern: new RegExp(`(${names.map(RegExp.escape).join("|")})$`),
    allowOnly: false,
    cache: false,
    maxWorkers: 1,
    reporters: [
      "verbose",
      {
        onTestRunEnd(modules, _errors, reason) {
          if (reason !== "passed") return;
          // Vitest accepts a partial match when one required case disappears or is skipped.
          const passed = new Set(
            modules.flatMap((file) =>
              Array.from(file.children.allTests("passed"), (test) => test.name),
            ),
          );
          const missing = names.filter((name) => !passed.has(name));
          if (missing.length)
            throw new Error("Required Home checks did not pass:\n" + missing.join("\n"));
        },
      } satisfies Reporter,
    ],
  },
});
