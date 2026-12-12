import { CommandId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const encodeActivity = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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

export const claimOutcome = Effect.fn("Home.claimOutcome")(function* (
  sql: SqlClient.SqlClient,
  key: string,
  id: CommandId,
) {
  yield* sql`INSERT INTO home_delivery_keys (id,command_id) VALUES (${key},${id}) ON CONFLICT DO NOTHING`;
  const [row] = yield* sql<{
    command_id: string;
  }>`SELECT command_id FROM home_delivery_keys WHERE id=${key}`;
  return CommandId.make(row!.command_id);
});

export const expireActivity = (sql: SqlClient.SqlClient) =>
  sql`DELETE FROM home_activity WHERE recorded_at < datetime('now','-30 days')`;
