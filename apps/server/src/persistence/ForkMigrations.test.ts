import createCaptains from "./ForkMigrations/013_Captains.ts";
import addProjects from "./ForkMigrations/015_CaptainProjects.ts";
import createFailover from "./ForkMigrations/017_HomeFailover.ts";
import trackDispatch from "./ForkMigrations/019_HomeDispatch.ts";
import createActivity from "./ForkMigrations/006_HomeActivity.ts";
import addAwaited from "./ForkMigrations/012_CoordinationAwaited.ts";
import createRequests from "./ForkMigrations/003_CoordinationRequests.ts";
import createDelivery from "./ForkMigrations/007_HomeDelivery.ts";
import upgradeActivity from "./ForkMigrations/008_HomeActivityIdentity.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { reconcileForkMigrationHistory, runForkMigrations } from "./ForkMigrations.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const migrateAll = Effect.gen(function* () {
  yield* reconcileForkMigrationHistory();
  yield* runMigrations();
  yield* runForkMigrations();
});

// Rewrites an upstream history through 62 into the shape an older fork build left.
const shiftUp = (from: number, to: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let id = to; id >= from; id--) {
      yield* sql`UPDATE effect_sql_migrations SET migration_id = ${id + 1} WHERE migration_id = ${id}`;
    }
  });

const expectUpstreamHistoryAndTaskGraphs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  assert.deepStrictEqual(yield* history, migrationManifest);
  const fork = yield* sql<{ readonly name: string }>`SELECT name FROM fork_sql_migrations`;
  assert.deepStrictEqual(
    fork.map((row) => row.name),
    [
      "TaskGraphs",
      "PeerLinkOrigin",
      "CoordinationRequests",
      "AuthSessionDpopRenewal",
      "HomeRemoteRequests",
      "HomeActivity",
      "HomeDelivery",
      "HomeActivityIdentity",
      "HomeRemoteAncestry",
      "HomeRefusedWaits",
      "HomeResultReservations",
      "CoordinationAwaited",
      "Captains",
      "HomeAppearance",
      "CaptainProjects",
      "CaptainRouting",
      "HomeFailover",
      "ImportedCaptainReceipts",
      "HomeDispatch",
      "RetiredCaptainPairs",
      "ProjectCoordinators",
      "CoordinatorRecovery",
    ],
  );
  const tables = yield* sql`SELECT name FROM sqlite_master WHERE name = 'task_graphs'`;
  assert.strictEqual(tables.length, 1);
});

const memory = NodeSqliteClient.layer({ filename: ":memory:" });

describe("fork migrations", () => {
  it.effect("keeps .245 pins and history without opting any project into routing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createCaptains;
      yield* addProjects;
      yield* sql`INSERT INTO captains(thread_id,name,job,shape,color,face,active,revision,role,project_id,pinned)
        VALUES ('legacy','Project coordinator','job','disk','red','pixel',1,4,'coordinator','scratch',1)`;
      yield* sql`INSERT INTO captain_messages(home_environment_id,home_thread_id,environment_id,thread_id,sender,kind,text,request_id,part)
        VALUES ('here','home:1','here','legacy','home','private','context','one','request')`;
      yield* migrateAll;
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id,revision,pinned,replaces_thread_id FROM captains`,
        [{ thread_id: "legacy", revision: 4, pinned: 1, replaces_thread_id: null }],
      );
      assert.deepStrictEqual(yield* sql`SELECT text FROM captain_messages`, [{ text: "context" }]);
      assert.deepStrictEqual(yield* sql`SELECT * FROM project_coordinators`, []);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("keeps an older witness reservation and its key fenced across upgrades", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createFailover;
      yield* sql`INSERT INTO home_failover(singleton,config,state,pending,pending_key)
        VALUES(1,'{}','standby','operation','launch')`;
      yield* sql`INSERT INTO home_failover_receipts VALUES('home:original','launch')`;
      yield* trackDispatch;
      yield* trackDispatch;
      assert.deepStrictEqual(
        yield* sql`SELECT pending,pending_key,preparing,dispatching FROM home_failover`,
        [{ pending: "operation", pending_key: "launch", preparing: null, dispatching: null }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT request_key,local_attempts FROM home_failover_receipts`,
        [{ request_key: "launch", local_attempts: 0 }],
      );
    }).pipe(Effect.provide(memory)),
  );

  it.effect("upgrades a fresh fork install's shifted history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 62 });
      yield* shiftUp(33, 62);
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (33, 'ProjectionThreadShellActivitySummary')`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (64, 'TaskGraphs')`;

      yield* migrateAll;
      yield* expectUpstreamHistoryAndTaskGraphs;
    }).pipe(Effect.provide(memory)),
  );

  it.effect("upgrades a reconciled V2 preview history with a duplicate id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 62 });
      yield* shiftUp(55, 62);
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'ProjectionThreadsAutoSettleDisabledAt')`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (64, 'TaskGraphs')`;

      yield* migrateAll;
      yield* expectUpstreamHistoryAndTaskGraphs;
    }).pipe(Effect.provide(memory)),
  );

  it.effect("upgrades a fork preview that recorded V2 before migrations 53 and 54", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id IN (53, 54)`;
      yield* sql`DROP TABLE pull_request_files_viewed`;
      yield* sql`ALTER TABLE projection_threads DROP COLUMN auto_settle_disabled_at`;
      yield* shiftUp(33, 52);
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 54 WHERE migration_id = 55`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (33, 'ProjectionThreadShellActivitySummary')`;

      yield* migrateAll;
      yield* expectUpstreamHistoryAndTaskGraphs;
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(projection_threads)`;
      assert.isTrue(columns.some((column) => column.name === "auto_settle_disabled_at"));
      const viewed =
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'pull_request_files_viewed'`;
      assert.strictEqual(viewed.length, 1);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("preserves historical graph and peer rows when migrations run again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrateAll;
      yield* sql`INSERT INTO task_graphs VALUES ('graph-1', 'project-1', 'thread-1', 'completed', '{"nodes":[]}', '2026-01-01', '2026-01-01')`;
      yield* sql`INSERT INTO task_graph_peers VALUES ('peer-1', 'Peer', 'https://example.test', 1, '2026-01-01')`;
      yield* migrateAll;
      const graphs = yield* sql<{
        readonly graph_json: string;
      }>`SELECT graph_json FROM task_graphs WHERE graph_id = 'graph-1'`;
      const peers = yield* sql<{
        readonly label: string;
      }>`SELECT label FROM task_graph_peers WHERE environment_id = 'peer-1'`;
      assert.deepStrictEqual(
        graphs.map((row) => row.graph_json),
        ['{"nodes":[]}'],
      );
      assert.deepStrictEqual(
        peers.map((row) => row.label),
        ["Peer"],
      );
    }).pipe(Effect.provide(memory)),
  );

  it.effect("moves fork migrations that a fork build recorded at upstream ids 72 and 73", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Those fork builds ended upstream's history at 71, before upstream used 72 and 73.
      yield* runMigrations({ toMigrationInclusive: 71 });
      yield* runForkMigrations();
      yield* sql`DELETE FROM fork_sql_migrations WHERE name <> 'TaskGraphs'`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (72, 'PeerLinkOrigin')`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (73, 'CoordinationRequests')`;

      yield* migrateAll;
      yield* expectUpstreamHistoryAndTaskGraphs;
      const columns = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(peer_environment_links)`;
      assert.isTrue(columns.some((column) => column.name === "trusted_origin"));
    }).pipe(Effect.provide(memory)),
  );

  it.effect("leaves an upstream history alone", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 62 });
      const before = yield* history;
      assert.isFalse(yield* reconcileForkMigrationHistory());
      assert.deepStrictEqual(yield* history, before);

      yield* migrateAll;
      yield* expectUpstreamHistoryAndTaskGraphs;
    }).pipe(Effect.provide(memory)),
  );

  it.effect("refuses a fork history with a gap", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 62 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 40`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (64, 'TaskGraphs')`;
      const before = yield* history;

      const exit = yield* Effect.exit(reconcileForkMigrationHistory());
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(memory)),
  );
});

it.effect(
  "upgrades activity without crediting another response or losing an approval identity",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createActivity;
      yield* createDelivery;
      yield* sql`INSERT INTO home_delivery_keys VALUES ('result','coordination-result:other'),('decision','command:mcp:123'),('approval','home-report:one')`;
      yield* sql`INSERT INTO home_activity(id,home_thread_id,kind,payload_json) VALUES
 ('send:later','home:h','result','{"deliveryKey":"result"}'),
 ('send:message:mcp:123','home:h','decision','{"deliveryKey":"decision"}'),
 ('["host","worker","approval","approval:b"]','home:h','approval','{"deliveryKey":"approval","attentionKeys":["approval:a","approval:b"]}')`;
      yield* upgradeActivity;
      const rows =
        yield* sql`SELECT sequence,command_id,json_extract(payload_json,'$.attentionKeys[0]') AS item FROM home_activity ORDER BY sequence`;
      assert.deepStrictEqual(rows, [
        { sequence: 1, command_id: null, item: null },
        { sequence: 2, command_id: "command:mcp:123", item: null },
        { sequence: 3, command_id: "home-report:one", item: "approval:b" },
      ]);
    }).pipe(Effect.provide(memory)),
);

it.effect("requests sent before the upgrade count as awaited, later ones do not", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const insert = (id: string) =>
      sql`INSERT INTO coordination_requests(request_message_id,requester_thread_id,responder_environment_id,responder_thread_id,owner)
        VALUES (${id},'home:h','hub','chief','job')`;
    yield* createRequests;
    yield* insert("before");
    yield* addAwaited;
    yield* insert("after");
    yield* addAwaited;
    assert.deepStrictEqual(
      yield* sql`SELECT request_message_id AS id, awaited FROM coordination_requests ORDER BY rowid`,
      [
        { id: "before", awaited: 1 },
        { id: "after", awaited: 0 },
      ],
    );
  }).pipe(Effect.provide(memory)),
);
