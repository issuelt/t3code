import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Clients can still have the last page open after another client clears every row.
  yield* sql`CREATE TABLE home_activity_next (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    home_thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    command_id TEXT
  )`;
  // Older rows shared an outcome key with other attempts. Only restore a matching
  // sender command or a watch batch that actually included this event.
  yield* sql`INSERT INTO home_activity_next
    (sequence,id,home_thread_id,kind,payload_json,recorded_at,command_id)
    SELECT a.rowid,a.id,a.home_thread_id,a.kind,
      CASE WHEN a.kind IN ('approval','question') AND json_valid(a.id)
        THEN json_set(a.payload_json,'$.attentionKeys',json_array(json_extract(a.id,'$[#-1]')))
        ELSE a.payload_json END,
      a.recorded_at,
      CASE WHEN a.id='send:'||k.command_id OR
        (k.command_id LIKE 'command:mcp:%' AND a.id='send:message:'||substr(k.command_id,9)) OR
        (a.id NOT LIKE 'send:%' AND k.command_id LIKE 'home-report:%')
        THEN k.command_id END
    FROM home_activity a LEFT JOIN home_delivery_keys k
    ON k.id=json_extract(a.payload_json,'$.deliveryKey')`;
  yield* sql`DROP TABLE home_activity`;
  yield* sql`ALTER TABLE home_activity_next RENAME TO home_activity`;
  yield* sql`CREATE INDEX home_activity_time ON home_activity(recorded_at)`;
  yield* sql`CREATE INDEX home_activity_home ON home_activity(home_thread_id,sequence)`;
});
