import addAncestry from "../persistence/ForkMigrations/009_HomeRemoteAncestry.ts";
import addRefusedWaits from "../persistence/ForkMigrations/010_HomeRefusedWaits.ts";
import addReservations from "../persistence/ForkMigrations/011_HomeResultReservations.ts";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import createTable from "../persistence/ForkMigrations/005_HomeRemoteRequests.ts";
import createActivity from "../persistence/ForkMigrations/006_HomeActivity.ts";
import createDelivery from "../persistence/ForkMigrations/007_HomeDelivery.ts";
import { claimFailure, holdRemoteReply, outcomeKey } from "./homeDelivery.ts";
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
    | ((input: OrchestratorMcpThreadReadInput) => OrchestratorMcpThreadReadResult)
    | Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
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
              Effect.isEffect(there.reply)
                ? there.reply
                : Effect.succeed(
                    typeof there.reply === "function" ? there.reply(input) : there.reply,
                  ),
          }),
        ),
      ),
    );
    return { layer, deliveries, held, registered };
  });

const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" }));
    yield* createTable.pipe(
      Effect.andThen(createActivity),
      Effect.andThen(createDelivery),
      Effect.andThen(addAncestry),
      Effect.andThen(addRefusedWaits),
      Effect.andThen(addReservations),
      Effect.provideContext(database),
    );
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

const denied = new OrchestratorMcpFailure({ code: "capability_denied", message: "Link expired" });

it.effect.each(["direct", "signal"])(
  "holds the first reply across known same-run requests before a wait returns: %s",
  (second) =>
    withDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const other = MessageId.make("home-request:studio:second");
        yield* sql`INSERT INTO home_remote_requests(request_message_id,requester_thread_id,environment_id,thread_id,run_id)
        VALUES (${requestMessageId},${home},${studio},${worker},${runId}),
          (${other},${home},${studio},${worker},${runId}),
          ('independent',${home},${studio},${worker},'another')`;
        yield* claimFailure(sql, home, request, "unrelated", CommandId.make("failure"));
        expect(yield* holdRemoteReply(sql, home, request, { requestMessageId }, "First")).toBe(
          true,
        );
        expect(
          yield* holdRemoteReply(
            sql,
            home,
            request,
            second === "direct" ? { requestMessageId: other } : { runId },
            "Changed",
          ),
        ).toBe(true);
        expect(yield* sql`SELECT pending_reply FROM home_remote_requests ORDER BY rowid`).toEqual([
          { pending_reply: "First" },
          { pending_reply: "First" },
          { pending_reply: null },
        ]);
      }),
    ),
);

it.effect.each(["same run", "continuation", "held reply"])(
  "a denied timeline cannot close a concurrent answer: %s",
  (kind) =>
    withDatabase(
      Effect.gen(function* () {
        const terminal = kind === "same run" ? runId : RunId.make("continued");
        const reading = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const refused = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const release = yield* Deferred.make<void>();
        const { layer, deliveries, held } = yield* follower({
          reply: Effect.gen(function* () {
            if (yield* Deferred.succeed(reading, yield* Effect.fiber)) {
              yield* Deferred.await(release);
              if (kind === "held reply") return yield* denied;
              return page([
                { position: 0, type: "assistant_message", runId: terminal, text: "Answer" },
              ]);
            }
            yield* Deferred.succeed(refused, yield* Effect.fiber);
            return yield* denied;
          }),
        });
        yield* Effect.gen(function* () {
          const remote = yield* HomeRemoteRequests.HomeRemoteRequests;
          const sql = yield* SqlClient.SqlClient;
          yield* remote.track(request);
          const first = yield* Queue.take(held);
          yield* remote.track({ ...request, runId: terminal, messageId: MessageId.make("second") });
          const second = yield* Queue.take(held);
          if (kind === "held reply")
            yield* sql`UPDATE home_remote_requests SET pending_reply='Keep' WHERE request_message_id=${requestMessageId}`;
          yield* Deferred.succeed(first, waited({ runId: terminal }));
          const late = yield* Deferred.await(reading);
          if (kind === "held reply")
            expect(yield* holdRemoteReply(sql, home, request, { runId: terminal }, "Changed")).toBe(
              true,
            );
          yield* Deferred.succeed(second, waited({ runId: terminal }));
          yield* Fiber.await(yield* Deferred.await(refused));
          expect(yield* sql`SELECT id FROM home_delivery_keys`).toEqual([]);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.await(late);
          const sent = yield* Queue.clear(deliveries);
          expect(sent.map(({ input }) => input.text)).toEqual([
            kind === "held reply" ? "Keep" : "Answer",
          ]);
          expect(sent[0]!.input.sourceRunId).toBe(terminal);
          expect(
            yield* sql`SELECT * FROM home_remote_requests WHERE answered=0 OR wait_refused=1`,
          ).toEqual([]);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
    ),
);

it.effect.each(["unread", "receipt", "subagent", "correlated send"])(
  "a denied timeline retries only unresolved reads after restart: %s",
  (kind) =>
    withDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const terminal = RunId.make("continued");
        const closed = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        let reads = 0;
        const before = yield* follower({
          waits: [waited({ runId: terminal }), waited({ runId: terminal }), "never"],
          reply: Effect.gen(function* () {
            reads++;
            yield* Deferred.succeed(closed, yield* Effect.fiber);
            if (kind === "correlated send")
              return page([sendToHome(0, terminal, "Already sent", requestMessageId)]);
            if (kind !== "subagent") return yield* denied;
            const response = read("For parent");
            return {
              ...response,
              thread: { ...response.thread, relationshipToParent: "subagent" as const },
            };
          }),
        });
        if (kind === "receipt")
          yield* sql`INSERT INTO home_delivery_keys VALUES (${outcomeKey(home, request, runId)},'first')`;
        yield* Effect.gen(function* () {
          const remote = yield* HomeRemoteRequests.HomeRemoteRequests;
          yield* remote.start();
          yield* remote.track(request);
          yield* Fiber.await(yield* Deferred.await(closed));
          yield* TestClock.adjust("4 minutes");
          expect(reads).toBe(1);
          yield* TestClock.adjust("1 minute");
          expect(reads).toBe(kind === "unread" ? 2 : 1);
          expect(yield* Queue.clear(before.deliveries)).toEqual([]);
        }).pipe(Effect.provide(before.layer), Effect.scoped);
        expect(yield* sql`SELECT terminal_run_id, answered FROM home_remote_requests`).toEqual([
          { terminal_run_id: terminal, answered: kind === "unread" ? 0 : 1 },
        ]);
        if (kind === "receipt")
          expect(
            yield* sql`SELECT command_id FROM home_delivery_keys WHERE id=${outcomeKey(home, request, terminal)}`,
          ).toEqual([{ command_id: "first" }]);
        const after = yield* follower({
          waits: [waited({ runId: terminal })],
          reply: page([
            { position: 0, type: "assistant_message", runId: terminal, text: "Recovered" },
          ]),
        });
        yield* Effect.gen(function* () {
          yield* (yield* HomeRemoteRequests.HomeRemoteRequests).start();
          yield* TestClock.adjust("10 minutes");
          const sent = yield* Queue.clear(after.deliveries);
          expect(sent.map(({ input }) => input.text)).toEqual(
            kind === "unread" ? ["Recovered"] : [],
          );
        }).pipe(Effect.provide(after.layer), Effect.scoped);
      }),
    ),
);

it.effect("delivers the held independent reply after a restart", () =>
  withDatabase(
    Effect.gen(function* () {
      const before = yield* follower({ waits: ["never"], reply: read(null) });
      yield* HomeRemoteRequests.HomeRemoteRequests.pipe(
        Effect.flatMap((requests) => requests.track(request)),
        Effect.provide(before.layer),
        Effect.scoped,
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE home_remote_requests SET pending_reply='Independent' WHERE request_message_id=${requestMessageId}`;
      const after = yield* follower({ waits: [waited({})], reply: read("Automatic fallback") });
      yield* HomeRemoteRequests.HomeRemoteRequests.pipe(
        Effect.flatMap((requests) => requests.start()),
        Effect.andThen(Queue.take(after.deliveries)),
        Effect.map(({ input }) =>
          expect(input).toMatchObject({ requestMessageId, text: "Independent" }),
        ),
        Effect.provide(after.layer),
        Effect.scoped,
      );
    }),
  ),
);

it.effect.each([
  { reverseRegistration: false, originalFirst: true },
  { reverseRegistration: false, originalFirst: false },
  { reverseRegistration: true, originalFirst: true },
  { reverseRegistration: true, originalFirst: false },
])(
  "keeps the ancestor of a failed continuation, reverse registration $reverseRegistration, original first $originalFirst",
  ({ reverseRegistration, originalFirst }) =>
    withDatabase(
      Effect.gen(function* () {
        const { layer, deliveries, held } = yield* follower({ reply: read(null) });
        yield* Effect.gen(function* () {
          const requests = yield* HomeRemoteRequests.HomeRemoteRequests;
          const continued = RunId.make("continued");
          const continuation = { ...request, runId: continued, messageId: MessageId.make("two") };
          yield* requests.track(reverseRegistration ? continuation : request);
          const firstWait = yield* Queue.take(held);
          yield* requests.track(reverseRegistration ? request : continuation);
          const lastWait = yield* Queue.take(held);
          const original = reverseRegistration ? lastWait : firstWait;
          const second = reverseRegistration ? firstWait : lastWait;
          const failed = waited({ runId: continued, status: "failed" });
          if (!originalFirst) {
            yield* Deferred.succeed(second, failed);
            expect((yield* Queue.take(deliveries)).input.requestMessageId).toBe(
              "home-request:studio:two",
            );
          }
          yield* Deferred.succeed(original, failed);
          expect((yield* Queue.take(deliveries)).input).toMatchObject({
            sourceRunId: continued,
            failed: true,
            ancestorRunIds: [runId],
            requestMessageIds: reverseRegistration
              ? ["home-request:studio:two", requestMessageId]
              : [requestMessageId, "home-request:studio:two"],
          });
        }).pipe(Effect.provide(layer), Effect.scoped);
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
