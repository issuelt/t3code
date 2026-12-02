import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Home's requests to threads on linked environments, followed here until their runs answer. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS home_remote_requests (
    request_message_id TEXT PRIMARY KEY,
    requester_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    answered INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_home_remote_requests_run
    ON home_remote_requests(environment_id, thread_id, run_id)
  `;
});
