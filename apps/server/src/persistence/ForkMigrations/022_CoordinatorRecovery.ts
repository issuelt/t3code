import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(captains)`;
  if (!columns.some((column) => column.name === "replaces_thread_id"))
    yield* sql`ALTER TABLE captains ADD COLUMN replaces_thread_id TEXT`;
});
