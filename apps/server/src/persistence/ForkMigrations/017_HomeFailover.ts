import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS home_failover (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    config TEXT NOT NULL, pairing TEXT, linked_at TEXT, revision INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL, deadline INTEGER NOT NULL DEFAULT 0,
    pending TEXT, pending_key TEXT, replica TEXT, reason TEXT
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS home_failover_receipts (
    home_thread_id TEXT NOT NULL, request_key TEXT NOT NULL,
    PRIMARY KEY(home_thread_id,request_key)
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS home_failover_released (
    pairing TEXT PRIMARY KEY, disposition TEXT NOT NULL
  )`;
});
