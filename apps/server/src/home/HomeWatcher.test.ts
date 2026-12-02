import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpThreadListItem,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HomeService from "./HomeService.ts";
import * as HomeWatcher from "./HomeWatcher.ts";
import type { HomeWatchEvent } from "./homeWatch.ts";

const hub = EnvironmentId.make("hub");
const studio = EnvironmentId.make("studio");
const home = ThreadId.make("home:1");

const shell = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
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
    deletedAt: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const item = (id: string, overrides: Partial<OrchestratorMcpThreadListItem> = {}) =>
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

it.effect("wakes Home for watched threads here as they change and there as it looks", () =>
  Effect.gen(function* () {
    const here = yield* Ref.make([shell("local")]);
    const there = yield* Ref.make([item("remote")]);
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const ticks = yield* Queue.unbounded<void>();
    // Each look here reads the shells, and each look there reads the list.
    const lookedHere = yield* Queue.unbounded<void>();
    const lookedThere = yield* Queue.unbounded<void>();
    const reports = yield* Queue.unbounded<ReadonlyArray<HomeWatchEvent>>();
    const layer = HomeWatcher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({
            home: {
              threadId: home,
              watches: [
                { environmentId: hub, threadId: ThreadId.make("local"), reason: "launched" },
                { environmentId: studio, threadId: ThreadId.make("remote"), reason: "launched" },
              ],
            },
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed({ environmentId: hub, label: "Desk" } as never),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            streamDomainEvents: Stream.fromQueue(events),
            getShellSnapshot: () =>
              Queue.offer(lookedHere, undefined).pipe(
                Effect.andThen(Ref.get(here)),
                Effect.map((threads) => ({ threads }) as never),
              ),
            getThreadShell: (threadId) => Effect.succeed(shell(threadId)),
          }),
          Layer.mock(PeerLinks.PeerLinks)({
            enabled: Effect.succeed(true),
            names: Effect.succeed([{ environmentId: studio, label: "Studio" }]),
          }),
          Layer.mock(PeerForwarding.PeerForwarding)({
            call: (_scope, tool) =>
              (tool.name === "t3_thread_list"
                ? Queue.offer(lookedThere, undefined).pipe(
                    Effect.andThen(Ref.get(there)),
                    Effect.map((threads) => ({
                      projectId: null,
                      currentThreadId: null,
                      threads,
                      nextCursor: null,
                      total: threads.length,
                    })),
                  )
                : Effect.succeed({
                    requestIds: [],
                    approvalRequestIds: [RuntimeRequestId.make("approval")],
                  })) as never,
          }),
          Layer.mock(HomeService.HomeService)({
            report: ({ events: reported }) => Queue.offer(reports, reported).pipe(Effect.asVoid),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* (yield* HomeWatcher.HomeWatcher).start();
      // The first look only sets what each watched thread shows now.
      yield* Queue.take(lookedHere);

      // A thread here completes: its events wake the watch, which reads it again.
      yield* Ref.set(here, [
        shell("local", {
          status: "completed",
          activityRunStatus: null,
          latestRunStartedAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
        }),
      ]);
      yield* Queue.offer(events, { type: "run.updated" } as OrchestrationV2DomainEvent);
      expect(yield* Queue.take(reports)).toMatchObject([
        { environmentId: hub, environmentLabel: "Desk", threadId: "local", kind: "completed" },
      ]);

      // A thread there waits on an approval: the next look there finds it.
      yield* Queue.offer(ticks, undefined);
      yield* Queue.take(lookedThere);
      yield* Ref.set(there, [item("remote", { status: "waiting" })]);
      yield* Queue.offer(ticks, undefined);
      expect(yield* Queue.take(reports)).toMatchObject([
        { environmentId: studio, environmentLabel: "Studio", threadId: "remote", kind: "approval" },
      ]);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HomeWatcher.LinkedLookTicks, Stream.fromQueue(ticks)),
      Effect.provideService(HomeWatcher.GatherDelay, Duration.zero),
      Effect.scoped,
    );
  }),
);
