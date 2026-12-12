import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS home_result_reservations (
    command_id TEXT PRIMARY KEY, request_message_id TEXT NOT NULL,
    source_run_id TEXT, text TEXT NOT NULL
  )`;
});
