import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Whether Home waits for a request's answer, so a routine reply to it still wakes Home. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(coordination_requests)`;
  if (columns.some((column) => column.name === "awaited")) return;
  yield* sql`ALTER TABLE coordination_requests ADD COLUMN awaited INTEGER NOT NULL DEFAULT 0`;
  // Home may already have waited on a request sent before this column existed.
  yield* sql`UPDATE coordination_requests SET awaited=1`;
});
