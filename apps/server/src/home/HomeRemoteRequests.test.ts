import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestratorMcpThreadReadInput,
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

/** A page of the thread's activity there, oldest first, with the cursor to the page before it. */
const page = (
  items: ReadonlyArray<{
    readonly position: number;
    readonly type: string;
    readonly runId: RunId;
    readonly text: string;
  }>,
  earlierPosition: number | null = null,
) =>
  ({
    thread: { relationshipToParent: null },
    items: items.map((item) => ({ status: "completed", textTruncated: false, ...item })),
    earlierPosition,
  }) as unknown as OrchestratorMcpThreadReadResult;

/** A completed `t3_thread_send` there to Home's thread here. */
const sendToHome = (position: number, run: RunId, message: string, replyToMessageId?: string) => ({
  position,
  type: "dynamic_tool",
  runId: run,
  text: JSON.stringify(
    {
      toolName: "mcp__t3-code__t3_thread_send",
      input: { environmentId: hub, threadId: home, message, replyToMessageId },
      output: { threadId: home, delivery: replyToMessageId ? "queued" : "recorded" },
    },
    null,
    2,
  ),
});

/**
 * One server's follower: what it hears there, and what it delivers into Home's thread. A wait
 * scripted as `held`, or every wait without a script, is handed to the test to answer.
 */
const follower = (there: {
  readonly waits?: ReadonlyArray<OrchestratorMcpThreadWaitResult | "never" | "held">;
  readonly reply:
    | OrchestratorMcpThreadReadResult
    | ((input: OrchestratorMcpThreadReadInput) => OrchestratorMcpThreadReadResult);
}) =>
  Effect.gen(function* () {
    const deliveries = yield* Queue.unbounded<{
      readonly input: ThreadManagement.CoordinationResultInput;
      readonly actor: unknown;
    }>();
    const held = yield* Queue.unbounded<Deferred.Deferred<OrchestratorMcpThreadWaitResult>>();
    const registered: Array<unknown> = [];
    const waits = yield* Ref.make(there.waits ?? []);
    const hold = Deferred.make<OrchestratorMcpThreadWaitResult>().pipe(
      Effect.tap((wait) => Queue.offer(held, wait)),
      Effect.flatMap(Deferred.await),
    );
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
                ? hold
                : Ref.modify(waits, ([next, ...rest]) => [next, rest] as const).pipe(
                    Effect.flatMap((next) =>
                      next === "held"
                        ? hold
                        : next === "never"
                          ? Effect.never
                          : Effect.succeed(next ?? waited({ status: "running", timedOut: true })),
                    ),
                  ),
            readThread: (_scope, _environmentId, input) =>
              Effect.succeed(typeof there.reply === "function" ? there.reply(input) : there.reply),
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

it.effect("counts a restart's continuation of a requested run there as its answer", () =>
  withDatabase(
    Effect.gen(function* () {
      const continuation = RunId.make("run-1-continued");
      const { layer, deliveries, held } = yield* follower({
        // Asked there, the requests' run went on as the continuation.
        waits: ["held", "held", waited({ runId: continuation }), waited({ runId: continuation })],
        reply: page([
          { position: 0, type: "user_message", runId, text: "Which dependency is pinned?" },
          { position: 1, type: "user_message", runId: continuation, text: "Continue." },
          {
            position: 2,
            type: "assistant_message",
            runId: continuation,
            text: "Pinned to version 3.",
          },
        ]),
      });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* requests.track(request);
        const following = yield* Queue.take(held);
        // Home steered a second request into that run before a restart cut it.
        yield* requests.track({ ...request, messageId: MessageId.make("message-2") });
        yield* Queue.take(held);
        // The followers' waits are still out, as while the link was down, when the watch there
        // sees the continuation complete.
        expect(yield* requests.answers(studio, worker, continuation)).toBe(true);
        expect(yield* requests.answers(studio, worker, RunId.make("run-2"))).toBe(false);

        // The continuation answers both requests once, for the latest.
        yield* Deferred.succeed(following, waited({ runId: continuation }));
        expect(yield* Queue.take(deliveries)).toMatchObject({
          input: {
            requestMessageId: "home-request:studio:message-2",
            sourceRunId: continuation,
            text: "Pinned to version 3.",
          },
        });
        // Once its follower heard, the continuation answers without asking there.
        expect(yield* requests.answers(studio, worker, continuation)).toBe(true);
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
            failed: true,
            threadId: home,
            requestMessageId,
            sourceRunId: runId,
            text: expect.stringContaining("Worker failed."),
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

it.effect("groups only the linked requests answered by a failed continuation", () =>
  withDatabase(
    Effect.gen(function* () {
      const { layer, deliveries, held } = yield* follower({ reply: read(null) });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        const continued = RunId.make("continued");
        yield* requests.track(request);
        const first = yield* Queue.take(held);
        yield* requests.track({ ...request, messageId: MessageId.make("two") });
        yield* Queue.take(held);
        yield* requests.track({ ...request, messageId: MessageId.make("three"), runId: continued });
        yield* Queue.take(held);
        yield* requests.track({
          ...request,
          messageId: MessageId.make("independent"),
          runId: RunId.make("later"),
        });
        yield* Queue.take(held);
        yield* Deferred.succeed(first, waited({ status: "failed", runId: continued }));
        expect((yield* Queue.take(deliveries)).input).toMatchObject({
          failed: true,
          sourceRunId: continued,
          requestMessageId: "home-request:studio:three",
          requestMessageIds: [
            requestMessageId,
            "home-request:studio:two",
            "home-request:studio:three",
          ],
        });
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ),
);

it.effect("answers the requests Home steered into one run there once, for the latest", () =>
  withDatabase(
    Effect.gen(function* () {
      const { layer, deliveries, held } = yield* follower({
        reply: page([
          sendToHome(1, runId, "Answered only the first request.", requestMessageId),
          { position: 2, type: "assistant_message", runId, text: "Pinned to version 3." },
          {
            position: 3,
            type: "assistant_message",
            runId: RunId.make("run-2"),
            text: "Later reply.",
          },
        ]),
      });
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

it.effect("reads back to the reply of a run the thread there has since gone past", () =>
  withDatabase(
    Effect.gen(function* () {
      const later = RunId.make("run-2");
      const { layer, deliveries } = yield* follower({
        waits: [waited({})],
        // The thread went on while this server was down: the newest page holds only a later run.
        reply: ({ beforePosition }) =>
          beforePosition === 2
            ? page([
                { position: 0, type: "user_message", runId, text: "Which dependency is pinned?" },
                { position: 1, type: "assistant_message", runId, text: "Pinned to version 3." },
              ])
            : page(
                [
                  { position: 2, type: "user_message", runId: later, text: "And the lockfile?" },
                  { position: 3, type: "assistant_message", runId: later, text: "Up to date." },
                ],
                2,
              ),
      });
      yield* HomeRemoteRequests.HomeRemoteRequests.pipe(
        Effect.flatMap((requests) => requests.track(request)),
        Effect.andThen(Queue.take(deliveries)),
        Effect.map(({ input }) => expect(input).toMatchObject({ text: "Pinned to version 3." })),
        Effect.provide(layer),
        Effect.scoped,
      );
    }),
  ),
);

it.effect("a recorded send does not swallow the requested reply", () =>
  withDatabase(
    Effect.gen(function* () {
      const nextRun = RunId.make("run-2");
      const { layer, deliveries, held } = yield* follower({
        reply: page([
          { position: 0, type: "user_message", runId, text: "Which dependency is pinned?" },
          sendToHome(1, runId, "Checking the version."),
          { position: 2, type: "assistant_message", runId, text: "Pinned to version 3." },
          { position: 3, type: "user_message", runId: nextRun, text: "Upgrade it." },
          // A report mid-job is not the answer: the run went on working after it.
          sendToHome(4, nextRun, "Upgrading now."),
          { position: 5, type: "command_execution", runId: nextRun, text: "$ vp i" },
          { position: 6, type: "assistant_message", runId: nextRun, text: "Upgraded to 4." },
        ]),
      });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* requests.track(request);
        yield* Deferred.succeed(yield* Queue.take(held), waited({}));
        expect(yield* Queue.take(deliveries)).toMatchObject({
          input: { requestMessageId, text: "Pinned to version 3." },
        });
        yield* requests.track({
          ...request,
          messageId: MessageId.make("message-2"),
          runId: nextRun,
        });
        yield* Deferred.succeed(yield* Queue.take(held), waited({ runId: nextRun }));
        expect(yield* Queue.take(deliveries)).toMatchObject({
          input: { requestMessageId: "home-request:studio:message-2", text: "Upgraded to 4." },
        });
        // The follower delivered the first reply, so a restart does not follow it again.
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT answered FROM home_remote_requests
            WHERE request_message_id = ${requestMessageId}`,
        ).toEqual([{ answered: 1 }]);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ),
);

it.effect("a stale linked reply id must not close an unrelated request", () =>
  withDatabase(
    Effect.gen(function* () {
      const stale = sendToHome(1, runId, "answer to earlier request", "home-request:studio:older");
      const { layer, deliveries, held } = yield* follower({
        reply: page([
          stale,
          { position: 2, type: "assistant_message", runId, text: "Final answer B" },
          { position: 3, type: "assistant_message", runId: RunId.make("next"), text: "sentinel" },
        ]),
      });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* requests.track(request);
        const first = yield* Queue.take(held);
        yield* requests.track({
          ...request,
          messageId: MessageId.make("second"),
          runId: RunId.make("next"),
        });
        const second = yield* Queue.take(held);
        yield* Deferred.succeed(first, waited({}));
        yield* Deferred.succeed(second, waited({ runId: RunId.make("next") }));
        const result = yield* Queue.take(deliveries);

        expect(result.input).toMatchObject({ text: "Final answer B" });
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ),
);

it.effect("reports terminal failure with a source link even if the last reply was progress", () =>
  withDatabase(
    Effect.gen(function* () {
      const { layer, deliveries } = yield* follower({
        waits: [waited({ status: "failed" })],
        reply: read("Only starting the build."),
      });
      yield* Effect.gen(function* () {
        const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
        yield* requests.track(request);
        const { input } = yield* Queue.take(deliveries);
        expect(input.failed).toBe(true);
        expect(input.text).toContain("Worker failed.");
        expect(input.text).toContain("studio/worker");
        expect(input.text).not.toContain("starting");
        expect(yield* requests.answers(studio, worker, runId)).toBe(true);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ),
);
