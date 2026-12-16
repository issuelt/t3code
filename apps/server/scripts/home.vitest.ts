import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import type { Reporter } from "vite-plus/test/node";
import server from "../vite.config.ts";

const cases = {
  "home/HomeService": [
    "catch-up keeps offline evidence scoped by host and ignores answered or reviewed items",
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
    "holds the first reply across known same-run requests before a wait returns: direct",
    "holds the first reply across known same-run requests before a wait returns: signal",
    "a denied timeline cannot close a concurrent answer: same run",
    "a denied timeline cannot close a concurrent answer: continuation",
    "a denied timeline cannot close a concurrent answer: held reply",
    "a denied timeline retries only unresolved reads after restart: unread",
    "a denied timeline retries only unresolved reads after restart: receipt",
    "a denied timeline retries only unresolved reads after restart: subagent",
    "a denied timeline retries only unresolved reads after restart: correlated send",
    "counts a restart's continuation of a requested run there as its answer",
    "delivers the held independent reply after a restart",
    "keeps the ancestor of a failed continuation, reverse registration false, original first true",
    "keeps the ancestor of a failed continuation, reverse registration false, original first false",
    "keeps the ancestor of a failed continuation, reverse registration true, original first true",
    "keeps the ancestor of a failed continuation, reverse registration true, original first false",
    "a stale linked reply id must not close an unrelated request",
    "a recorded send does not swallow the requested reply",
    "groups only the linked requests answered by a failed continuation",
    "follows a request still owed an answer again after a restart",
    "reports terminal failure with a source link even if the last reply was progress",
  ],
  "home/homeWatch": [
    "surfaces pending manual approvals on the first observation without replaying history",
    "reconciles unresolved launch attention with no cursor, including after restart",
    "reports a pending request once across runs, and a new one again",
    "skips completions the user started or steered",
    "reports a failed run once",
    "reconciles offline outcomes on the first look at an existing watch",
  ],
  "orchestration-v2/DelegatedCompletionDelivery": [
    "returns a restarted request's answer from its continuation",
    "persists requester results with terminal events and delivers a retried response once",
  ],
  "orchestration-v2/ThreadLaunchService.fork": [
    "recovers the reserved Home reply with a denied timeline: before dispatch",
    "recovers the reserved Home reply with a denied timeline: after acceptance",
    "recovers the reserved Home reply with a denied timeline: legacy acceptance",
    "recovers the reserved Home reply with a denied timeline: legacy key only",
    "holds a delayed signal when the watcher reports failure before the peer identifies the continuation",
    "holds a delayed direct reply when the watcher reports failure before the peer identifies the continuation",
    "reconciles a refused wait and protects the first signal through a restart during delivery",
    "reconciles a refused wait and protects the first direct through a restart during delivery",
    "holds an unresolved older reply across a linked failure and closes only confirmed ancestors, continuation registered first false",
    "holds an unresolved older reply across a linked failure and closes only confirmed ancestors, continuation registered first true",
    "a refusal before the watcher leaves the failure and any independent answer deliverable: same run",
    "a refusal before the watcher leaves the failure and any independent answer deliverable: independent run",
    "shares the first successful continuation receipt across both run IDs: held",
    "shares the first successful continuation receipt across both run IDs: original signal",
    "shares the first successful continuation receipt across both run IDs: terminal signal",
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
          const missing = Object.entries(cases).flatMap(([file, required]) => {
            const path = `src/${file}.test.ts`;
            const suite = modules.find((entry) => entry.moduleId.endsWith(`/${path}`));
            const passed = new Set(
              Array.from(suite?.children.allTests("passed") ?? [], (test) => test.name),
            );
            return required.filter((name) => !passed.has(name)).map((name) => `${path}: ${name}`);
          });
          if (missing.length)
            throw new Error("Required Home checks did not pass:\n" + missing.join("\n"));
        },
      } satisfies Reporter,
    ],
  },
});
