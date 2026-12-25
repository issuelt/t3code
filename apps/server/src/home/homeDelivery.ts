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

/**
 * How a run ended. The thread watch and the follower of a request share a failure's key, since
 * both can learn of it. Only the watch uses the other one.
 */
export function runEndKey(
  home: ThreadId,
  source: { readonly environmentId: string; readonly threadId: string },
  runId: string,
  failed = false,
) {
  return encodeActivity([
    home,
    source.environmentId,
    source.threadId,
    failed ? "failure" : "end",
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
