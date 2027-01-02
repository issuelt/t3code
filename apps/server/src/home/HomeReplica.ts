import { MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { HomeUnavailableError } from "@t3tools/contracts/home";
import type { HomeFailoverConfigureInput, HomeReplica } from "@t3tools/contracts/homeFailover";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { importedMessageId } from "../orchestration-v2/importedHistory.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { coordinatorRoutes, encodeRoute } from "./CaptainRouting.ts";
import * as HomeRemoteRequests from "./HomeRemoteRequests.ts";
import * as HomeWorkspace from "./HomeWorkspace.ts";

type Backup = Extract<HomeFailoverConfigureInput, { role: "backup" }>;
const failure = (message: string) => new HomeUnavailableError({ message });

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const here = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const settings = yield* ServerSettings.ServerSettingsService;
  const workspace = yield* HomeWorkspace.HomeWorkspace;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const imports = yield* ThreadImportService.ThreadImportService;
  const links = yield* PeerLinks.PeerLinks;
  const remote = yield* HomeRemoteRequests.HomeRemoteRequests;

  const capture = Effect.fn("HomeReplica.capture")(
    function* (id: ThreadId) {
      const { home } = yield* settings.getSettings;
      if (home.threadId !== id) return yield* failure("Home changed. Replication paused.");
      // A local send has no follower until promotion. Only the worker's committed request
      // proves which run to follow, since registration precedes dispatch and may outlive it.
      const local = yield* sql<HomeReplica["requests"][number] & { current_run_id: string }>`
        WITH RECURSIVE pending(thread_id,run_id,current_run_id) AS (
          SELECT thread_id,run_id,run_id FROM orchestration_v2_projection_runs
          WHERE thread_id IN (SELECT responder_thread_id FROM coordination_requests
            WHERE requester_thread_id=${id} AND responder_environment_id=${here})
            AND status IN ('preparing','queued','starting','running','waiting')
          UNION
          SELECT thread_id,json_extract(payload_json,'$.sourceRunId'),json_extract(payload_json,'$.sourceRunId')
          FROM orchestration_v2_effect_outbox
          WHERE status IN ('pending','running') AND effect_type='coordination.result'
            AND json_extract(payload_json,'$.requester.threadId')=${id}
            AND json_extract(payload_json,'$.requester.environmentId')=${here}
          UNION
          SELECT p.thread_id,json_extract(r.payload_json,'$.restartContinuationOfRunId'),p.current_run_id
          FROM pending p JOIN orchestration_v2_projection_runs r ON r.run_id=p.run_id
          WHERE json_extract(r.payload_json,'$.restartContinuationOfRunId') IS NOT NULL
        )
        SELECT c.request_message_id, c.responder_environment_id AS environment_id,
          m.thread_id, m.run_id, p.current_run_id, NULL AS terminal_run_id, 0 AS wait_refused, 0 AS answered
        FROM coordination_requests c
        JOIN orchestration_v2_projection_messages m
          ON m.message_id=c.request_message_id AND m.thread_id=c.responder_thread_id
        JOIN pending p ON p.run_id=m.run_id AND p.thread_id=m.thread_id
        WHERE c.requester_thread_id=${id} AND c.responder_environment_id=${here}
          AND m.role='user' AND json_extract(m.payload_json,'$.coordination.kind')='request'
          AND json_extract(m.payload_json,'$.coordination.requester.threadId')=${id}
          AND json_extract(m.payload_json,'$.coordination.requester.environmentId')=${here}
        ORDER BY m.rowid`;
      const { thread, messages } = yield* threads.getThreadRecords(id, ["messages"]);
      if (
        !thread ||
        thread.archivedAt ||
        thread.deletedAt ||
        thread.runtimeMode !== "full-access" ||
        thread.interactionMode !== "default"
      )
        return yield* failure("Home must be available in full-access/default mode.");
      const [appearance] = yield* sql<
        NonNullable<HomeReplica["appearance"]>
      >`SELECT name,job,shape,color,face
      FROM home_appearance WHERE environment_id=${here} AND thread_id=${id}`;
      const activity = yield* sql<
        HomeReplica["activity"][number]
      >`SELECT id,kind,payload_json,recorded_at,command_id
      FROM home_activity WHERE home_thread_id=${id} ORDER BY sequence`;
      const coordination = yield* sql<
        HomeReplica["coordination"][number]
      >`SELECT request_message_id,
        responder_environment_id,responder_thread_id,origin_run_id,owner,awaited
        FROM coordination_requests WHERE requester_thread_id=${id}`;
      const deliveries = yield* sql<
        HomeReplica["deliveries"][number]
      >`SELECT id,command_id FROM home_delivery_keys
        WHERE command_id IN (SELECT command_id FROM home_activity WHERE home_thread_id=${id})
           OR id IN (SELECT 'activity:'||id FROM home_activity WHERE home_thread_id=${id})`;
      const requests = yield* sql<
        HomeReplica["requests"][number]
      >`SELECT request_message_id,environment_id,thread_id,run_id,
      terminal_run_id,wait_refused,answered FROM home_remote_requests
      WHERE requester_thread_id=${id} AND (answered=0 OR wait_refused=1)`;
      // The outbox can still be settling when the answer is already in this checkpoint.
      const delivered = new Set(
        messages.flatMap((m) =>
          m.coordination?.kind === "response" && m.coordination.sourceRunId
            ? [m.coordination.sourceRunId]
            : [],
        ),
      );
      if (local.length) {
        const saved = yield* sql<{ run_id: RunId }>`
          SELECT json_extract(payload_json,'$.runId') AS run_id FROM home_activity
          WHERE home_thread_id=${id} AND kind='send' AND json_valid(payload_json)
            AND json_extract(payload_json,'$.environmentId')=${here}
            AND json_extract(payload_json,'$.requestMessageId') IS NOT NULL`;
        for (const row of saved) delivered.add(row.run_id);
      }
      const conversation = messages.filter((m) => m.role === "user" || m.role === "assistant");
      const positions = new Map<string, number>();
      conversation.forEach((message, index) => {
        if (message.role !== "user") return;
        const anchor = message.runId ?? message.id;
        if (!positions.has(anchor)) positions.set(anchor, index);
      });
      const rawRoutes = yield* sql<
        Omit<HomeReplica["routes"][number], "origin_home_id"> & {
          imported_message_id: string | null;
          origin_home_id: typeof here | null;
        }
      >`SELECT request_id,role,project_id,worker_id,home_run_id,imported_message_id,origin_home_id,
      delivery_thread_id,delivery_name,delivery_run_id FROM captain_routes WHERE home_id=${here} AND thread_id=${id}`;
      const routes = rawRoutes.map(({ imported_message_id, origin_home_id, ...route }) => {
        const anchor = route.home_run_id ?? imported_message_id;
        const index = anchor === null ? undefined : positions.get(anchor);
        return {
          ...route,
          origin_home_id: origin_home_id ?? here,
          ...(index === undefined ? {} : { messageIndex: index }),
        };
      });
      const configured = yield* sql<
        HomeReplica["workers"][number] & { linked_at: string | null }
      >`SELECT worker_id,mode,coordination_only,linked_at FROM captain_workers WHERE home_id=${here}`;
      const workers = [];
      for (const { linked_at, ...worker } of configured) {
        if (worker.worker_id !== here) {
          const link = yield* links.get(worker.worker_id);
          if (
            Option.isNone(link) ||
            link.value.access !== "full-access" ||
            DateTime.formatIso(link.value.linkedAt) !== linked_at
          )
            continue;
        }
        workers.push(worker);
      }
      return {
        home,
        appearance: appearance ?? null,
        activity,
        coordination,
        deliveries,
        requests: [
          ...requests,
          ...local.flatMap(({ current_run_id, ...row }) =>
            delivered.has(RunId.make(current_run_id)) ? [] : [row],
          ),
        ],
        routes,
        coordinators: yield* coordinatorRoutes(sql, here),
        workers,
        messages: messages.flatMap((message): HomeReplica["messages"] => {
          if (message.role !== "user" && message.role !== "assistant") return [];
          return [
            {
              role: message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
              ...(message.role === "user"
                ? {
                    sender: {
                      createdBy: message.createdBy,
                      creationSource: message.creationSource,
                      ...(message.linkedSender
                        ? { linkedSender: message.linkedSender }
                        : message.senderThreadId
                          ? {
                              linkedSender: {
                                threadId: message.senderThreadId,
                                environmentId: here,
                                title: "Original Home host",
                              },
                            }
                          : {}),
                    },
                  }
                : {}),
            },
          ];
        }),
      } satisfies HomeReplica;
    },
    (effect) =>
      effect.pipe(
        Effect.mapError(() =>
          failure("Cannot checkpoint Home. Check its thread, permissions and storage."),
        ),
      ),
  );

  const restore = Effect.fn("HomeReplica.restore")(
    function* (config: Backup, pairing: string, replica: HomeReplica) {
      const { homeThreadId: id, primaryEnvironmentId: source } = config;
      const current = (yield* settings.getSettings).home.threadId;
      if (current !== null && current !== id)
        return yield* failure("Another Home is already enabled.");
      const { projectId } = yield* workspace.ensureProject;
      yield* imports.importThread(
        {
          projectId,
          source: { environmentId: source, threadId: id, handoffId: pairing },
          modelSelection: config.modelSelection,
          title: "Home",
          runtimeMode: "full-access",
          interactionMode: "default",
          linkOrigin: undefined,
          messages: replica.messages,
        },
        id,
      );
      // A checkpoint may name a local run only through the message this Home actually sent.
      const coordination = new Map(
        replica.coordination.map((row) => [row.request_message_id, row]),
      );
      const requests = yield* Effect.filter(
        replica.requests,
        Effect.fn(function* (row) {
          const owner = coordination.get(row.request_message_id);
          if (
            owner?.responder_environment_id !== row.environment_id ||
            owner.responder_thread_id !== row.thread_id
          )
            return false;
          if (row.environment_id !== here) return true;
          const prefix = `home-request:${here}:`;
          if (!row.request_message_id.startsWith(prefix)) return false;
          const messageId = MessageId.make(row.request_message_id.slice(prefix.length));
          const shell = yield* threads.getThreadShell(row.thread_id);
          if (!shell || shell.deletedAt) return false;
          const { messages, runs } = yield* threads.getThreadRecords(
            row.thread_id,
            ["messages", "runs"],
            {
              messageIds: [messageId],
              runIds: [RunId.make(row.run_id)],
            },
          );
          const message = messages[0];
          return (
            message?.linkedSender?.environmentId === source &&
            message.linkedSender.threadId === id &&
            (message.runId === row.run_id || runs[0]?.userMessageId === messageId)
          );
        }),
      );
      const prefs = replica.workers;
      const local = prefs.find((row) => row.worker_id === here);
      const existing = yield* sql<
        HomeReplica["workers"][number] & { linked_at: string | null }
      >`SELECT worker_id,mode,coordination_only,linked_at FROM captain_workers WHERE home_id=${here}`;
      const host = existing.find((row) => row.worker_id === here);
      const rows = [
        {
          home_id: here,
          worker_id: here,
          linked_at: null as string | null,
          coordination_only: host?.coordination_only ?? 0,
          mode: host?.mode === "paused" ? host.mode : (local?.mode ?? "paused"),
        },
      ];
      for (const row of prefs) {
        if (row.worker_id === here) continue;
        const link = yield* links.get(row.worker_id);
        if (Option.isNone(link) || link.value.access !== "full-access") continue;
        const linked_at = DateTime.formatIso(link.value.linkedAt);
        const grant = existing.find(
          (item) => item.worker_id === row.worker_id && item.linked_at === linked_at,
        );
        rows.push({
          ...row,
          mode: grant && grant.mode !== "paused" ? row.mode : "paused",
          home_id: here,
          linked_at,
        });
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM captain_workers WHERE home_id=${here}`;
          for (const row of rows) yield* sql`INSERT INTO captain_workers ${sql.insert(row)}`;
          // Only the current checkpoint grants opt-ins. For a legacy checkpoint, keep any
          // saved destinations disabled so re-enabling cannot silently switch hosts.
          const routes =
            replica.coordinators ??
            (yield* coordinatorRoutes(sql, here)).map((route) => ({ ...route, enabled: false }));
          yield* sql`DELETE FROM project_coordinators WHERE home_id=${here}`;
          for (const route of routes) {
            yield* sql`INSERT INTO project_coordinators(home_id,project_key,route_json)
              VALUES(${here},${route.key},${yield* encodeRoute(route)})`;
          }
          if (replica.appearance)
            yield* sql`INSERT OR IGNORE INTO home_appearance ${sql.insert({ ...replica.appearance, environment_id: here, thread_id: id })}`;
          // Imported messages have no runs. The first new turn can reuse an old run ordinal.
          for (const { messageIndex, origin_home_id, ...row } of replica.routes) {
            const anchor =
              messageIndex !== undefined && replica.messages[messageIndex]?.role === "user"
                ? importedMessageId(id, messageIndex)
                : null;
            yield* sql`INSERT OR IGNORE INTO captain_routes ${sql.insert({ ...row, home_id: here, thread_id: id, home_run_id: null, imported_message_id: anchor, origin_home_id: origin_home_id ?? source })}`;
          }
          for (const row of replica.activity)
            yield* sql`INSERT OR IGNORE INTO home_activity ${sql.insert({ ...row, home_thread_id: id })}`;
          for (const row of replica.coordination)
            yield* sql`INSERT OR IGNORE INTO coordination_requests ${sql.insert({ ...row, requester_thread_id: id })}`;
          for (const row of replica.deliveries)
            yield* sql`INSERT OR IGNORE INTO home_delivery_keys ${sql.insert(row)}`;
          for (const row of requests) {
            yield* sql`INSERT OR IGNORE INTO home_remote_requests ${sql.insert({ ...row, requester_thread_id: id })}`;
          }
        }),
      );
      yield* settings.updateSettings({
        home: { ...replica.home, backup: null, promotedFrom: source },
      });
      for (const row of requests) {
        if (row.environment_id !== here && (row.answered || row.wait_refused)) continue;
        yield* remote.resume({ ...row, requester_thread_id: id });
      }
    },
    (effect) =>
      effect.pipe(
        Effect.mapError(() =>
          failure("Home takeover paused while restoring history and worker ownership."),
        ),
      ),
  );
  return { capture, restore };
});
