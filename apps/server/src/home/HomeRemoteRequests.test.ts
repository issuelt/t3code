import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadWaitResult,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import createTable from "../persistence/ForkMigrations/005_HomeRemoteRequests.ts";
import * as HomeRemoteRequests from "./HomeRemoteRequests.ts";

const hub = EnvironmentId.make("hub");
const studio = EnvironmentId.make("studio");
const home = ThreadId.make("home:1");
const worker = ThreadId.make("worker");
const runId = RunId.make("run-1");
const request = {
  requesterThreadId: home,
  environmentId: studio,
  threadId: worker,
  messageId: MessageId.make("message-1"),
  runId,
};
const requestMessageId = MessageId.make("home-request:studio:message-1");

const waited = (overrides: Partial<OrchestratorMcpThreadWaitResult>) =>
  ({
    threadId: worker,
    runId,
    status: "completed",
    timedOut: false,
    ...overrides,
  }) satisfies OrchestratorMcpThreadWaitResult;

const read = (text: string | null) =>
  ({
    thread: { relationshipToParent: null },
    items: [
      { type: "user_message", runId, text: "Which dependency is pinned?", textTruncated: false },
      ...(text === null ? [] : [{ type: "assistant_message", runId, text, textTruncated: false }]),
    ],
  }) as unknown as OrchestratorMcpThreadReadResult;

/**
 * One server's follower: what it hears there, and what it delivers into Home's thread. Without
 * scripted waits, each wait there is handed to the test to answer.
 */
const follower = (there: {
  readonly waits?: ReadonlyArray<OrchestratorMcpThreadWaitResult | "never">;
  readonly reply: OrchestratorMcpThreadReadResult;
}) =>
  Effect.gen(function* () {
    const deliveries = yield* Queue.unbounded<{
      readonly input: unknown;
      readonly actor: unknown;
    }>();
    const held = yield* Queue.unbounded<Deferred.Deferred<OrchestratorMcpThreadWaitResult>>();
    const registered: Array<unknown> = [];
    const waits = yield* Ref.make(there.waits ?? []);
    const layer = HomeRemoteRequests.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(hub),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: home,
                deletedAt: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
              } as unknown as OrchestrationV2ThreadShell),
            registerCoordinationRequest: (input) => Effect.sync(() => void registered.push(input)),
            deliverCoordinationResult: (input, actor) =>
              Queue.offer(deliveries, { input, actor }).pipe(Effect.as({} as never)),
          }),
          Layer.mock(PeerForwarding.PeerForwarding)({
            waitForThread: () =>
              there.waits === undefined
                ? Deferred.make<OrchestratorMcpThreadWaitResult>().pipe(
                    Effect.tap((wait) => Queue.offer(held, wait)),
                    Effect.flatMap(Deferred.await),
                  )
                : Ref.modify(waits, ([next, ...rest]) => [next, rest] as const).pipe(
                    Effect.flatMap((next) =>
                      next === "never"
                        ? Effect.never
                        : Effect.succeed(next ?? waited({ status: "running", timedOut: true })),
                    ),
                  ),
            readThread: () => Effect.succeed(there.reply),
          }),
        ),
      ),
    );
    return { layer, deliveries, held, registered };
  });

const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" }));
    yield* createTable.pipe(Effect.provideContext(database));
    return yield* effect.pipe(Effect.provideContext(database));
  }).pipe(Effect.scoped);

it.effect("delivers the reply of the run Home's request started there, once it ends", () =>
  withDatabase(
    Effect.gen(function* () {
      const { layer, deliveries, registered } = yield* follower({
        // The first wait there runs out while the run still works.
        waits: [waited({ status: "running", timedOut: true }), waited({})],
        reply: read("Pinned to version 3."),
      });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* requests.track(request);
        expect(registered).toEqual([
          {
            requesterThreadId: home,
            responder: { environmentId: studio, threadId: worker },
            requestMessageId,
          },
        ]);
        expect(yield* Queue.take(deliveries)).toEqual({
          input: {
            threadId: home,
            requestMessageId,
            sourceRunId: runId,
            text: "Pinned to version 3.",
          },
          actor: { environmentId: studio, threadId: worker },
        });
        // Its completion is the answer Home already gets, not separate news.
        expect(yield* requests.answers(studio, worker, runId)).toBe(true);
        expect(yield* requests.answers(studio, worker, RunId.make("run-2"))).toBe(false);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ),
);

it.effect("follows a request still owed an answer again after a restart", () =>
  withDatabase(
    Effect.gen(function* () {
      // The first server stops while the run there still works.
      const before = yield* follower({ waits: ["never"], reply: read(null) });
      yield* HomeRemoteRequests.HomeRemoteRequests.pipe(
        Effect.flatMap((requests) => requests.track(request)),
        Effect.provide(before.layer),
        Effect.scoped,
      );
      const after = yield* follower({ waits: [waited({ status: "failed" })], reply: read(null) });
      yield* HomeRemoteRequests.HomeRemoteRequests.pipe(
        Effect.flatMap((requests) => requests.start()),
        Effect.andThen(Queue.take(after.deliveries)),
        // A run that ended without a reply answers with how it ended.
        Effect.map(({ input }) =>
          expect(input).toEqual({
            threadId: home,
            requestMessageId,
            sourceRunId: runId,
            text: "failed",
          }),
        ),
        Effect.provide(after.layer),
        Effect.scoped,
      );
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT request_message_id FROM home_remote_requests`).toHaveLength(1);
    }),
  ),
);

it.effect("answers the requests Home steered into one run there once, for the latest", () =>
  withDatabase(
    Effect.gen(function* () {
      const { layer, deliveries, held } = yield* follower({ reply: read("Pinned to version 3.") });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* requests.track(request);
        const first = yield* Queue.take(held);
        // Home sends again before the run ends, and the message joins that run.
        yield* requests.track({ ...request, messageId: MessageId.make("message-2") });
        const second = yield* Queue.take(held);
        yield* Deferred.succeed(first, waited({}));
        expect(yield* Queue.take(deliveries)).toMatchObject({
          input: {
            requestMessageId: "home-request:studio:message-2",
            sourceRunId: runId,
            text: "Pinned to version 3.",
          },
        });
        yield* Deferred.succeed(second, waited({}));

        // A later request starts a run of its own, which answers it on its own.
        const nextRun = RunId.make("run-2");
        yield* requests.track({
          ...request,
          messageId: MessageId.make("message-3"),
          runId: nextRun,
        });
        yield* Deferred.succeed(yield* Queue.take(held), waited({ runId: nextRun }));
        expect(yield* Queue.take(deliveries)).toMatchObject({
          input: { requestMessageId: "home-request:studio:message-3", sourceRunId: nextRun },
        });
        // Both steered requests are answered, so a restart follows neither again.
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT request_message_id FROM home_remote_requests
            WHERE answered = 0 AND run_id = ${runId}`,
        ).toEqual([]);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ),
);
