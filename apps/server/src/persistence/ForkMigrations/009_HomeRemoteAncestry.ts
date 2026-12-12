import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(home_remote_requests)`;
  if (!columns.some((column) => column.name === "terminal_run_id"))
    yield* sql`ALTER TABLE home_remote_requests ADD COLUMN terminal_run_id TEXT`;
  if (!columns.some((column) => column.name === "pending_reply"))
    yield* sql`ALTER TABLE home_remote_requests ADD COLUMN pending_reply TEXT`;
});
