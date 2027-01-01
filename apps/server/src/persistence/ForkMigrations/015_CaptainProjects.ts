import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(captains)`;
  if (!columns.some(({ name }) => name === "role")) {
    yield* sql`ALTER TABLE captains ADD COLUMN role TEXT NOT NULL DEFAULT 'specialist'`;
    yield* sql`ALTER TABLE captains ADD COLUMN project_id TEXT`;
    yield* sql`ALTER TABLE captains ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS captain_coordinator ON captains(project_id) WHERE role='coordinator'`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS captain_technical ON captains(role) WHERE role='technical'`;
  yield* sql`CREATE TABLE IF NOT EXISTS captain_answers (
    home_environment_id TEXT NOT NULL, home_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, request_id TEXT NOT NULL,
    history_hash TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY(home_environment_id, home_thread_id, environment_id, thread_id, request_id)
  )`;
});
