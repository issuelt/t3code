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
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isSilentAnswer } from "@t3tools/shared/silentAnswer";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { cutShort, homeFailure } from "../orchestration-v2/CoordinationDelivery.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ServerSettings from "../serverSettings.ts";
import { runEndKey } from "./homeDelivery.ts";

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

interface RemoteReply {
  /** Undefined for a subagent, whose answer goes to the thread that delegated it. */
  readonly text: string | undefined;
  /** The thread there waits on a request, or its reply was not read whole and may ask something. */
  readonly asks: boolean;
}

type ThreadItem = OrchestratorMcpThreadReadResult["items"][number];

/** Blank or silent text says nothing, so the words before it are the reply. */
const isReply = (item: ThreadItem) =>
  item.type === "assistant_message" &&
  (item.text ?? "").trim() !== "" &&
  !isSilentAnswer(item.text ?? "");

export interface HomeRemoteRequest {
  readonly requesterThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The request message's id there. */
  readonly messageId: MessageId;
  /** The run the request started, queued or steered into there. */
  readonly runId: RunId;
  /** Home asked for structured output, so its answer wakes Home. */
  readonly awaited?: boolean;
}

type Follow = Omit<HomeRemoteRequest, "messageId" | "awaited"> & {
  readonly requestMessageId: MessageId;
};

export class HomeRemoteRequests extends Context.Service<
  HomeRemoteRequests,
  {
    /** Records a request Home just sent there and follows its run until it answers. */
    readonly track: (request: HomeRemoteRequest) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** Resume a persisted request with its original coordination identity and wait policy. */
    readonly resume: (row: Row) => Effect.Effect<void>;
    /**
     * Whether that run there answers one of Home's requests, so its completion is not news. A
     * restart's continuation of such a run answers in its place.
     */
    readonly answers: (
      home: ThreadId,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      runId: RunId,
      failed?: boolean,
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

const localFailure = (error: { readonly _tag: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "ThreadManagementRunNotFoundError" ? "run_not_found" : "orchestration_error",
    message: "Could not follow the local worker run.",
  });

const isTerminal = (status: OrchestratorMcpThreadWaitResult["status"]) =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled" ||
  status === "rolled_back";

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
  const settings = yield* ServerSettings.ServerSettingsService;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const following = new Set<string>();
  // One follower delivers at a time, so two whose requests one run answers cannot both deliver.
  const delivering = yield* Semaphore.make(1);

  const markAnswered = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.void
      : sql`UPDATE home_remote_requests SET answered = 1, wait_refused = 0
          WHERE ${sql.in("request_message_id", ids)}`.pipe(Effect.asVoid);

  /**
   * Tells Home once that access was refused, beside the answer, which can still arrive. A Home a
   * fresh start replaced is refused here and must not wake for it.
   */
  const reportRefusal = Effect.fn("HomeRemoteRequests.reportRefusal")(function* (
    request: Follow,
    requestId: string,
    refused: "wait" | "answer",
  ) {
    const { home } = yield* settings.getSettings;
    if (home.threadId !== request.requesterThreadId) return;
    const link = formatThreadLink(request, "The linked thread");
    yield* threads.deliverCoordinationResult(
      {
        threadId: request.requesterThreadId,
        requestMessageId: MessageId.make(requestId),
        replyMessageId: MessageId.make(`refused-${refused}`),
        text:
          refused === "answer"
            ? `${link} finished, but its machine refuses to let Home read the answer.`
            : `${link} can't be followed: its machine refuses Home access, or the thread is gone.`,
      },
      { environmentId: request.environmentId, threadId: request.threadId },
    );
  });

  // A promoted backup may already be running the request. Follow the original run locally,
  // including restart continuations, without a loopback link or a second send.
  const waitForRun = Effect.fn("HomeRemoteRequests.waitForRun")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    input: { threadId: ThreadId; runId: RunId; timeoutMs: number },
  ): Effect.fn.Return<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure> {
    if (environmentId !== hereId)
      return yield* forwarding.waitForThread(scope, environmentId, input);
    const shell = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(localFailure));
    if (!shell || shell.deletedAt)
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "Worker thread is gone.",
      });
    const { run, timedOut } = yield* threads
      .waitForThread({ ...input, projectId: shell.projectId })
      .pipe(Effect.mapError(localFailure));
    return {
      threadId: input.threadId,
      runId: run?.id ?? null,
      status: run ? runOutcome(run) : "idle",
      timedOut,
    };
  });

  /**
   * Read the remote timeline outside the delivery lock.
   */
  const replyText = Effect.fn("HomeRemoteRequests.replyText")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    request: Follow,
    waited: OrchestratorMcpThreadWaitResult,
  ) {
    const runId = waited.runId ?? request.runId;
    if (request.environmentId === hereId) {
      const { thread, messages } = yield* threads
        .getThreadRecords(request.threadId, ["messages"], {
          messageRunIds: [runId],
          messageRoles: ["assistant"],
        })
        .pipe(Effect.mapError(localFailure));
      if (thread.lineage.relationshipToParent === "subagent")
        return { text: undefined, asks: false };
      const text =
        messages.findLast((m) => !m.streaming && m.text.trim() && !isSilentAnswer(m.text))?.text ??
        waited.status;
      return text.length > REPLY_MAX_CHARS
        ? {
            text: text.slice(0, REPLY_MAX_CHARS) + "\n\n(Cut short. Read the thread for the rest.)",
            asks: true,
          }
        : { text, asks: false };
    }
    // The run's items, newest first, read back from the newest page until its reply turns up or an
    // older run's item shows where it started.
    const items: Array<ThreadItem> = [];
    let waiting = false;
    let whole = false;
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
      if (read.thread.relationshipToParent === "subagent") return { text: undefined, asks: false };
      // A turn there can end with a question or approval still open.
      waiting ||= read.thread.pendingRequestCount > 0;
      let started = false;
      for (const item of read.items.toReversed()) {
        if (item.runId === runId) items.push(item);
        else if (item.runId !== null && items.length > 0) {
          started = true;
          break;
        }
      }
      whole = started || items.some(isReply) || read.earlierPosition == null;
      if (whole || read.earlierPosition == null) break;
      beforePosition = read.earlierPosition;
    }
    const reply = items.find(isReply);
    const text =
      reply?.text == null
        ? waited.status
        : reply.textTruncated
          ? `${reply.text}\n\n(Cut short. Read the thread for the rest.)`
          : reply.text;
    return {
      text,
      asks: waiting || !whole || reply?.textTruncated === true,
    };
  });

  /**
   * Delivers the reply of the run that answered the request. Home may have steered more requests
   * into that run or restarted it with one; it answers them all once, for the latest, as a run
   * here answers its requesters.
   */
  const answer = Effect.fn("HomeRemoteRequests.answer")(function* (
    request: Follow,
    waited: OrchestratorMcpThreadWaitResult,
    reply: RemoteReply | OrchestratorMcpFailure,
  ) {
    const runId = waited.runId ?? request.runId;
    const rows = yield* sql<{
      readonly request_message_id: string;
      readonly run_id: string;
      readonly owed: number;
    }>`SELECT request_message_id, run_id, answered = 0 OR wait_refused = 1 AS owed
      FROM home_remote_requests
      WHERE requester_thread_id = ${request.requesterThreadId}
        AND environment_id = ${request.environmentId} AND thread_id = ${request.threadId}
        AND (terminal_run_id = ${runId} OR run_id = ${runId})
      ORDER BY rowid`;
    const owed = rows.filter((row) => row.owed === 1).map((row) => row.request_message_id);
    const latest = owed.at(-1);
    if (latest === undefined) return;
    let end = reply;
    if (!("asks" in end)) {
      if (!isFinal(end)) return yield* end;
      if (waited.status === "completed") {
        // The answer was never read. Retry on the existing five-minute scan.
        yield* reportRefusal(request, latest, "answer");
        yield* sql`UPDATE home_remote_requests SET wait_refused = 1
          WHERE ${sql.in("request_message_id", owed)} AND answered = 0`;
        return;
      }
      end = { text: waited.status, asks: false };
    }
    if (end.text !== undefined) {
      const ancestors = [
        ...new Set(rows.filter((row) => row.run_id !== runId).map((row) => RunId.make(row.run_id))),
      ];
      yield* threads.deliverCoordinationResult(
        {
          threadId: request.requesterThreadId,
          requestMessageId: MessageId.make(latest),
          sourceRunId: runId,
          ...(rows.length > 1
            ? { requestMessageIds: rows.map((row) => MessageId.make(row.request_message_id)) }
            : {}),
          ...(waited.status === "failed"
            ? { failed: true, ...(ancestors.length ? { ancestorRunIds: ancestors } : {}) }
            : {}),
          ...(waited.status === "completed" ? { routine: true } : {}),
          ...(end.asks ? { asks: true } : {}),
          text:
            waited.status === "completed" || waited.status === "failed"
              ? end.text
              : cutShort(waited.status, end.text),
        },
        { environmentId: request.environmentId, threadId: request.threadId },
      );
    }
    yield* markAnswered(owed);
  });

  /** One wait on the request's run there; true once it is answered or cannot be. */
  const followOnce = Effect.fn("HomeRemoteRequests.followOnce")(function* (request: Follow) {
    const scope = yield* homeCallScope(threads, hereId, request.requesterThreadId);
    // Home's thread is gone, so nothing is left to answer.
    if (scope === undefined) {
      yield* markAnswered([request.requestMessageId]);
      return true;
    }
    const waited = yield* waitForRun(scope, request.environmentId, {
      threadId: request.threadId,
      runId: request.runId,
      timeoutMs: 45_000,
    }).pipe(
      Effect.catchIf(isFinal, (error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Home stopped following a request in a linked environment", {
            environmentId: request.environmentId,
            threadId: request.threadId,
            reason: error.message,
          });
          yield* reportRefusal(request, request.requestMessageId, "wait");
          // A refusal closes this attempt, not the request. A failure can arrive later.
          yield* delivering.withPermits(1)(
            sql`UPDATE home_remote_requests SET answered=1, wait_refused=1
                WHERE request_message_id=${request.requestMessageId} AND answered=0`,
          );
          return undefined;
        }),
      ),
    );
    if (!waited) return true;
    if (waited.timedOut || !isTerminal(waited.status)) return false;
    // Save both names before the timeline call can block or be interrupted.
    const runId = waited.runId ?? request.runId;
    yield* delivering.withPermits(1)(
      sql`UPDATE home_remote_requests SET terminal_run_id = ${runId},
          answered = 0, wait_refused = 0
        WHERE requester_thread_id = ${request.requesterThreadId}
          AND environment_id = ${request.environmentId} AND thread_id = ${request.threadId}
          AND run_id IN (${request.runId}, ${runId}) AND (answered = 0 OR wait_refused = 1)`,
    );
    const reply =
      waited.status === "failed"
        ? { text: homeFailure(request), asks: false }
        : yield* replyText(scope, request, waited).pipe(
            Effect.catch((error) => Effect.succeed(error)),
          );
    yield* delivering.withPermits(1)(answer(request, waited, reply));
    return true;
  });

  // Earlier versions held a reply that came after another run of its thread failed.
  const releaseHeldReplies = Effect.gen(function* () {
    const rows = yield* sql<Row & { readonly text: string }>`SELECT request_message_id,
        requester_thread_id, environment_id, thread_id, run_id,
        coalesce(pending_reply, deferred_reply) AS text
      FROM home_remote_requests WHERE pending_reply IS NOT NULL OR deferred_reply IS NOT NULL`;
    const release = Effect.fn("HomeRemoteRequests.releaseHeldReply")(function* (
      row: (typeof rows)[number],
    ) {
      yield* threads.deliverCoordinationResult(
        {
          threadId: ThreadId.make(row.requester_thread_id),
          requestMessageId: MessageId.make(row.request_message_id),
          replyMessageId: MessageId.make("held"),
          text: row.text,
        },
        {
          environmentId: EnvironmentId.make(row.environment_id),
          threadId: ThreadId.make(row.thread_id),
        },
      );
      yield* sql`UPDATE home_remote_requests SET pending_reply = NULL, deferred_reply = NULL
        WHERE request_message_id = ${row.request_message_id}`;
    });
    // One that cannot be delivered, as to an archived Home, must not stop the others.
    yield* Effect.forEach(
      rows,
      (row) =>
        release(row).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Home could not be sent a held reply", {
              requestMessageId: row.request_message_id,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const follow = (request: Follow) =>
    followOnce(request).pipe(
      // `false` means its run still goes on there: follow again straight away.
      Effect.repeat({ while: (done) => !done }),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- a linked machine can stay offline until it reconnects or the followers scope closes
      Effect.retry(followRetry),
      Effect.ignoreCause({ log: true }),
    );

  /** `follow`, at most once per request. */
  const followOne = (request: Follow) =>
    Effect.suspend(() => {
      const id = request.requestMessageId;
      if (following.has(id)) return Effect.void;
      following.add(id);
      return follow(request).pipe(Effect.ensuring(Effect.sync(() => following.delete(id))));
    }).pipe(Effect.forkIn(followers), Effect.asVoid);

  const resume = (row: Row) =>
    followOne({
      requesterThreadId: ThreadId.make(row.requester_thread_id),
      environmentId: EnvironmentId.make(row.environment_id),
      threadId: ThreadId.make(row.thread_id),
      requestMessageId: MessageId.make(row.request_message_id),
      runId: RunId.make(row.run_id),
    });

  // The message went out before this, so sending it again would only repeat it there.
  const notRecorded = () =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message:
        "The message was sent, but Home could not record it to hear the answer. Read the thread for its answer instead of sending it again.",
    });

  return HomeRemoteRequests.of({
    resume,
    track: Effect.fn("HomeRemoteRequests.track")(function* (request) {
      const id = MessageId.make(`home-request:${request.environmentId}:${request.messageId}`);
      yield* threads
        .registerCoordinationRequest({
          requesterThreadId: request.requesterThreadId,
          responder: { environmentId: request.environmentId, threadId: request.threadId },
          requestMessageId: id,
          ...(request.awaited ? { awaited: true } : {}),
        })
        .pipe(Effect.mapError(notRecorded));
      yield* sql`INSERT INTO home_remote_requests
        (request_message_id, requester_thread_id, environment_id, thread_id, run_id)
        VALUES (${id}, ${request.requesterThreadId}, ${request.environmentId}, ${request.threadId}, ${request.runId})
        ON CONFLICT(request_message_id) DO NOTHING`.pipe(Effect.mapError(notRecorded));
      yield* followOne({ ...request, requestMessageId: id });
    }),

    answers: Effect.fn("HomeRemoteRequests.answers")(
      function* (home, environmentId, threadId, runId, failed = false) {
        const rows = yield* sql<{
          readonly run_id: string;
          readonly terminal_run_id: string | null;
        }>`SELECT run_id, terminal_run_id FROM home_remote_requests
          WHERE requester_thread_id = ${home} AND environment_id = ${environmentId} AND thread_id = ${threadId}
            AND (run_id = ${runId} OR terminal_run_id = ${runId} OR answered = 0 OR wait_refused = 1)`;
        const known = rows.some((row) => row.run_id === runId || row.terminal_run_id === runId);
        if (known && !failed) return true;
        // A restart there may have continued a run still owed an answer as this one before its
        // follower heard, as while the link was down. A wait there follows that chain.
        const owed = new Set(known ? [] : rows.map((row) => row.run_id));
        const continued = yield* Effect.findFirst(owed, (owedRunId) =>
          Effect.gen(function* () {
            const scope = yield* homeCallScope(threads, hereId, home);
            if (scope === undefined) return false;
            const waited = yield* waitForRun(scope, environmentId, {
              threadId,
              runId: RunId.make(owedRunId),
              timeoutMs: 1,
            });
            return waited.runId === runId;
          }).pipe(Effect.orElseSucceed(() => false)),
        );
        if (!known && Option.isNone(continued)) return false;
        if (!failed) return true;
        // Even a matching wait can finish with a refusal. Only a durable failure owns the notice.
        const key = runEndKey(home, { environmentId, threadId }, runId, true);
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
      yield* releaseHeldReplies.pipe(Effect.ignoreCause({ log: true }));
      const scan = Effect.fn("HomeRemoteRequests.scan")(function* (refusedOnly: boolean) {
        const rows = yield* sql<Row>`SELECT request_message_id, requester_thread_id, environment_id,
          thread_id, run_id
        FROM home_remote_requests WHERE ${refusedOnly ? sql`wait_refused = 1` : sql`answered = 0 OR wait_refused = 1`}`.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Home could not read the requests it is owed answers for", { cause }),
          ),
          Effect.orElseSucceed((): ReadonlyArray<Row> => []),
        );
        yield* Effect.forEach(rows, resume, { discard: true });
      });
      yield* scan(false);
      yield* scan(true).pipe(Effect.delay(Duration.minutes(5)), Effect.forever, Effect.forkScoped);
    }),
  });
});

export const layer = Layer.effect(HomeRemoteRequests, make);
