import * as HomeWatcher from "./HomeWatcher.ts";
import * as Links from "../peer/PeerLinks.ts";
import * as Forward from "../peer/PeerForwarding.ts";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Duration from "effect/Duration";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  EnvironmentId,
  RunId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import createCaptains from "../persistence/ForkMigrations/013_Captains.ts";
import createRequests from "../persistence/ForkMigrations/005_HomeRemoteRequests.ts";
import createTable from "../persistence/ForkMigrations/006_HomeActivity.ts";
import addAncestry from "../persistence/ForkMigrations/009_HomeRemoteAncestry.ts";
import addRefusedWaits from "../persistence/ForkMigrations/010_HomeRefusedWaits.ts";
import createIdentity from "../persistence/ForkMigrations/008_HomeActivityIdentity.ts";
import createDelivery from "../persistence/ForkMigrations/007_HomeDelivery.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { requestResults } from "../orchestration-v2/CoordinationDelivery.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HomeWorkspace from "./HomeWorkspace.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HomeRemoteRequests from "./HomeRemoteRequests.ts";
import * as HomeService from "./HomeService.ts";
import type { HomeWatchEvent } from "./homeWatch.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const environmentId = EnvironmentId.make("hub");
const homeProjectId = ProjectId.make("home-project");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };

const makeHome = (
  options: {
    /** Runs in linked environments whose replies Home follows for its requests. */
    readonly answering?: ReadonlyArray<RunId>;
  } = {},
) => {
  // Sends to fail before one succeeds, to model a Home that cannot be woken yet.
  const sendFailures = { remaining: 0 };
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  // Threads with a running turn, to model a Home that is busy when it is replaced.
  const running = new Set<string>();
  const latestRuns = new Map<string, RunId>();
  // Messages in Home's thread, by the thread that sent each one.
  const homeMessages: Array<{
    readonly senderThreadId?: ThreadId;
    readonly linkedSender?: { environmentId: EnvironmentId; threadId: ThreadId; title: string };
    readonly createdAt: string;
  }> = [];
  const approvals: Array<{ type: "approval_request"; requestId: string; prompt: string }> = [];
  const recordsFailure = { failing: false };
  const shell = (threadId: ThreadId) =>
    ({
      id: threadId,
      projectId: homeProjectId,
      modelSelection,
      deletedAt: null,
      archivedAt: null,
      activeRunId: running.has(threadId) ? "run" : null,
      latestRunId: latestRuns.get(threadId) ?? null,
    }) as unknown as OrchestrationV2ThreadShell;
  // provideMerge, so a test reads the same settings Home writes.
  const layer = HomeService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.effectDiscard(
          createRequests.pipe(
            Effect.andThen(createCaptains),
            Effect.andThen(createTable),
            Effect.andThen(createDelivery),
            Effect.andThen(createIdentity),
            Effect.andThen(addAncestry),
            Effect.andThen(addRefusedWaits),
          ),
        ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
        Layer.mock(HomeRemoteRequests.HomeRemoteRequests)({
          answers: (_home, _environmentId, _threadId, runId) =>
            Effect.succeed(options.answering?.includes(runId) === true),
        }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        ServerSettings.layerTest(),
        Layer.mock(HomeWorkspace.HomeWorkspace)({
          root: "/home",
          ensureProject: Effect.succeed({ projectId: homeProjectId, workspaceRoot: "/home" }),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) => {
            launched.push(input);
            return Effect.succeed({ threadId: input.threadId } as ThreadLaunch.ThreadLaunchResult);
          },
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          streamDomainEvents: Stream.empty,
          getShellSnapshot: () => Effect.succeed({ threads: [] } as never),
          getThreadShell: (threadId) => Effect.succeed(shell(threadId)),
          getThreadRecords: (threadId) =>
            recordsFailure.failing
              ? Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId }))
              : Effect.succeed({
                  thread: shell(threadId),
                  runs: [],
                  turnItems: approvals,
                  messages: homeMessages.map((message) => ({
                    ...message,
                    role: "user",
                    createdAt: DateTime.makeUnsafe(message.createdAt),
                  })),
                } as never),
          isCoordinationRun: (_threadId, runId) => Effect.succeed(runId === "coordination"),
          sendToThread: (input) => {
            if (sendFailures.remaining > 0) {
              sendFailures.remaining -= 1;
              return Effect.fail(
                new ThreadManagement.ThreadManagementThreadArchivedError({
                  threadId: input.threadId,
                }),
              );
            }
            sent.push(input);
            return Effect.succeed({} as ThreadManagement.ThreadManagementSendResult);
          },
          dispatch: (command) => {
            dispatched.push(command);
            return Effect.succeed({} as never);
          },
        }),
      ),
    ),
  );
  return {
    layer,
    launched,
    sent,
    dispatched,
    sendFailures,
    running,
    latestRuns,
    homeMessages,
    approvals,
    recordsFailure,
  };
};

const event = (threadId: string, kind: HomeWatchEvent["kind"]): HomeWatchEvent => ({
  environmentId,
  threadId: ThreadId.make(threadId),
  title: `Thread ${threadId}`,
  kind,
});

it.effect("enables one full-access Home thread and grants only that thread", () => {
  const { layer, launched } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const first = yield* home.enable({ modelSelection });
    const second = yield* home.enable({ modelSelection });
    expect(second.threadId).toBe(first.threadId);
    const settings = yield* ServerSettings.ServerSettingsService;
    expect((yield* settings.getSettings).home.ownership).toMatchObject({
      threadId: first.threadId,
      explicit: true,
      established: true,
    });
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ runtimeMode: "full-access", projectId: homeProjectId });
    expect(yield* home.isHome(first.threadId)).toBe(true);
    expect(yield* home.isHome(ThreadId.make("other"))).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "claims only the existing Home and never starts or replaces a thread on a stale claim",
  () => {
    const { layer, launched, dispatched } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const threadId = ThreadId.make("home:legacy");
      const legacy = { threadId, watchAll: true, watches: [] };
      yield* settings.updateSettings({ home: legacy });
      yield* home.enable({ claimThreadId: ThreadId.make("home:other") }).pipe(Effect.flip);
      expect((yield* settings.getSettings).home).toEqual(legacy);
      expect(yield* home.enable({ claimThreadId: threadId })).toEqual({ threadId });
      expect((yield* settings.getSettings).home).toMatchObject({
        ...legacy,
        ownership: { threadId, explicit: true, established: true },
      });
      expect(launched).toHaveLength(0);
      expect(dispatched).toHaveLength(0);
      yield* home.disable();
      yield* home.enable({ claimThreadId: threadId }).pipe(Effect.flip);
      expect(launched).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("turning Home off revokes its reach at once", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    yield* home.updateWatches(threadId, (current) =>
      HomeService.addWatch(current, {
        environmentId,
        threadId: ThreadId.make("a"),
        reason: "requested",
      }),
    );
    yield* home.disable();
    expect(yield* home.isHome(threadId)).toBe(false);
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    expect(settings.home).toEqual({ threadId: null, watchAll: false, watches: [] });
  }).pipe(Effect.provide(layer));
});

it.effect("wakes Home only for watched threads and ends watches on settle", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    for (const id of ["watched", "ending"]) {
      yield* home.updateWatches(threadId, (current) =>
        HomeService.addWatch(current, {
          environmentId,
          threadId: ThreadId.make(id),
          reason: "launched",
        }),
      );
    }
    yield* home.report({
      events: [
        event("watched", "question"),
        event("unwatched", "completed"),
        event("ending", "ended"),
      ],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadId, mode: "auto", createdBy: "system" });
    expect(sent[0]!.text).toContain("[Thread watched](t3-thread://v2/hub/watched)");
    expect(sent[0]!.text).not.toContain("unwatched");
    const after = yield* home.updateWatches(threadId, (current) => current);
    expect(after.watches.map((watch) => watch.threadId)).toEqual(["watched"]);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps a watch that ends in a batch until the batch is delivered", () => {
  const { layer, sent, sendFailures } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    yield* home.updateWatches(threadId, (current) =>
      HomeService.addWatch(current, {
        environmentId,
        threadId: ThreadId.make("done"),
        reason: "requested",
      }),
    );
    const batch = { events: [event("done", "completed"), event("done", "ended")] };
    sendFailures.remaining = 1;
    yield* home.report(batch).pipe(Effect.flip);
    expect((yield* home.updateWatches(threadId, (current) => current)).watches).toHaveLength(1);
    yield* home.report(batch);
    expect(sent).toHaveLength(1);
    expect((yield* home.updateWatches(threadId, (current) => current)).watches).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("a Home thread that a fresh start replaced cannot change watches", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId: old } = yield* home.enable({ modelSelection });
    yield* home.startFresh();
    const error = yield* home
      .updateWatches(old, (current) => ({ ...current, watchAll: true }))
      .pipe(Effect.flip);
    expect(error.message).toContain("no longer Home");
  }).pipe(Effect.provide(layer));
});

it.effect("turning Home off holds the old Home's queue, then stops its run", () => {
  const { layer, dispatched, running } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId: idle } = yield* home.enable({ modelSelection });
    yield* home.disable();
    expect(dispatched).toMatchObject([{ type: "queue.hold", threadId: idle }]);

    dispatched.length = 0;
    const { threadId: busy } = yield* home.enable({ modelSelection });
    running.add(busy);
    yield* home.disable();
    expect(dispatched).toMatchObject([
      { type: "queue.hold", threadId: busy },
      { type: "run.interrupt", threadId: busy, holdQueue: true },
    ]);
    // Each command needs its own id; a reused id would replay the hold's receipt.
    expect(dispatched[0]?.commandId).not.toBe(dispatched[1]?.commandId);
  }).pipe(Effect.provide(layer));
});

it.effect("watching everything never wakes Home for its own thread", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    yield* home.updateWatches(threadId, (current) => ({ ...current, watchAll: true }));
    yield* home.report({ events: [event(threadId, "completed")] });
    expect(sent).toHaveLength(0);
    yield* home.report({ events: [event("anything", "failed")] });
    expect(sent).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect("starting fresh moves the grant to a new thread and settles the old one", () => {
  const { layer, dispatched } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const first = yield* home.enable({ modelSelection });
    const fresh = yield* home.startFresh({ expectedThreadId: first.threadId });
    expect(fresh.threadId).not.toBe(first.threadId);
    const settings = yield* ServerSettings.ServerSettingsService;
    expect((yield* settings.getSettings).home.ownership).toMatchObject({
      threadId: fresh.threadId,
      explicit: true,
    });
    expect(yield* home.isHome(first.threadId)).toBe(false);
    expect(yield* home.isHome(fresh.threadId)).toBe(true);
    expect(dispatched).toMatchObject([
      { type: "queue.hold", threadId: first.threadId },
      { type: "thread.settle", threadId: first.threadId },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "a stale start-fresh request for an already-replaced Home leaves the replacement alone",
  () => {
    const { layer, dispatched, launched, running } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const homeA = yield* home.enable({ modelSelection });
      const homeB = yield* home.startFresh({ expectedThreadId: homeA.threadId });
      running.add(homeB.threadId);
      dispatched.length = 0;

      const error = yield* home.startFresh({ expectedThreadId: homeA.threadId }).pipe(Effect.flip);

      expect(error.message).toContain("no longer Home");
      expect(yield* home.isHome(homeB.threadId)).toBe(true);
      expect(launched).toHaveLength(2);
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layer));
  },
);

it("preserves an intentional watch when a launched thread is watched explicitly", () => {
  const threadId = ThreadId.make("t");
  const target = { environmentId, threadId };
  const launched = HomeService.addWatch(
    { threadId: null, watchAll: false, watches: [] },
    { ...target, reason: "launched" },
  );
  const requested = HomeService.addWatch(launched, { ...target, reason: "requested" });
  expect(requested.watches).toEqual([{ ...target, reason: "requested" }]);
  expect(HomeService.addWatch(requested, { ...target, reason: "launched" })).toBe(requested);
});

it.effect(
  "suppresses coordination completions but preserves requested watches and escalations",
  () => {
    const { layer, sent } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const enabled = yield* home.enable({ modelSelection });
      yield* home.updateWatches(enabled.threadId, (settings) => ({
        ...settings,
        watchAll: true,
        watches: [
          { environmentId, threadId: ThreadId.make("intentional"), reason: "requested" },
          { environmentId, threadId: ThreadId.make("routine"), reason: "launched" },
        ],
      }));
      yield* home.report({
        events: [
          { ...event("routine", "completed"), runId: RunId.make("coordination") },
          { ...event("intentional", "completed"), runId: RunId.make("coordination") },
          event("job", "completed"),
          { ...event("resumed-job", "completed"), runId: RunId.make("resumed-job") },
          { ...event("blocked", "failed"), runId: RunId.make("coordination") },
          { ...event("question", "question"), runId: RunId.make("coordination") },
          { ...event("approval", "approval"), runId: RunId.make("coordination") },
        ],
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).not.toContain("Thread routine");
      expect(sent[0]?.text).not.toContain("job");
      for (const id of ["intentional", "blocked", "question", "approval"]) {
        expect(sent[0]?.text).toContain(`Thread ${id}`);
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect("suppresses tracked replies on linked workers and after local promotion", () => {
  const { layer, sent } = makeHome({ answering: [RunId.make("answer")] });
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watchAll: true,
      watches: [
        {
          environmentId: EnvironmentId.make("studio"),
          threadId: ThreadId.make("job"),
          reason: "requested",
        },
        {
          environmentId: EnvironmentId.make("studio"),
          threadId: ThreadId.make("answer"),
          reason: "requested",
        },
        { environmentId, threadId: ThreadId.make("promoted"), reason: "requested" },
      ],
    }));
    const studio = EnvironmentId.make("studio");
    yield* home.report({
      events: [
        { ...event("job", "completed"), environmentId: studio, runId: RunId.make("job") },
        { ...event("answer", "completed"), environmentId: studio, runId: RunId.make("answer") },
        { ...event("promoted", "completed"), runId: RunId.make("answer") },
        event("blocker", "question"),
        event("approval", "approval"),
      ],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).not.toContain("Thread answer");
    expect(sent[0]?.text).not.toContain("Thread promoted");
    for (const id of ["job", "blocker", "approval"])
      expect(sent[0]?.text).toContain(`Thread ${id}`);
  }).pipe(Effect.provide(layer));
});

it.effect("skips a completion when the thread already messaged Home during that run", () => {
  const { layer, sent, homeMessages } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watches: [{ environmentId, threadId: ThreadId.make("reported"), reason: "requested" }],
    }));
    homeMessages.push({
      senderThreadId: ThreadId.make("reported"),
      createdAt: "2026-11-07T10:05:00.000Z",
    });
    yield* home.report({
      events: [{ ...event("reported", "completed"), runStartedAt: "2026-11-07T10:00:00.000Z" }],
    });
    expect(sent).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("skips a linked thread's completion when it messaged Home over its link", () => {
  const { layer, sent, homeMessages } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watches: [
        { environmentId, threadId: ThreadId.make("reported"), reason: "requested" },
        {
          environmentId: EnvironmentId.make("studio"),
          threadId: ThreadId.make("reported"),
          reason: "requested",
        },
      ],
    }));
    const studio = EnvironmentId.make("studio");
    homeMessages.push({
      linkedSender: { environmentId: studio, threadId: ThreadId.make("reported"), title: "Fix" },
      createdAt: "2026-11-07T10:05:00.000Z",
    });
    const finished = {
      ...event("reported", "completed"),
      runStartedAt: "2026-11-07T10:00:00.000Z",
    };
    // The same thread id here sent nothing, so its completion is still news.
    yield* home.report({ events: [{ ...finished, environmentId: studio }, finished] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text.match(/Thread reported/g)).toHaveLength(1);
    expect(sent[0]?.text).toContain(`environmentId ${environmentId}`);
  }).pipe(Effect.provide(layer));
});

it.effect("skips a completion here when its thread has started another run since", () => {
  const { layer, sent, latestRuns } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watches: [
        { environmentId, threadId: ThreadId.make("resumed"), reason: "requested" },
        { environmentId, threadId: ThreadId.make("finished"), reason: "requested" },
      ],
    }));
    // Both completed run-1 when the watcher looked; a queued message then started run-2 on one.
    latestRuns.set("resumed", RunId.make("run-2"));
    latestRuns.set("finished", RunId.make("run-1"));
    const completed = (threadId: string) => ({
      ...event(threadId, "completed"),
      runId: RunId.make("run-1"),
    });
    yield* home.report({ events: [completed("resumed"), completed("finished")] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("Thread finished");
    expect(sent[0]?.text).not.toContain("Thread resumed");
  }).pipe(Effect.provide(layer));
});

it.effect("still reports a completion after a send from an earlier run", () => {
  const { layer, sent, homeMessages } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watches: [{ environmentId, threadId: ThreadId.make("earlier"), reason: "requested" }],
    }));
    homeMessages.push(
      { senderThreadId: ThreadId.make("earlier"), createdAt: "2026-11-07T09:55:00.000Z" },
      { senderThreadId: ThreadId.make("someone-else"), createdAt: "2026-11-07T10:05:00.000Z" },
    );
    yield* home.report({
      events: [{ ...event("earlier", "completed"), runStartedAt: "2026-11-07T10:00:00.000Z" }],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("Thread earlier");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "reports a queued run's completion when the thread messaged Home before it started",
  () => {
    const { layer, sent, homeMessages } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const enabled = yield* home.enable({ modelSelection });
      yield* home.updateWatches(enabled.threadId, (settings) => ({
        ...settings,
        watches: [{ environmentId, threadId: ThreadId.make("queued"), reason: "requested" }],
      }));
      // Run B was queued at 10:00 behind run A. Run A messaged Home at 10:05, then B started at 10:10.
      homeMessages.push({
        senderThreadId: ThreadId.make("queued"),
        createdAt: "2026-11-07T10:05:00.000Z",
      });
      yield* home.report({
        events: [{ ...event("queued", "completed"), runStartedAt: "2026-11-07T10:10:00.000Z" }],
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("Thread queued");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("reports a completion when Home's messages cannot be read", () => {
  const { layer, sent, homeMessages, recordsFailure } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watches: [
        {
          environmentId,
          threadId: ThreadId.make("unreadable"),
          reason: "requested",
        },
      ],
    }));
    homeMessages.push({
      senderThreadId: ThreadId.make("unreadable"),
      createdAt: "2026-11-07T10:05:00.000Z",
    });
    recordsFailure.failing = true;
    yield* home.report({
      events: [{ ...event("unreadable", "completed"), runStartedAt: "2026-11-07T10:00:00.000Z" }],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("Thread unreadable");
  }).pipe(Effect.provide(layer));
});

it.effect("reports a completion from an older client that sends no run start", () => {
  const { layer, sent, homeMessages } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const enabled = yield* home.enable({ modelSelection });
    yield* home.updateWatches(enabled.threadId, (settings) => ({
      ...settings,
      watches: [
        {
          environmentId,
          threadId: ThreadId.make("old-client"),
          reason: "requested",
        },
      ],
    }));
    homeMessages.push({
      senderThreadId: ThreadId.make("old-client"),
      createdAt: "2026-11-07T10:05:00.000Z",
    });
    yield* home.report({ events: [event("old-client", "completed")] });
    expect(sent).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "records routine work and delivers requested outcomes once across retries and fresh Home",
  () => {
    const { layer, sent } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const { threadId } = yield* home.enable({ modelSelection });
      const observed = yield* home.updateWatches(threadId, (settings) => ({
        ...settings,
        watchAll: true,
        watches: [{ environmentId, threadId: ThreadId.make("requested"), reason: "requested" }],
      }));
      const routine = { ...event("job", "completed"), runId: RunId.make("r") };
      const requested = { ...event("requested", "completed"), runId: RunId.make("r") };
      const report = { events: [routine, requested, requested] };
      yield* Effect.all([home.report(report), home.report(report)], { concurrency: "unbounded" });
      yield* home.startFresh();
      yield* home.report({ events: [requested] });
      const late = { ...requested, runId: RunId.make("late") };
      yield* home.report({ observed, events: [late] });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text.match(/Thread requested/g)).toHaveLength(1);
      expect(sent[0]?.text).not.toContain("Thread job");
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT id FROM home_activity`).toHaveLength(3);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("returns the run's own answer to Home whatever it sent on the way", () =>
  Effect.sync(() => {
    const requester = { environmentId, threadId: ThreadId.make("home:current") };
    const send = (replyToMessageId?: string, failed = false) =>
      requestResults({
        status: failed ? "failed" : "completed",
        sourceRunId: RunId.make("current-run"),
        text: "Final answer B",
        messages: [{ id: MessageId.make("B"), coordination: { kind: "request", requester } }],
        toolItems: [
          {
            type: "dynamic_tool",
            status: "completed",
            ordinal: 9,
            toolName: "mcp__t3-code__t3_thread_send",
            input: { ...requester, replyToMessageId },
          },
        ],
      });

    expect(send()).toHaveLength(1);
    expect(send("B")).toHaveLength(1);
    expect(send("B", true)).toHaveLength(1);
    expect(send("A")).toHaveLength(1);
  }),
);
it.effect("deduplicates each approval when rediscovered in a different group", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    yield* home.updateWatches(threadId, (h) => ({ ...h, watchAll: true }));
    const approvals = (...keys: string[]) =>
      home.report({ events: [{ ...event("task", "approval"), attentionKeys: keys }] });
    yield* approvals("approval:a", "approval:b");
    yield* approvals("approval:a", "approval:b");
    yield* approvals("approval:b");
    yield* home.activity({ threadId, action: { kind: "clear" } });
    yield* approvals("approval:b", "approval:a");
    expect((yield* home.activity({ threadId, action: { kind: "list" } })).items).toEqual([]);

    expect(sent).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});
it.effect("commits the batch before sending even when retries regroup events", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    yield* home.updateWatches(threadId, (h) => ({ ...h, watchAll: true }));
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER break_save BEFORE INSERT ON home_activity BEGIN SELECT RAISE(ABORT, 'disk fault'); END`;
    const a = { ...event("task", "failed"), attentionKeys: ["failed:a"] },
      b = { ...event("task2", "approval"), attentionKeys: ["approval:b"] };
    const first = yield* Effect.exit(home.report({ events: [a, b] }));
    expect(first._tag).toBe("Failure");
    expect(sent).toHaveLength(0);
    yield* sql`DROP TRIGGER break_save`;
    yield* home.report({ events: [a] });
    yield* home.report({ events: [a, b] });

    expect(sent.filter((s) => s.text.includes("Failed"))).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});
it.effect("leaves a failed request to its correlated reply", () => {
  const { layer, sent } = makeHome({ answering: [RunId.make("r")] });
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    yield* home.updateWatches(threadId, (h) => ({
      ...h,
      watches: [
        {
          environmentId: EnvironmentId.make("peer"),
          threadId: ThreadId.make("task"),
          reason: "requested",
        },
      ],
    }));
    const e = {
      ...event("task", "completed"),
      environmentId: EnvironmentId.make("peer"),
      runId: RunId.make("r"),
    };
    yield* home.report({ events: [e] });
    expect(sent).toHaveLength(0);
    yield* home.report({
      events: [{ ...e, kind: "failed", runId: undefined, attentionKeys: ["failed:r"] }],
    });

    expect(sent).toHaveLength(0);
    const archive = yield* home.activity({ threadId, action: { kind: "list" } });
    expect(archive.items.filter((item) => item.kind === "failed")).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "retries a committed batch with the original command and body after a lost acknowledgement",
  () => {
    const { layer, sent } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const { threadId } = yield* home.enable({ modelSelection });
      yield* home.updateWatches(threadId, (h) => ({ ...h, watchAll: true }));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER lose_ack BEFORE DELETE ON home_pending BEGIN SELECT RAISE(ABORT, 'disk fault'); END`;
      const a = { ...event("task", "failed"), attentionKeys: ["failed:a"] },
        b = { ...event("task2", "approval"), attentionKeys: ["approval:b"] };
      expect((yield* Effect.exit(home.report({ events: [a, b] })))._tag).toBe("Failure");
      yield* sql`DROP TRIGGER lose_ack`;
      yield* home.report({ events: [b] });
      yield* home.report({ events: [a, b] });
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual(sent[1]);
      expect(yield* sql`SELECT * FROM home_pending`).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "catch-up keeps offline evidence scoped by host and ignores answered or reviewed items",
  () => {
    const { layer, sent } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const { threadId } = yield* home.enable({ modelSelection });
      const sql = yield* SqlClient.SqlClient;
      const read = () => home.activity({ threadId, action: { kind: "catchUp" } });
      for (const host of ["one", "two", "one"]) {
        yield* sql`INSERT OR IGNORE INTO home_activity(id,home_thread_id,kind,payload_json,command_id)
 VALUES(${host},${threadId},'approval',json_object('threadId','worker','environmentId',${host},'attentionKeys',json_array('approval:request')),'dispatch')`;
      }
      yield* sql`INSERT INTO home_watch_cursors VALUES('one','worker','{"attention":["approval:next"]}')`;
      yield* sql`INSERT INTO home_activity(id,home_thread_id,kind,payload_json,command_id)
 VALUES('failure',${threadId},'failed','{"runId":"run-A"}','command'),('loser',${threadId},'result','{}',null)`;
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25)
 INSERT INTO home_activity(id,home_thread_id,kind,payload_json) SELECT i,${threadId},'send','{}' FROM n`;
      const [failure, approval] = (yield* read()).items;
      expect((yield* read()).items.map((i) => i.environmentId)).toEqual([null, "two"]);
      for (const id of [approval!.id, failure!.id, failure!.id])
        yield* home.activity({ threadId, action: { kind: "review", id } });
      expect((yield* read()).items).toEqual([approval]);
      expect(
        (yield* home.activity({ threadId, action: { kind: "detail", id: failure!.id } })).items[0]
          ?.text,
      ).toBe("run-A");
      yield* sql`INSERT INTO home_watch_cursors VALUES('two','worker','{"attention":null}')`;
      expect((yield* read()).items).toEqual([]);
      expect(sent).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "scopes, pages and expires Home activity without reading the body until requested",
  () => {
    const { layer, sent } = makeHome();
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const { threadId } = yield* home.enable({ modelSelection });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<21)
 INSERT INTO home_activity(id,home_thread_id,kind,payload_json) SELECT i,${threadId},'send','{"text":"private","senderThreadId":"worker"}' FROM n`;
      yield* sql`INSERT INTO home_activity(id,home_thread_id,kind,payload_json,recorded_at) VALUES('old',${threadId},'send','{}',datetime('now','-31 days')),('other','other','send','{}',CURRENT_TIMESTAMP)`;
      const first = yield* home.activity({ threadId, action: { kind: "list" } });
      expect(first.items).toHaveLength(20);
      expect(first.items.every((item) => item.text === null)).toBe(true);
      const second = yield* home.activity({
        threadId,
        action: { kind: "list", before: first.next! },
      });
      expect(second.items).toHaveLength(1);
      expect(second.next).toBeNull();
      const detail = yield* home.activity({
        threadId,
        action: { kind: "detail", id: first.items[0]!.id },
      });
      expect(detail.items[0]).toMatchObject({
        text: "private",
        threadId: "worker",
        status: "saved",
      });
      expect(
        (yield* Effect.exit(
          home.activity({ threadId: ThreadId.make("other"), action: { kind: "clear" } }),
        ))._tag,
      ).toBe("Failure");
      yield* home.activity({ threadId, action: { kind: "clear" } });
      expect(yield* sql`SELECT id FROM home_activity`).toEqual([{ id: "other" }]);
      expect(sent).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "keeps individual approval details distinct and invalidates cleared rows across clients",
  () => {
    const { layer, approvals } = makeHome();
    approvals.push({ type: "approval_request", requestId: "a", prompt: "sample.txt" });
    return Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const { threadId } = yield* home.enable({ modelSelection });
      yield* home.updateWatches(threadId, (h) => ({ ...h, watchAll: true }));
      yield* home.report({
        events: [{ ...event("first", "approval"), attentionKeys: ["approval:a", "approval:b"] }],
      });
      const rows = (yield* home.activity({ threadId, action: { kind: "list" } })).items;
      const detail = (id: number) => home.activity({ threadId, action: { kind: "detail", id } });
      const items = yield* Effect.forEach(rows, (row) => detail(row.id));
      expect(items.map((page) => page.items[0]?.evidence)).toEqual(["approval:b", "approval:a"]);
      expect(items.map((page) => page.items[0]?.text)).toEqual([null, "sample.txt"]);
      expect(rows.every((row) => row.text === null)).toBe(true);
      yield* home.report({
        events: [
          {
            ...event("first", "approval"),
            environmentId: EnvironmentId.make("peer"),
            attentionKeys: ["approval:a"],
          },
        ],
      });
      const [remote] = (yield* home.activity({ threadId, action: { kind: "list" } })).items;
      expect((yield* detail(remote!.id)).items[0]).toMatchObject({
        environmentId: "peer",
        text: null,
        evidence: "approval:a",
      });
      yield* home.activity({ threadId, action: { kind: "clear" } });
      yield* home.report({
        events: [{ ...event("second", "question"), attentionKeys: ["question:c"] }],
      });
      for (const row of rows) expect((yield* detail(row.id)).items).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("expires old activity on disable", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO home_activity(id,home_thread_id,kind,payload_json,recorded_at) VALUES('expired',${threadId},'send','{}',datetime('now','-31 days'))`;
    yield* home.disable();
    expect(yield* sql`SELECT id FROM home_activity`).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});

it.effect("refuses disabling a replacement Home when expectedThreadId is stale", () => {
  const { layer } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const first = yield* home.enable({ modelSelection });
    const fresh = yield* home.startFresh({ expectedThreadId: first.threadId });
    const rejected = yield* home.disable({ expectedThreadId: first.threadId }).pipe(Effect.flip);
    expect(rejected.message).toContain("no longer Home");
    expect(yield* home.isHome(fresh.threadId)).toBe(true);
    yield* home.disable({ expectedThreadId: fresh.threadId });
    expect(yield* home.isHome(fresh.threadId)).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("a resolved peer approval stays resolved after a second unlink", () =>
  Effect.gen(function* () {
    const { layer, sent } = makeHome();
    const ticks = yield* Queue.unbounded<void>();
    const looks = yield* Queue.unbounded<void>();
    let connected = true;
    let pending = true;
    const worker = ThreadId.make("same-worker");
    const hosts = ["one", "two"].map((label) => ({
      environmentId: EnvironmentId.make(label),
      label,
    }));
    const fixture = HomeWatcher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed({ environmentId, label: "hub" } as never),
          }),
          Layer.mock(Links.PeerLinks)({
            disabled: undefined,
            names: Effect.suspend(() => {
              const visible = connected ? hosts : hosts.slice(1);
              return Effect.as(Queue.offer(looks, undefined), visible);
            }),
          }),
          Layer.mock(Forward.PeerForwarding)({
            call: (_scope, tool, id) =>
              Effect.succeed(
                (tool.name === "t3_thread_list"
                  ? {
                      threads: [
                        {
                          threadId: worker,
                          title: "remote",
                          latestRunId: "run",
                          status: pending || id === "two" ? "waiting" : "running",
                          updatedAt: pending ? "a" : "b",
                          settled: false,
                          parentThreadId: null,
                          relationshipToParent: null,
                        },
                      ],
                      nextCursor: null,
                    }
                  : { requestIds: [], approvalRequestIds: ["same-approval"] }) as never,
              ),
          }),
        ),
      ),
      Layer.provideMerge(layer),
    );
    yield* Effect.gen(function* () {
      const home = yield* HomeService.HomeService;
      const { threadId } = yield* home.enable({ modelSelection });
      yield* home.updateWatches(threadId, (h) => ({
        ...h,
        watches: hosts.map(({ environmentId }) => ({
          environmentId,
          threadId: worker,
          reason: "launched",
        })),
      }));
      const watch = yield* HomeWatcher.HomeWatcher;
      const cycle = Effect.andThen(Queue.offer(ticks, undefined), Queue.take(looks));
      const check = () =>
        Effect.gen(function* () {
          yield* cycle;
          yield* cycle;
          const current = (yield* home.activity({ threadId, action: { kind: "catchUp" } })).items
            .map((i) => i.environmentId)
            .sort();
          expect(sent).toHaveLength(1);
          return current;
        });
      yield* watch.start();
      yield* Queue.take(looks);
      expect(yield* check()).toEqual(["one", "two"]);
      connected = false;
      expect(yield* check()).toEqual(["one", "two"]);
      pending = false;
      connected = true;
      expect(yield* check()).toEqual(["two"]);
      connected = false;
      expect(yield* check()).toEqual(["two"]);
    }).pipe(
      Effect.provide(fixture),
      Effect.provideService(HomeWatcher.LinkedLookTicks, Stream.fromQueue(ticks)),
      Effect.provideService(HomeWatcher.GatherDelay, Duration.zero),
      Effect.scoped,
    );
  }),
);
it.effect(
  "starting fresh preserves pending approvals without copying history or waking Home",
  () => {
    const { layer, sent } = makeHome();
    return Effect.gen(function* () {
      const h = yield* HomeService.HomeService;
      const { threadId } = yield* h.enable({ modelSelection });
      yield* h.updateWatches(threadId, (x) => ({ ...x, watchAll: true }));
      const report = () =>
        h.report({ events: [{ ...event("task", "approval"), attentionKeys: ["approval:a"] }] });
      yield* report();
      yield* h.report({
        events: [{ ...event("old", "failed"), attentionKeys: ["failed:yesterday"] }],
      });
      const second = yield* h.startFresh({ expectedThreadId: threadId });
      yield* report();
      const rows = (yield* h.activity({ ...second, action: { kind: "catchUp" } })).items;
      expect(sent).toHaveLength(2);
      expect(rows[0]).toMatchObject({ kind: "approval", status: "saved" });
      expect(rows.length).toBe(1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps local and linked captain completions in Activity even on explicit watches", () => {
  const { layer, sent } = makeHome();
  return Effect.gen(function* () {
    const home = yield* HomeService.HomeService;
    const { threadId } = yield* home.enable({ modelSelection });
    const local = event("captain", "completed");
    const linked = { ...local, environmentId: EnvironmentId.make("peer"), captain: true };
    yield* home.updateWatches(threadId, (current) => ({
      ...current,
      watches: [local, linked].map((row) => ({
        threadId: row.threadId,
        environmentId: row.environmentId,
        reason: "requested",
      })),
    }));
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO captains VALUES ('captain','Captain','job','disk','red','pixel',1,1)`;
    yield* home.report({ events: [local, linked] });
    expect(sent).toHaveLength(0);
    expect((yield* home.activity({ threadId, action: { kind: "list" } })).items).toHaveLength(2);
    yield* home.report({
      events: [
        { ...local, kind: "failed" },
        { ...linked, kind: "approval" },
        { ...local, kind: "question" },
      ],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("Needs approval");
    expect(sent[0]?.text).toContain("Asks a question");
    expect(sent[0]?.text).toContain("Failed");
  }).pipe(Effect.provide(layer));
});
