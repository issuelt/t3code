import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS retired_captain_pairs (
    environment_id TEXT NOT NULL, home_thread_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    PRIMARY KEY(environment_id,home_thread_id,thread_id)
  )`;
});
