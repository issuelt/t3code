import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS captain_workers (
    home_id TEXT NOT NULL, worker_id TEXT NOT NULL, linked_at TEXT,
    mode TEXT NOT NULL CHECK (mode IN ('preferred','enabled','paused')),
    coordination_only INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (home_id, worker_id)
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS captain_routes (
    home_id TEXT NOT NULL, thread_id TEXT NOT NULL, request_id TEXT NOT NULL,
    role TEXT NOT NULL, project_id TEXT, worker_id TEXT NOT NULL,
    home_run_id TEXT, delivery_thread_id TEXT, delivery_name TEXT, delivery_run_id TEXT,
    PRIMARY KEY (home_id, thread_id, request_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS captain_receipts
    ON captain_routes(home_id, thread_id, home_run_id) WHERE delivery_run_id IS NOT NULL`;
});
