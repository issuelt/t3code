import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS project_coordinators (
    home_id TEXT NOT NULL, project_key TEXT NOT NULL, route_json TEXT NOT NULL,
    PRIMARY KEY (home_id, project_key)
  )`;
});
