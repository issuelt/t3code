import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const encodeActivity = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const resultCommandId = (
  source: { readonly environmentId: string; readonly threadId: string },
  requestMessageId: string,
) =>
  CommandId.make(
    `coordination-result:${[source.environmentId, source.threadId, requestMessageId].map(encodeURIComponent).join(":")}`,
  );

export function outcomeKey(
  home: ThreadId,
  source: { readonly environmentId: string; readonly threadId: string },
  runId: string,
  failed = false,
) {
  return encodeActivity([
    home,
    source.environmentId,
    source.threadId,
    failed ? "failure" : "outcome",
    runId,
  ]);
}

export const claimDelivery = Effect.fn("Home.claimDelivery")(function* (
  sql: SqlClient.SqlClient,
  key: string,
  command: CommandId,
) {
  const inserted =
    yield* sql`INSERT INTO home_delivery_keys(id,command_id) VALUES (${key},${command})
    ON CONFLICT DO NOTHING RETURNING id`;
  if (inserted.length) return { command, claimed: true };
  const [row] = yield* sql<{
    command_id: string;
  }>`SELECT command_id FROM home_delivery_keys WHERE id=${key}`;
  return { command: CommandId.make(row!.command_id), claimed: false };
});

export const expireActivity = (sql: SqlClient.SqlClient) =>
  sql`DELETE FROM home_activity WHERE recorded_at < datetime('now','-30 days')`;

type ReplyTarget = { readonly requestMessageId: string } | { readonly runId: string };

// Steers can have different request IDs and original runs but share one confirmed answer.
function terminalRuns(
  sql: SqlClient.SqlClient,
  home: ThreadId,
  source: { readonly environmentId: string; readonly threadId: string },
  target: ReplyTarget,
) {
  const match =
    "requestMessageId" in target
      ? sql`request_message_id=${target.requestMessageId}`
      : sql`run_id=${target.runId}`;
  return sql`SELECT terminal_run_id FROM home_remote_requests
    WHERE requester_thread_id=${home} AND environment_id=${source.environmentId}
      AND thread_id=${source.threadId} AND terminal_run_id IS NOT NULL AND ${match}`;
}

const bindKeys = (sql: SqlClient.SqlClient, encoded: string, command: CommandId) =>
  sql`INSERT OR IGNORE INTO home_delivery_keys(id,command_id)
    SELECT value,${command} FROM json_each(${encoded})`;

// A signal may have won before the wait identified the continuation. Extend that
// receipt to every known alias, without creating a winner if no reply arrived.
export const linkExistingResult = Effect.fn("Home.linkExistingResult")(function* (
  sql: SqlClient.SqlClient,
  keys: ReadonlyArray<string>,
) {
  const encoded = encodeActivity(keys);
  const [existing] = yield* sql<{ command_id: string }>`SELECT command_id FROM home_delivery_keys
    WHERE id IN (SELECT value FROM json_each(${encoded})) ORDER BY rowid LIMIT 1`;
  if (!existing) return undefined;
  const winner = CommandId.make(existing.command_id);
  if (keys.length > 1) yield* bindKeys(sql, encoded, winner);
  return winner;
});

export const claimResult = Effect.fn("Home.claimResult")(function* (
  sql: SqlClient.SqlClient,
  home: ThreadId,
  source: { readonly environmentId: string; readonly threadId: string },
  runId: string,
  command: CommandId,
) {
  const aliases = yield* sql<{ run_id: string; terminal_run_id: string }>`
    SELECT DISTINCT run_id, terminal_run_id FROM home_remote_requests
    WHERE requester_thread_id=${home} AND environment_id=${source.environmentId}
      AND thread_id=${source.threadId} AND terminal_run_id<>run_id
      AND (terminal_run_id=${runId} OR terminal_run_id IN (${terminalRuns(sql, home, source, { runId })}))`;
  if (!aliases.length) return yield* claimDelivery(sql, outcomeKey(home, source, runId), command);
  const keys = [...new Set(aliases.flatMap((row) => [row.run_id, row.terminal_run_id]))].map((id) =>
    outcomeKey(home, source, id),
  );
  const winner = yield* linkExistingResult(sql, keys);
  if (winner !== undefined) return { command: winner, claimed: false };
  yield* bindKeys(sql, encodeActivity(keys), command);
  return { command, claimed: true };
});

// Either the watcher or the follower can learn of failure first. Only the winner
// snapshots unresolved requests in its transaction, so retries never hold newer work.
export const claimFailure = Effect.fn("Home.claimFailure")(function* (
  sql: SqlClient.SqlClient,
  home: ThreadId,
  source: { readonly environmentId: string; readonly threadId: string },
  runId: string,
  command: CommandId,
) {
  const failure = yield* claimDelivery(sql, outcomeKey(home, source, runId, true), command);
  if (!failure.claimed) return failure;
  yield* sql`INSERT OR IGNORE INTO home_delivery_keys(id,command_id)
  SELECT json_array('await-remote',requester_thread_id,request_message_id),${command}
  FROM home_remote_requests WHERE requester_thread_id=${home}
    AND environment_id=${source.environmentId} AND thread_id=${source.threadId}
    AND (answered=0 OR wait_refused=1) AND terminal_run_id IS NULL`;
  yield* sql`INSERT OR IGNORE INTO home_delivery_keys(id,command_id) VALUES (${outcomeKey(home, source, runId)},${command})`;
  return failure;
});

// The request's own follower discards a failed continuation or releases an independent success.
export const holdRemoteReply = Effect.fn("Home.holdRemoteReply")(function* (
  sql: SqlClient.SqlClient,
  home: ThreadId,
  source: { readonly environmentId: string; readonly threadId: string },
  target: ReplyTarget,
  text: string,
) {
  const match =
    "requestMessageId" in target
      ? sql`r.run_id IN (SELECT run_id FROM home_remote_requests
          WHERE request_message_id=${target.requestMessageId} AND requester_thread_id=${home}
            AND environment_id=${source.environmentId} AND thread_id=${source.threadId})`
      : sql`(r.run_id=${target.runId} OR r.terminal_run_id=${target.runId})`;
  const rows = yield* sql`WITH held AS MATERIALIZED (
    SELECT r.request_message_id, coalesce(r.pending_reply,r.deferred_reply) AS body
    FROM home_remote_requests r
    WHERE r.requester_thread_id=${home} AND r.environment_id=${source.environmentId}
      AND r.thread_id=${source.threadId}
      AND (${match} OR r.terminal_run_id IN (${terminalRuns(sql, home, source, target)}))
      AND (r.answered=0 OR r.wait_refused=1)
      AND (r.pending_reply IS NOT NULL OR r.deferred_reply IS NOT NULL OR EXISTS (
        SELECT 1 FROM home_delivery_keys
        WHERE id=CASE WHEN r.terminal_run_id IS NULL
          THEN json_array('await-remote',r.requester_thread_id,r.request_message_id)
          ELSE json_array(r.requester_thread_id,r.environment_id,r.thread_id,'failure',r.terminal_run_id)
        END
      ))
  ), first_reply AS (
    SELECT coalesce((SELECT body FROM held WHERE body IS NOT NULL LIMIT 1),${text}) AS body
  )
  UPDATE home_remote_requests SET
    pending_reply=CASE WHEN wait_refused=0 THEN coalesce(pending_reply,(SELECT body FROM first_reply)) END,
    deferred_reply=CASE WHEN wait_refused=1 THEN coalesce(deferred_reply,(SELECT body FROM first_reply)) END
  WHERE request_message_id IN (SELECT request_message_id FROM held) RETURNING request_message_id`;
  return rows.length > 0;
});
