import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fields = yield* sql<{ name: string }>`PRAGMA table_info(home_failover)`;
  if (!fields.some((field) => field.name === "preparing"))
    yield* sql`ALTER TABLE home_failover ADD COLUMN preparing TEXT`;
  if (!fields.some((field) => field.name === "dispatching"))
    yield* sql`ALTER TABLE home_failover ADD COLUMN dispatching TEXT`;
  const receipts = yield* sql<{ name: string }>`PRAGMA table_info(home_failover_receipts)`;
  if (!receipts.some((field) => field.name === "local_attempts"))
    yield* sql`ALTER TABLE home_failover_receipts ADD COLUMN local_attempts INTEGER NOT NULL DEFAULT 0`;
  if (!receipts.some((field) => field.name === "local_target"))
    yield* sql`ALTER TABLE home_failover_receipts ADD COLUMN local_target TEXT`;
});
