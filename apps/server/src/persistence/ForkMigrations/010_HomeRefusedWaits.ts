import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A refused wait closes the active attempt, but its reply still needs a terminal run.
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(home_remote_requests)`;
  if (!columns.some((column) => column.name === "wait_refused"))
    yield* sql`ALTER TABLE home_remote_requests ADD COLUMN wait_refused INTEGER NOT NULL DEFAULT 0`;
  if (!columns.some((column) => column.name === "deferred_reply"))
    yield* sql`ALTER TABLE home_remote_requests ADD COLUMN deferred_reply TEXT`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_home_refused_waits ON home_remote_requests(wait_refused) WHERE wait_refused=1`;
});
