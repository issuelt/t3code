import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS home_delivery_keys (
    id TEXT PRIMARY KEY, command_id TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS home_pending (
    command_id TEXT PRIMARY KEY, home_thread_id TEXT NOT NULL, text TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS home_watch_cursors (
    environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(environment_id,thread_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS home_activity_time ON home_activity(recorded_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS home_activity_home ON home_activity(home_thread_id)`;
});
