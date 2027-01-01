import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fields = yield* sql<{ name: string }>`PRAGMA table_info(captain_routes)`;
  if (!fields.some((field) => field.name === "imported_message_id"))
    yield* sql`ALTER TABLE captain_routes ADD COLUMN imported_message_id TEXT`;
  if (!fields.some((field) => field.name === "origin_home_id"))
    yield* sql`ALTER TABLE captain_routes ADD COLUMN origin_home_id TEXT`;
  yield* sql`CREATE INDEX IF NOT EXISTS captain_imported_receipts ON captain_routes(home_id,thread_id,imported_message_id) WHERE imported_message_id IS NOT NULL`;
});
