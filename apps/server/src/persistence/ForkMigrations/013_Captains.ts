import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// No ownership edges to threads. Removing a role cannot remove a conversation or its workers.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS captains (
    thread_id TEXT PRIMARY KEY, name TEXT NOT NULL, job TEXT NOT NULL, shape TEXT NOT NULL,
    color TEXT NOT NULL, face TEXT NOT NULL, active INTEGER NOT NULL, revision INTEGER NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS captain_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, home_environment_id TEXT NOT NULL,
    home_thread_id TEXT NOT NULL, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    sender TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    time TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    request_id TEXT NOT NULL, part TEXT NOT NULL,
    UNIQUE(home_environment_id,home_thread_id,environment_id,thread_id,request_id,part)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS captain_activity ON captain_messages(thread_id,id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS captain_pair ON captain_messages(home_environment_id,home_thread_id,environment_id,thread_id,id)`;
});
