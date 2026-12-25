import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HomeSettings } from "@t3tools/contracts/homeSettings";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListItem } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  diffWatchedThreads,
  homeWatchKey,
  type ListedRequests,
  listViews,
  shellViews,
  type WatchedThreadState,
  type WatchedThreadView,
} from "./homeWatch.ts";

const studio = EnvironmentId.make("studio");

const shell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make(id),
    title: `Thread ${id}`,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    status: "running",
    activityRunStatus: "running",
    latestRunId: RunId.make("run-1"),
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    settledOverride: null,
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const completed = (
  id: string,
  runId: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  shell(id, {
    status: "completed",
    activityRunStatus: null,
    latestRunId: RunId.make(runId),
    // Queued at 09:55 behind another run, started at 09:58.
    latestRunRequestedAt: DateTime.makeUnsafe("2026-10-03T09:55:00.000Z"),
    latestRunStartedAt: DateTime.makeUnsafe("2026-10-03T09:58:00.000Z"),
    ...overrides,
  });

const request = (id: string, kind: "user_input" | "command" = "command") => ({
  id: RuntimeRequestId.make(id),
  kind,
  createdAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
});

const watching = (...ids: Array<string>): HomeSettings => ({
  threadId: ThreadId.make("home:current"),
  watchAll: false,
  watches: ids.map((id) => ({
    environmentId: studio,
    threadId: ThreadId.make(id),
    reason: "launched",
  })),
});

const run = (
  previous: ReadonlyMap<ThreadId, WatchedThreadState>,
  views: ReadonlyArray<WatchedThreadView>,
  home: HomeSettings,
  knownWatchKeys: ReadonlySet<string> = new Set(
    home.watches.map((watch) => homeWatchKey(watch.environmentId, watch.threadId)),
  ),
) =>
  diffWatchedThreads({
    environmentId: studio,
    label: "Studio",
    previous,
    views,
    home,
    knownWatchKeys,
  });

describe("diffWatchedThreads over this server's shells", () => {
  it("sets a baseline first, then reports a question and a completion", () => {
    const home = watching("a");
    const first = run(new Map(), shellViews([shell("a")]), home);
    expect(first.events).toEqual([]);

    const asked = run(
      first.next,
      shellViews([shell("a", { pendingRuntimeRequest: request("q", "user_input") })]),
      home,
    );
    expect(asked.events).toMatchObject([
      { threadId: "a", kind: "question", environmentLabel: "Studio" },
    ]);

    const done = run(asked.next, shellViews([completed("a", "run-1")]), home);
    expect(done.events).toMatchObject([
      {
        threadId: "a",
        kind: "completed",
        runId: "run-1",
        runStartedAt: "2026-10-03T09:58:00.000Z",
      },
    ]);
  });

  it("ignores unwatched threads and every Home thread, even when watching all", () => {
    const shells = [shell("a"), shell("home:old")];
    expect(run(new Map(), shellViews(shells), watching()).next.size).toBe(0);

    const all = { ...watching(), watchAll: true };
    const baseline = run(new Map(), shellViews(shells), all);
    const asked = run(
      baseline.next,
      shellViews(
        shells.map((candidate) => ({ ...candidate, pendingRuntimeRequest: request("p") })),
      ),
      all,
    );
    expect(asked.events).toMatchObject([{ threadId: "a", kind: "approval" }]);
  });

  it("ends a watch once when the thread is settled or leaves the list", () => {
    const home = watching("a", "b");
    const first = run(new Map(), shellViews([shell("a"), shell("b")]), home);
    const settled = run(first.next, shellViews([shell("a", { settledOverride: "settled" })]), home);
    expect(settled.events).toMatchObject([
      { threadId: "a", kind: "ended" },
      { threadId: "b", kind: "ended" },
    ]);
    expect(run(settled.next, shellViews([]), home).events).toEqual([]);
  });

  it("surfaces pending manual approvals on the first observation without replaying history", () => {
    const home = {
      ...watching("a"),
      watches: watching("a").watches.map((w) => ({ ...w, reason: "requested" as const })),
    };
    const approval = shellViews([shell("a", { pendingRuntimeRequest: request("pending") })]);
    const first = run(new Map(), approval, home, new Set());
    expect(first.events).toMatchObject([{ kind: "approval", attentionKeys: ["approval:pending"] }]);
    expect(run(first.next, approval, home, new Set()).events).toEqual([]);
    expect(run(new Map(), shellViews([completed("a", "old")]), home, new Set()).events).toEqual([]);
  });

  it("reconciles unresolved launch attention with no cursor, including after restart", () => {
    const asking = shellViews([shell("a", { pendingRuntimeRequest: request("p") })]);
    const launched = run(new Map(), asking, watching("a"), new Set());
    expect(launched.events).toMatchObject([{ threadId: "a", kind: "approval" }]);
    expect(run(new Map(), asking, watching("a")).events).toEqual(launched.events);
    for (const view of [
      shell("a", { pendingRuntimeRequest: request("q", "user_input") }),
      shell("a", { status: "failed", activityRunStatus: null }),
    ]) {
      const views = shellViews([view]);
      const first = run(new Map(), views, watching("a"));
      expect(first.events).toHaveLength(1);
      expect(run(first.next, views, watching("a")).events).toEqual([]);
    }
  });

  it("ends a start-up watch whose thread is already gone, but waits for a new launch's thread", () => {
    const home = watching("a");
    const first = run(new Map(), [], home);
    expect(first.events).toMatchObject([{ threadId: "a", kind: "ended" }]);
    expect(run(first.next, [], home).events).toEqual([]);
    expect(run(new Map(), [], home, new Set()).events).toEqual([]);
  });

  it("reports a pending request once across runs, and a new one again", () => {
    const home = watching("a");
    const asking = (runId: string, id: string) =>
      shell("a", { latestRunId: RunId.make(runId), pendingRuntimeRequest: request(id) });
    const first = run(new Map(), shellViews([shell("a")]), home);
    const asked = run(first.next, shellViews([asking("run-1", "p1")]), home);
    expect(asked.events).toMatchObject([{ threadId: "a", kind: "approval" }]);
    expect(run(asked.next, shellViews([asking("run-2", "p1")]), home).events).toEqual([]);
    expect(run(asked.next, shellViews([asking("run-2", "p2")]), home).events).toMatchObject([
      { threadId: "a", kind: "approval" },
    ]);
  });

  it("reports a subagent's approval on the thread it works for, and a side chat's question", () => {
    const home = watching("a");
    const child = shell("a-child", {
      lineage: {
        parentThreadId: ThreadId.make("a"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("a"),
      },
      pendingRuntimeRequest: request("child-approval"),
    });
    const side = shell("a-side", {
      lineage: {
        parentThreadId: ThreadId.make("a"),
        relationshipToParent: null,
        rootThreadId: ThreadId.make("a"),
        sideChat: true,
      },
      pendingRuntimeRequest: request("side-question", "user_input"),
    });
    const first = run(new Map(), shellViews([shell("a")]), home);
    const approval = run(first.next, shellViews([shell("a"), child]), home);
    expect(approval.events).toMatchObject([{ threadId: "a", kind: "approval" }]);
    expect(run(approval.next, shellViews([shell("a"), child]), home).events).toEqual([]);
    const question = run(first.next, shellViews([shell("a"), side]), home);
    expect(question.events).toMatchObject([{ threadId: "a", kind: "question" }]);
    const both = run(question.next, shellViews([shell("a"), side, child]), home);
    expect(both.next.get(ThreadId.make("a"))?.attention).toContain("question:a-side@side-question");
    expect(run(both.next, shellViews([shell("a"), side]), home).events).toEqual([]);
  });

  it("skips completions the user started or steered", () => {
    const home = watching("a");
    const first = run(new Map(), shellViews([shell("a")]), home);
    const userRun = run(
      first.next,
      shellViews([completed("a", "run-1", { latestRunStartedByUser: true })]),
      home,
    );
    expect(userRun.events).toEqual([]);
    const steered = run(
      userRun.next,
      shellViews([
        completed("a", "steered", {
          latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-10-03T09:59:00.000Z"),
        }),
      ]),
      home,
    );
    expect(steered.events).toEqual([]);
    const agentRun = run(steered.next, shellViews([completed("a", "run-2")]), home);
    expect(agentRun.events).toMatchObject([{ threadId: "a", kind: "completed", runId: "run-2" }]);
  });

  it("reports nothing for a completed run while background work still holds it", () => {
    const home = watching("a");
    const first = run(new Map(), shellViews([shell("a")]), home);
    const held = completed("a", "run-1", {
      pendingBackgroundTasks: [{ taskId: "task", kind: "subagent" }] as never,
    });
    expect(run(first.next, shellViews([held]), home).events).toEqual([]);
  });

  it("reports a failed run once", () => {
    const home = watching("a");
    const failed = shell("a", { status: "failed", activityRunStatus: null });
    const first = run(new Map(), shellViews([shell("a")]), home);
    const reported = run(first.next, shellViews([failed]), home);
    expect(reported.events).toMatchObject([{ threadId: "a", kind: "failed" }]);
    expect(run(reported.next, shellViews([failed]), home).events).toEqual([]);
  });
});

describe("diffWatchedThreads over a linked environment's thread list", () => {
  const item = (
    id: string,
    overrides: Partial<OrchestratorMcpThreadListItem> = {},
  ): OrchestratorMcpThreadListItem =>
    ({
      threadId: ThreadId.make(id),
      title: `Thread ${id}`,
      status: "running",
      latestRunId: RunId.make("run-1"),
      settled: false,
      parentThreadId: null,
      relationshipToParent: null,
      updatedAt: "2026-10-03T10:00:00.000Z",
      ...overrides,
    }) as OrchestratorMcpThreadListItem;
  const listed = (entries: Record<string, Partial<ListedRequests>>) =>
    new Map(
      Object.entries(entries).map(([id, entry]) => [
        ThreadId.make(id),
        { questions: entry.questions ?? [], approvals: entry.approvals ?? [] },
      ]),
    );

  it("keeps a watch while a list that stopped short does not show its thread", () => {
    const home = watching("a");
    const first = run(new Map(), listViews([item("a")], new Map()), home);
    const cut = diffWatchedThreads({
      environmentId: studio,
      label: "Studio",
      previous: first.next,
      views: [],
      home,
      knownWatchKeys: new Set(),
      complete: false,
    });
    expect(cut.events).toEqual([]);
    expect(cut.next.get(ThreadId.make("a"))).toEqual(first.next.get(ThreadId.make("a")));
    expect(run(cut.next, [], home).events).toMatchObject([{ threadId: "a", kind: "ended" }]);
  });

  it("reports what a waiting thread asks, a subagent's approval on its parent, and agent-started completions", () => {
    const home = watching("a", "b");
    const first = run(new Map(), listViews([item("a"), item("b")], new Map()), home);
    expect(first.events).toEqual([]);

    const waiting = run(
      first.next,
      listViews(
        [
          item("a", { status: "waiting" }),
          item("b"),
          item("b-child", {
            status: "waiting",
            parentThreadId: ThreadId.make("b"),
            relationshipToParent: "subagent",
          }),
        ],
        listed({
          a: { questions: [RuntimeRequestId.make("q")] },
          "b-child": { approvals: [RuntimeRequestId.make("p")] },
        }),
      ),
      home,
    );
    expect(waiting.events).toMatchObject([
      { threadId: "a", kind: "question" },
      { threadId: "b", kind: "approval" },
    ]);

    const done = run(
      waiting.next,
      listViews(
        [
          item("a", {
            status: "completed",
            latestRunId: RunId.make("run-2"),
            latestRunStartedAt: "2026-10-03T09:58:00.000Z",
            latestRunStartedByUser: false,
          }),
        ],
        new Map(),
      ),
      home,
    );
    expect(done.events).toMatchObject([
      {
        threadId: "a",
        kind: "completed",
        runId: "run-2",
        runStartedAt: "2026-10-03T09:58:00.000Z",
      },
      { threadId: "b", kind: "ended" },
    ]);

    const userRun = listViews(
      [
        item("a", {
          status: "completed",
          latestRunId: RunId.make("run-3"),
          latestRunStartedByUser: true,
        }),
      ],
      new Map(),
    );
    expect(run(done.next, userRun, home).events).toEqual([]);
    const steered = listViews(
      [
        item("a", {
          status: "completed",
          latestRunId: RunId.make("steered"),
          latestRunUserParticipated: true,
        }),
      ],
      new Map(),
    );
    expect(run(done.next, steered, home).events).toEqual([]);
  });

  it("reports a side chat's question and approval on its parent, never as a thread of its own", () => {
    const side = item("a-side", {
      status: "waiting",
      parentThreadId: ThreadId.make("a"),
      relationshipToParent: "fork",
      sideChat: true,
    });
    const asking = (requests: Partial<ListedRequests>) =>
      listViews([item("a"), side], listed({ "a-side": requests }));
    for (const home of [watching("a"), { ...watching(), watchAll: true }]) {
      const first = run(new Map(), asking({}), home);
      const asked = run(first.next, asking({ questions: [RuntimeRequestId.make("q")] }), home);
      expect(asked.events).toMatchObject([{ threadId: "a", kind: "question" }]);
      const approval = run(asked.next, asking({ approvals: [RuntimeRequestId.make("p")] }), home);
      expect(approval.events).toMatchObject([{ threadId: "a", kind: "approval" }]);
    }
  });
});

it("reconciles offline outcomes on the first look at an existing watch", () => {
  const home = {
    ...watching("a"),
    watches: watching("a").watches.map((w) => ({ ...w, reason: "requested" as const })),
  };
  const baseline = run(new Map(), shellViews([shell("a")]), home);
  const samples = [
    completed("a", "done"),
    shell("a", { status: "failed", activityRunStatus: null }),
    shell("a", { pendingRuntimeRequest: request("q") }),
  ];
  const count = (
    prev: ReadonlyMap<ThreadId, WatchedThreadState>,
    view: OrchestrationV2ThreadShell,
  ) => run(prev, shellViews([view]), home).events.length;

  expect(samples.map((s) => count(baseline.next, s))).toEqual([1, 1, 1]);
  expect(samples.map((s) => count(new Map(), s))).toEqual([1, 1, 1]);
});
