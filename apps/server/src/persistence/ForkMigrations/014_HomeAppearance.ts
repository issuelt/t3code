import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Even an inactive captains row changes a thread's provider instructions.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS home_appearance (
    environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, name TEXT NOT NULL, job TEXT NOT NULL,
    shape TEXT NOT NULL, color TEXT NOT NULL, face TEXT NOT NULL,
    PRIMARY KEY(environment_id,thread_id)
  )`;
});
