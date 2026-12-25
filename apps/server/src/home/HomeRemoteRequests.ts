/**
 * Home's requests to threads on linked environments. A link reaches only one way, so the
 * environment that ran the request cannot hand its answer back. This side follows the run each
 * request started or joined there and delivers its reply into Home's thread as a coordination
 * result, as a request here is answered.
 */
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  homeFailure,
  answeredBySend,
  coordinationToolItemTypes,
} from "../orchestration-v2/CoordinationDelivery.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { linkExistingResult, outcomeKey, resultCommandId } from "./homeDelivery.ts";

/** A linked environment that stops answering is retried, backing off to five minutes. */
const followRetry = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

/** Long enough for a healthy relay round trip; a stalled link has the completion reported. */
const CONTINUATION_CHECK_TIMEOUT = Duration.seconds(10);

/** The reply's text is cut here, as a read there cuts it; Home reads the thread for the rest. */
const REPLY_MAX_CHARS = 20_000;

/**
 * How many pages a follower reads back for a run's reply: the thread there may have gone on while
 * this server was down. Each page is a call over the link, so a run further back than this gets
 * only how it ended, as a run without a reply does; Home can read the thread for the rest.
 */
const REPLY_MAX_PAGES = 50;

type ThreadItem = OrchestratorMcpThreadReadResult["items"][number];

/** A dynamic tool's text in a read: its call, as JSON. */
const decodeToolCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ toolName: Schema.String, input: Schema.Unknown })),
);

const isReply = (item: ThreadItem) => item.type === "assistant_message";

const isToolWork = (item: ThreadItem) =>
  item.status === "completed" && coordinationToolItemTypes.some((type) => type === item.type);

/**
 * Only a correlated reply answers Home. An ordinary send stays in Home activity.
 */
const sentToHome = (
  lastToolWork: ThreadItem,
  home: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  requestId: MessageId,
) => {
  if (lastToolWork.type !== "dynamic_tool" || lastToolWork.textTruncated) return false;
  const call = decodeToolCall(lastToolWork.text);
  return (
    Option.isSome(call) &&
    answeredBySend(
      [
        {
          type: lastToolWork.type,
          status: lastToolWork.status,
          ordinal: lastToolWork.position,
          ...call.value,
        },
      ],
      home,
      requestId,
    )
  );
};

export interface HomeRemoteRequest {
  readonly requesterThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The request message's id there. */
  readonly messageId: MessageId;
  /** The run the request started, queued or steered into there. */
  readonly runId: RunId;
}

export class HomeRemoteRequests extends Context.Service<
  HomeRemoteRequests,
  {
    /** Records a request Home just sent there and follows its run until it answers. */
    readonly track: (request: HomeRemoteRequest) => Effect.Effect<void, OrchestratorMcpFailure>;
    /**
     * Whether that run there answers one of Home's requests, so its completion is not news. A
     * restart's continuation of such a run answers in its place.
     */
    readonly answers: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      runId: RunId,
      failedHome?: ThreadId,
    ) => Effect.Effect<boolean>;
    /** Follows every request still owed an answer, including after a restart. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/home/HomeRemoteRequests") {}

/** Stop the current attempt when the peer refuses access or no longer knows the run. */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const isTerminal = (status: OrchestratorMcpThreadWaitResult["status"]) =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled" ||
  status === "rolled_back";

/** The coordination request's id here: one per message there, so a retried send records once. */
const requestMessageId = (request: Pick<HomeRemoteRequest, "environmentId" | "messageId">) =>
  MessageId.make(`home-request:${request.environmentId}:${request.messageId}`);

/**
 * Calls a linked environment as Home's own thread, whose modes and title go with each call, as
 * Home's tool calls there do. Undefined once that thread is gone.
 */
export const homeCallScope = Effect.fn("HomeRemoteRequests.homeCallScope")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  environmentId: EnvironmentId,
  homeThreadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(homeThreadId).pipe(Effect.orElseSucceed(() => null));
  if (shell === null || shell.deletedAt !== null) return undefined;
  return {
    environmentId,
    requestNamespace: `home:${homeThreadId}`,
    thread: {
      threadId: homeThreadId,
      providerSessionId: `home:${homeThreadId}`,
      providerInstanceId: shell.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  } satisfies McpInvocationContext.McpThreadInvocationScope;
});

interface Row {
  readonly request_message_id: string;
  readonly requester_thread_id: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly run_id: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const following = new Set<string>();
  // One follower delivers at a time, so two whose requests one run answers cannot both deliver.
  const delivering = yield* Semaphore.make(1);

  const markAnswered = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.void
      : sql`UPDATE home_remote_requests SET answered = 1, pending_reply = NULL,
          wait_refused = 0, deferred_reply = NULL
          WHERE ${sql.in("request_message_id", ids)}`.pipe(Effect.asVoid);

  /**
   * Read the remote timeline outside the delivery lock. The latest owed request is only known
   * under the lock, so match the final send there, after grouping steers and continuations.
   */
  const replyText = Effect.fn("HomeRemoteRequests.replyText")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    request: HomeRemoteRequest,
    waited: OrchestratorMcpThreadWaitResult,
  ) {
    const runId = waited.runId ?? request.runId;
    // The run's items, newest first, read back from the newest page until its reply and last
    // tool work turn up or an older run's item shows where it started.
    const items: Array<ThreadItem> = [];
    let beforePosition: number | undefined;
    for (let page = 0; page < REPLY_MAX_PAGES; page++) {
      const read = yield* forwarding.readThread(scope, request.environmentId, {
        threadId: request.threadId,
        view: "activity",
        limit: 100,
        maxCharsPerItem: REPLY_MAX_CHARS,
        ...(beforePosition === undefined ? {} : { beforePosition }),
      });
      // A subagent's answer goes to the thread that delegated it, as it does here.
      if (read.thread.relationshipToParent === "subagent") return () => undefined;
      let started = false;
      for (const item of read.items.toReversed()) {
        if (item.runId === runId) items.push(item);
        else if (item.runId !== null && items.length > 0) {
          started = true;
          break;
        }
      }
      const found = items.some(isReply) && items.some(isToolWork);
      if (started || found || read.earlierPosition == null) break;
      beforePosition = read.earlierPosition;
    }
    const lastToolWork = items.find(isToolWork);
    const home = { environmentId: hereId, threadId: request.requesterThreadId };
    const reply = items.find(isReply);
    const text =
      reply?.text == null
        ? waited.status
        : reply.textTruncated
          ? `${reply.text}\n\n(Cut short. Read the thread for the rest.)`
          : reply.text;
    return (latest: MessageId) =>
      lastToolWork !== undefined && sentToHome(lastToolWork, home, latest) ? undefined : text;
  });

  /**
   * Delivers the reply of the run that answered the request. Home may have steered more requests
   * into that run or restarted it with one; it answers them all once, for the latest, as a run
   * here answers its requesters.
   */
  const answer = Effect.fn("HomeRemoteRequests.answer")(function* (
    request: HomeRemoteRequest,
    waited: OrchestratorMcpThreadWaitResult,
    reply: ((latest: MessageId) => string | undefined) | OrchestratorMcpFailure,
  ) {
    const runId = waited.runId ?? request.runId;
    const rows = yield* sql<{
      readonly request_message_id: string;
      readonly run_id: string;
      readonly pending_reply: string | null;
      readonly answered: number;
    }>`SELECT request_message_id, run_id, coalesce(pending_reply,deferred_reply) AS pending_reply,
        answered AND NOT wait_refused AS answered FROM home_remote_requests
      WHERE requester_thread_id = ${request.requesterThreadId}
        AND environment_id = ${request.environmentId} AND thread_id = ${request.threadId}
        AND (terminal_run_id = ${runId} OR run_id = ${runId})
      ORDER BY rowid`;
    const ancestors = [
      ...new Set(rows.filter((row) => row.run_id !== runId).map((row) => RunId.make(row.run_id))),
    ];
    const owed = rows.filter((row) => row.answered === 0).map((row) => row.request_message_id);
    const latest = owed.at(-1);
    if (latest === undefined) return;
    const held = rows.findLast((row) => row.pending_reply !== null)?.pending_reply;
    const closed = rows.some((row) => row.answered === 1);
    let text =
      (waited.status === "completed" ? held : undefined) ??
      (typeof reply === "function" ? reply(MessageId.make(latest)) : undefined);
    let recipient = latest;
    if (!closed && waited.status !== "failed") {
      const keys = [runId, ...ancestors].map((id) =>
        outcomeKey(request.requesterThreadId, request, id),
      );
      const winner = yield* sql.withTransaction(linkExistingResult(sql, keys));
      if (winner !== undefined) {
        const original = rows.find(
          (row) => resultCommandId(request, row.request_message_id) === winner,
        );
        // Signals and watch reports commit their own pending delivery with the key.
        // An indexed coordination result keeps its receipt even after Activity is cleared.
        if (
          !original ||
          (yield* sql`SELECT 1 FROM home_delivery_keys WHERE id=${"activity:" + winner}`).length
        )
          return yield* markAnswered(owed);
        recipient = original.request_message_id;
        const [saved] = yield* sql<{ text: string }>`SELECT text FROM home_result_reservations
          WHERE command_id=${winner} AND request_message_id=${recipient}`;
        // Older stores only saved the key. Prefer the accepted message over a changed timeline.
        text =
          saved?.text ??
          (yield* threads.getThreadRecords(request.requesterThreadId, ["messages"], {
            messageIds: [MessageId.make(winner)],
          })).messages[0]?.text ??
          text;
      }
      if (text === undefined && typeof reply !== "function") {
        if (!isFinal(reply)) return yield* reply;
        // Keep the mapping for other followers and retry on the existing five-minute scan.
        yield* sql`UPDATE home_remote_requests SET wait_refused = 1
          WHERE ${sql.in("request_message_id", owed)} AND answered = 0`;
        return;
      }
    }
    if ((!closed || waited.status === "failed") && text !== undefined) {
      yield* threads.deliverCoordinationResult(
        {
          threadId: request.requesterThreadId,
          requestMessageId: MessageId.make(recipient),
          sourceRunId: runId,
          ...(waited.status === "failed"
            ? {
                failed: true,
                ...(ancestors.length ? { ancestorRunIds: ancestors } : {}),
                ...(rows.length > 1
                  ? { requestMessageIds: rows.map((row) => MessageId.make(row.request_message_id)) }
                  : {}),
              }
            : {}),
          text,
        },
        { environmentId: request.environmentId, threadId: request.threadId },
      );
    }
    yield* markAnswered(owed);
  });

  /** One wait on the request's run there; true once it is answered or cannot be. */
  const followOnce = Effect.fn("HomeRemoteRequests.followOnce")(function* (
    request: HomeRemoteRequest,
  ) {
    const scope = yield* homeCallScope(threads, hereId, request.requesterThreadId);
    // Home's thread is gone, so nothing is left to answer.
    if (scope === undefined) {
      yield* markAnswered([requestMessageId(request)]);
      return true;
    }
    const waited = yield* forwarding
      .waitForThread(scope, request.environmentId, {
        threadId: request.threadId,
        runId: request.runId,
        timeoutMs: 45_000,
      })
      .pipe(
        Effect.catchIf(isFinal, (error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Home stopped following a request in a linked environment", {
              environmentId: request.environmentId,
              threadId: request.threadId,
              reason: error.message,
            });
            // A refusal closes this attempt, not the request. A failure can arrive later.
            yield* delivering.withPermits(1)(
              sql`UPDATE home_remote_requests SET answered=1, pending_reply=NULL,
                deferred_reply=pending_reply, wait_refused=1
                WHERE request_message_id=${requestMessageId(request)} AND answered=0`,
            );
            return undefined;
          }),
        ),
      );
    if (!waited) return true;
    if (waited.timedOut || !isTerminal(waited.status)) return false;
    // Save both names before the timeline call can block or be interrupted. A competing
    // reply may name either run while the original text is still held.
    const runId = waited.runId ?? request.runId;
    yield* delivering.withPermits(1)(
      sql`UPDATE home_remote_requests SET terminal_run_id = ${runId},
          answered = 0, wait_refused = 0, pending_reply = coalesce(pending_reply,deferred_reply),
          deferred_reply = NULL
        WHERE requester_thread_id = ${request.requesterThreadId}
          AND environment_id = ${request.environmentId} AND thread_id = ${request.threadId}
          AND run_id IN (${request.runId}, ${runId}) AND (answered = 0 OR wait_refused = 1)`,
    );
    const reply =
      waited.status === "failed"
        ? () => homeFailure(request)
        : yield* replyText(scope, request, waited).pipe(
            Effect.catch((error) => Effect.succeed(error)),
          );
    yield* delivering.withPermits(1)(answer(request, waited, reply));
    return true;
  });

  const follow = (request: HomeRemoteRequest) =>
    followOnce(request).pipe(
      // `false` means its run still goes on there: follow again straight away.
      Effect.repeat({ while: (done) => !done }),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- a linked machine can stay offline until it reconnects or the followers scope closes
      Effect.retry(followRetry),
      Effect.ignoreCause({ log: true }),
    );

  /** `follow`, at most once per request. */
  const followOne = (request: HomeRemoteRequest) =>
    Effect.suspend(() => {
      const id = requestMessageId(request);
      if (following.has(id)) return Effect.void;
      following.add(id);
      return follow(request).pipe(Effect.ensuring(Effect.sync(() => following.delete(id))));
    }).pipe(Effect.forkIn(followers), Effect.asVoid);

  // The message went out before this, so sending it again would only repeat it there.
  const notRecorded = () =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message:
        "The message was sent, but Home could not record it to hear the answer. Read the thread for its answer instead of sending it again.",
    });

  return HomeRemoteRequests.of({
    track: Effect.fn("HomeRemoteRequests.track")(function* (request) {
      const id = requestMessageId(request);
      yield* threads
        .registerCoordinationRequest({
          requesterThreadId: request.requesterThreadId,
          responder: { environmentId: request.environmentId, threadId: request.threadId },
          requestMessageId: id,
        })
        .pipe(Effect.mapError(notRecorded));
      yield* sql`INSERT INTO home_remote_requests
        (request_message_id, requester_thread_id, environment_id, thread_id, run_id)
        VALUES (${id}, ${request.requesterThreadId}, ${request.environmentId}, ${request.threadId}, ${request.runId})
        ON CONFLICT(request_message_id) DO NOTHING`.pipe(Effect.mapError(notRecorded));
      yield* followOne(request);
    }),

    answers: Effect.fn("HomeRemoteRequests.answers")(
      function* (environmentId, threadId, runId, failedHome) {
        const rows = yield* sql<{
          readonly requester_thread_id: string;
          readonly run_id: string;
          readonly terminal_run_id: string | null;
        }>`SELECT requester_thread_id, run_id, terminal_run_id FROM home_remote_requests
          WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
            AND (run_id = ${runId} OR terminal_run_id = ${runId} OR answered = 0 OR wait_refused = 1)`;
        const known = rows.some((row) => row.run_id === runId || row.terminal_run_id === runId);
        if (known && !failedHome) return true;
        // A restart there may have continued a run still owed an answer as this one before its
        // follower heard, as while the link was down. A wait there follows that chain.
        const owed = new Map(
          known ? [] : rows.map((row) => [row.run_id, row.requester_thread_id] as const),
        );
        const continued = yield* Effect.findFirst(owed, ([owedRunId, requesterThreadId]) =>
          Effect.gen(function* () {
            const scope = yield* homeCallScope(threads, hereId, ThreadId.make(requesterThreadId));
            if (scope === undefined) return false;
            const waited = yield* forwarding.waitForThread(scope, environmentId, {
              threadId,
              runId: RunId.make(owedRunId),
              timeoutMs: 1,
            });
            return waited.runId === runId;
          }).pipe(Effect.orElseSucceed(() => false)),
        );
        if (!known && Option.isNone(continued)) return false;
        if (!failedHome) return true;
        // Even a matching wait can finish with a refusal. Only a durable failure owns the notice.
        const key = outcomeKey(failedHome, { environmentId, threadId }, runId, true);
        const receipt = yield* sql`SELECT 1 FROM home_delivery_keys WHERE id=${key}`;
        return receipt.length > 0;
      },
      (effect) =>
        effect.pipe(
          Effect.timeout(CONTINUATION_CHECK_TIMEOUT),
          Effect.orElseSucceed(() => false),
        ),
    ),

    start: Effect.fn("HomeRemoteRequests.start")(function* () {
      const resume = Effect.fn("HomeRemoteRequests.resume")(function* (refusedOnly: boolean) {
        const rows = yield* sql<Row>`SELECT request_message_id, requester_thread_id, environment_id,
          thread_id, run_id
        FROM home_remote_requests WHERE ${refusedOnly ? sql`wait_refused = 1` : sql`answered = 0 OR wait_refused = 1`}`.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Home could not read the requests it is owed answers for", { cause }),
          ),
          Effect.orElseSucceed((): ReadonlyArray<Row> => []),
        );
        yield* Effect.forEach(
          rows,
          (row) =>
            followOne({
              requesterThreadId: ThreadId.make(row.requester_thread_id),
              environmentId: EnvironmentId.make(row.environment_id),
              threadId: ThreadId.make(row.thread_id),
              messageId: MessageId.make(
                row.request_message_id.slice(`home-request:${row.environment_id}:`.length),
              ),
              runId: RunId.make(row.run_id),
            }),
          { discard: true },
        );
      });
      yield* resume(false);
      yield* resume(true).pipe(
        Effect.delay(Duration.minutes(5)),
        Effect.forever,
        Effect.forkScoped,
      );
    }),
  });
});

export const layer = Layer.effect(HomeRemoteRequests, make);
