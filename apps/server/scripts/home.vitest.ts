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
    "returns the run's own answer to Home whatever it sent on the way",
    "leaves a failed request to its correlated reply",
    "retries a committed batch with the original command and body after a lost acknowledgement",
  ],
  "home/HomeRemoteRequests": [
    "a denied timeline retries only unresolved reads after restart: unread",
    "a denied timeline retries only unresolved reads after restart: subagent",
    "a turn there whose reply was not read whole is not routine: cut short",
    "a turn there whose reply was not read whole is not routine: out of reach",
    "a silent last answer there leaves the report before it as the reply",
    "a dropped link never turns an unread answer into a routine one",
    "a held reply that cannot be delivered stops no other, at any start",
    "a refused wait tells only the Home that is still current: true",
    "a refused wait tells only the Home that is still current: false",
    "a request the replaced Home sent does not cover a completion for the new one",
    "an interrupted run there says it was cut short",
    "a blank last message there leaves the question before it as the reply",
    "a turn there that ends with an open request is not routine",
    "counts a restart's continuation of a requested run there as its answer",
    "keeps the ancestor of a failed continuation, reverse registration false, original first true",
    "keeps the ancestor of a failed continuation, reverse registration false, original first false",
    "keeps the ancestor of a failed continuation, reverse registration true, original first true",
    "keeps the ancestor of a failed continuation, reverse registration true, original first false",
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
    "a refusal before the watcher leaves the failure and any independent answer deliverable: same run",
    "a refusal before the watcher leaves the failure and any independent answer deliverable: independent run",
    "Home records local and linked sends without creating a message or run",
    "saves a routine reply without waking Home: here, busy false",
    "saves a routine reply without waking Home: here, busy true",
    "saves a routine reply without waking Home: linked, busy false",
    "saves a routine reply without waking Home: linked, busy true",
    "a result wakes Home even after the same run's routine reply was saved",
    "a blocker wakes Home even after the same run's routine reply was saved",
    "a decision wakes Home even after the same run's routine reply was saved",
    "a failure wakes Home even after the same run's routine reply was saved",
    "a reply Home waits for wakes it once, and the next routine one does not",
    "a requested watch decides whether a reply wakes Home: here",
    "a requested watch decides whether a reply wakes Home: linked",
    "a launched watch decides whether a reply wakes Home: here",
    "a routine reply that asks in its text wakes Home: true",
    "a routine reply that links a query wakes Home: false",
    "a routine reply that asks above a list wakes Home: true",
    "a routine reply that asks above code wakes Home: true",
    "a routine reply that asks, then waits wakes Home: true",
    "a routine reply that asks loudly wakes Home: true",
    "a routine reply that asks before a comment wakes Home: true",
    "a routine reply that asks about a link wakes Home: true",
    "a routine reply that asked and settled it wakes Home: true",
    "a routine reply that quotes code wakes Home: false",
    "one run's answer leaves the wait on another run's request alone",
    "a direct reply never uses up the run's final answer, awaited false",
    "a direct reply never uses up the run's final answer, awaited true",
    "a result signal wakes Home once even when the user steered that run",
    "a turn that ends with an open user_input request wakes Home",
    "a turn that ends with an open command request wakes Home",
    "a watch added in the turn that asked releases an answer that came first",
    "a send saved silently wakes Home once it is repeated as a signal",
    "a direct reply reusing an id for other words is refused, not swapped",
    "every signal of one run wakes Home once, whatever came before it: here",
    "every signal of one run wakes Home once, whatever came before it: linked",
    "a signal before it changes nothing for a run that ends awaited: here",
    "a signal before it changes nothing for a run that ends interrupted: here",
    "a signal before it changes nothing for a run that ends asks: here",
    "a signal before it changes nothing for a run that ends watched: here",
    "a signal before it changes nothing for a run that ends routine: here",
    "a signal before it changes nothing for a run that ends awaited: linked",
    "a signal before it changes nothing for a run that ends interrupted: linked",
    "a signal before it changes nothing for a run that ends asks: linked",
    "a signal before it changes nothing for a run that ends watched: linked",
    "a signal before it changes nothing for a run that ends routine: linked",
    "an id the previous version used for a direct reply is free for no final answer",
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
