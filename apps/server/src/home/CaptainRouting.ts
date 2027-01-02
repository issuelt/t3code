import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import { Project } from "@t3tools/contracts/project";
import {
  coordinatorProjectKey,
  coordinatorRepositoryKey,
} from "@t3tools/shared/repositoryProjects";
import * as Option from "effect/Option";
import type { PeerCallLimits, PeerMcpClient } from "../peer/PeerMcpClient.ts";
import type { ProjectService } from "../project/ProjectService.ts";
import type { HomeFailover } from "./HomeFailover.ts";
import * as HomeOwnership from "./HomeOwnership.ts";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorRoute,
  type CaptainConfigureInput,
  type CaptainReceipt,
  type ImportedCaptainReceipt,
  type CaptainReceiptsInput,
  type CaptainRouting,
  type CaptainWorker,
  type CaptainWorkerMode,
} from "@t3tools/contracts/captainRouting";
import {
  type CaptainConsultInput,
  CaptainConsultResult,
  type FleetActor,
  HomeUnavailableError,
  isHomeThreadId,
} from "@t3tools/contracts/home";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";

// Only the serialized failover guard can forget a new pin on a definite setup refusal.
export interface Attempt {
  started: boolean;
  newPin?: string;
}

export const attempt = Context.Reference<Attempt | undefined>("t3/home/CaptainRouting/attempt", {
  defaultValue: () => undefined,
});

export const dispatchStarted = Effect.gen(function* () {
  const current = yield* attempt;
  if (current) current.started = true;
});

export const encodeRoute = Schema.encodeEffect(Schema.fromJsonString(CoordinatorRoute));
const encodeConfirmation = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeRoute = Schema.decodeUnknownEffect(Schema.fromJsonString(CoordinatorRoute));
const sameProject = (a: ScopedProjectRef, b: ScopedProjectRef) =>
  a.environmentId === b.environmentId && a.projectId === b.projectId;
const isResult = Schema.is(CaptainConsultResult);
const storage = () => new HomeUnavailableError({ message: "Could not access captain routing." });
const waiting = (reason: string) =>
  new HomeUnavailableError({ message: `Waiting for a captain worker. ${reason}` });

type WorkerRow = {
  readonly worker_id: EnvironmentId;
  readonly mode: CaptainWorkerMode;
  readonly linked_at: string | null;
  readonly coordination_only: number;
};

const localReason = (row: WorkerRow | undefined) =>
  row?.coordination_only
    ? "This machine is set to coordination only."
    : row?.mode === "paused"
      ? "Work is paused on this machine."
      : undefined;

// A linked Home chooses its own workers. The receiving machine can still refuse all work.
export const requireWorker = Effect.fn("CaptainRouting.requireWorker")(function* (
  actor: FleetActor,
) {
  if (!isHomeThreadId(actor.threadId))
    return yield* new HomeUnavailableError({ message: "Only Home can assign captain tasks." });
  const here = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const sql = yield* SqlClient.SqlClient;
  const [local] = yield* sql<WorkerRow>`SELECT * FROM captain_workers
    WHERE home_id=${here} AND worker_id=${here}`.pipe(Effect.mapError(storage));
  const reason = localReason(local);
  if (reason) return yield* waiting(reason);
});

// Recheck the actual pairing after peer discovery and the session handshake.
export const requireLink = Effect.fn("CaptainRouting.requireLink")(function* (
  homeId: EnvironmentId,
  link: PeerLink,
) {
  const sql = yield* SqlClient.SqlClient;
  const [enabled] = yield* sql`SELECT 1 FROM captain_workers WHERE home_id=${homeId}
    AND worker_id=${link.environmentId} AND linked_at=${DateTime.formatIso(link.linkedAt)}
    AND mode IN ('enabled', 'preferred')`.pipe(Effect.mapError(storage));
  if (!enabled) return yield* waiting("Work on this link is paused. Enable it in Home.");
});

const linkReason = (link: PeerLinks.ListedPeer, disabled: boolean) => {
  if (disabled) return "Linked environments are disabled by policy.";
  if (link.access !== "full-access") return "The link needs full access.";
  if (link.status === "expired") return "The link expired. Pair this machine again.";
  if (link.status !== "reachable") return "This machine is offline.";
  if (!link.supportsCaptainTasks) return "Update the linked server to support captain tasks.";
  return undefined;
};

const worker = (
  environmentId: EnvironmentId,
  label: string,
  mode: CaptainWorkerMode,
  online: boolean,
  reason: string | undefined,
): CaptainWorker => ({
  environmentId,
  label,
  mode,
  online,
  eligible: !reason,
  ...(reason ? { reason } : {}),
});

export const coordinatorRoutes = Effect.fn("CaptainRouting.routes")(function* (
  sql: SqlClient.SqlClient,
  here: EnvironmentId,
) {
  const rows = yield* sql<{
    route_json: string;
  }>`SELECT route_json FROM project_coordinators WHERE home_id=${here}`;
  return yield* Effect.forEach(rows, (row) => decodeRoute(row.route_json));
}, Effect.mapError(storage));

// Only inactive projects return undefined. A verified plain folder has its own scoped key.
type ResolveKey = (
  ref: ScopedProjectRef,
) => Effect.Effect<string | undefined, HomeUnavailableError>;

export const resolveProjectKey = Effect.fn("CaptainRouting.resolveProjectKey")(
  function* (
    projects: ProjectService["Service"] | undefined,
    peers: PeerMcpClient["Service"],
    sender: OrchestrationV2LinkedSender,
    limits: PeerCallLimits,
    { environmentId, projectId }: ScopedProjectRef,
  ) {
    let project: Project | undefined;
    if (environmentId === sender.environmentId) {
      if (!projects) return yield* storage();
      project = Option.getOrUndefined(
        yield* projects.getById(projectId, { resolveRepository: true }),
      );
    } else {
      project = yield* peers.call({
        environmentId,
        tool: "t3_project_read",
        coordinatorLookup: true,
        arguments: { projectId },
        limits,
        sender,
        success: Project,
      });
    }
    if (!project) return undefined;
    if (project.id !== projectId) return yield* storage();
    if (project.deletedAt || project.archivedAt) return undefined;
    if (project.repositoryIdentity === null)
      return coordinatorProjectKey({ environmentId, projectId });
    const key = coordinatorRepositoryKey(project);
    if (!key) return yield* storage();
    return key;
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((error) => Effect.logDebug("Coordinator project lookup failed", error)),
      Effect.mapError(
        () => new HomeUnavailableError({ message: "Could not verify the project's repository." }),
      ),
    ),
);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const links = yield* PeerLinks.PeerLinks;
  const settings = yield* ServerSettings.ServerSettingsService;
  const listed = Effect.suspend(() => links.list).pipe(
    Effect.mapError(() => waiting("Could not check linked machines.")),
  );

  const snapshot = Effect.fn("CaptainRouting.snapshot")(function* (
    peers: ReadonlyArray<PeerLinks.ListedPeer>,
    includeProjects = true,
  ): Effect.fn.Return<CaptainRouting, HomeUnavailableError> {
    const { environmentId: here, label } = yield* environment.getDescriptor;
    const rows = yield* sql<WorkerRow>`SELECT * FROM captain_workers WHERE home_id=${here}`.pipe(
      Effect.mapError(storage),
    );
    const saved = new Map(rows.map((row) => [row.worker_id, row]));
    const local = saved.get(here);
    const workers = [worker(here, label, local?.mode ?? "enabled", true, localReason(local))];
    for (const link of peers) {
      if (link.environmentId === here) continue;
      const row = saved.get(link.environmentId);
      const mode = row?.linked_at === DateTime.formatIso(link.linkedAt) ? row.mode : "paused";
      const reason =
        linkReason(link, links.disabled !== undefined) ??
        (mode === "paused" ? "Work is paused. Enable this machine in Home." : undefined);
      workers.push(
        worker(link.environmentId, link.label, mode, link.status === "reachable", reason),
      );
    }
    return {
      coordinationOnly: Boolean(local?.coordination_only),
      workers,
      ...(includeProjects ? { coordinators: yield* coordinatorRoutes(sql, here) } : {}),
    };
  });

  const read = Effect.fn("CaptainRouting.read")(function* () {
    return yield* snapshot(yield* listed);
  });

  // A plain folder can acquire its first remote after setup. Bind it once, before another
  // clone can reserve the repository, and never follow a later change of remote.
  const findScopedRoute = Effect.fn("CaptainRouting.findScopedRoute")(function* (
    here: EnvironmentId,
    routes: readonly CoordinatorRoute[],
    key: string,
    ref: ScopedProjectRef,
    resolveKey: ResolveKey,
    setup?: {
      peers: readonly PeerLinks.ListedPeer[];
      guard: HomeFailover["Service"]["guard"] | undefined;
      homeThreadId: ThreadId;
      offlineConfirmation: string | undefined;
    },
  ) {
    let peers = setup?.peers;
    const offline: string[] = [];
    const unavailableHosts = new Set<string>();
    for (const route of routes) {
      if (route.key !== coordinatorProjectKey(route.host)) continue;
      if (!sameProject(route.host, ref)) {
        // Only a server-verified plain folder can be skipped while offline. An old
        // unenriched Git reservation may own this key and must still fail closed.
        if (route.verifiedFolder && route.host.environmentId !== here) {
          peers ??= yield* listed;
          const peer = peers.find((p) => p.environmentId === route.host.environmentId);
          if (peer?.status !== "reachable") {
            unavailableHosts.add(peer?.label ?? route.host.environmentId);
            offline.push(
              encodeConfirmation([route.key, route.threadId ?? "", String(route.revision ?? 0)]),
            );
            continue;
          }
        }
        if ((yield* resolveKey(route.host)) !== key) continue;
      }
      const bind = sql
        .withTransaction(
          Effect.gen(function* () {
            const saved = yield* coordinatorRoutes(sql, here);
            const latest = saved.find(
              (r) => r.key === route.key && sameProject(r.host, route.host),
            );
            if (!latest || saved.some((r) => r.key === key))
              return yield* waiting("The project changed. Refresh Home.");
            const { verifiedFolder: _, ...rest } = latest;
            const bound = { ...rest, key };
            const json = yield* encodeRoute(bound).pipe(Effect.mapError(storage));
            yield* sql`UPDATE project_coordinators SET project_key=${key},route_json=${json}
                     WHERE home_id=${here} AND project_key=${route.key}`;
            return bound;
          }),
        )
        .pipe(Effect.catchTags({ SqlError: () => Effect.fail(storage()) }));
      return yield* setup?.guard ? setup.guard(setup.homeThreadId, undefined, bind) : bind;
    }
    // Home cannot tell whether an offline folder gained its first remote.
    // Acknowledgement belongs only to this repository, host and set of unknown routes.
    if (setup && offline.length) {
      const offlineConfirmation = encodeConfirmation([
        here,
        setup.homeThreadId,
        key,
        coordinatorProjectKey(ref),
        ...offline.sort(),
      ]);
      if (setup.offlineConfirmation !== offlineConfirmation)
        return yield* new HomeUnavailableError({
          message: `A folder on an offline machine (${[...unavailableHosts].join(", ")}) may already coordinate this repository. Reconnect first, or choose Keep separate only if the projects are unrelated. This can create a second chat.`,
          offlineConfirmation,
        });
    }
  });

  const configure = Effect.fn("CaptainRouting.configure")(function* (
    input: CaptainConfigureInput,
    home?: { guard?: HomeFailover["Service"]["guard"]; resolveKey?: ResolveKey },
  ) {
    const here = yield* environment.getEnvironmentId;
    const peers = yield* listed;
    if ("coordinator" in input) {
      const route = input.coordinator;
      const { host, members, threadId, enabled } = route;
      const current = (yield* settings.getSettings.pipe(Effect.mapError(storage))).home.threadId;
      if (
        !current ||
        current !== input.homeThreadId ||
        !isHomeThreadId(current) ||
        !members.some((m) => sameProject(m, host)) ||
        (enabled && !threadId)
      )
        return yield* new HomeUnavailableError({
          message: "Choose a project and the current Home.",
        });
      if (enabled || !threadId) {
        const worker = (yield* snapshot(peers, false)).workers.find(
          (w) => w.environmentId === host.environmentId,
        );
        if (!worker?.eligible)
          return yield* waiting(worker?.reason ?? "The chosen machine is unavailable.");
      }
      // The app may not have received repository enrichment yet. Resolve it before any launch.
      let key = route.key;
      let verifiedFolder = false;
      if ((enabled || !threadId) && home?.resolveKey) {
        const scoped = coordinatorProjectKey(host);
        const verified = yield* home.resolveKey(host);
        if (!verified || (key !== scoped && key !== verified))
          return yield* new HomeUnavailableError({
            message: "The project's repository changed. Refresh Home.",
          });
        key = verified;
        verifiedFolder = verified === scoped;
        if (verified !== scoped) {
          const routes = yield* coordinatorRoutes(sql, here);
          if (!routes.some((route) => route.key === verified)) {
            yield* findScopedRoute(here, routes, verified, host, home.resolveKey, {
              peers,
              guard: home.guard,
              homeThreadId: current,
              offlineConfirmation: input.offlineConfirmation,
            });
          }
        }
      }
      // Reserve before creating a chat. A lost reply or another client cannot choose a second host.
      const save = sql
        .withTransaction(
          Effect.gen(function* () {
            const saved = yield* coordinatorRoutes(sql, here);
            // A client may be disabling the original chat with its pre-conversion key.
            if (!enabled && threadId && key === coordinatorProjectKey(host)) {
              key =
                saved.find((r) => sameProject(r.host, host) && r.threadId === threadId)?.key ?? key;
            }
            const previous = saved.find((r) => r.key === key);
            if (
              (!previous && threadId) ||
              (previous &&
                (!sameProject(previous.host, host) ||
                  (enabled && (previous.revision ?? 0) !== (route.revision ?? 0)) ||
                  (previous.threadId &&
                    previous.threadId !== threadId &&
                    (previous.enabled ||
                      !enabled ||
                      input.replacesThreadId !== previous.threadId)))) ||
              // A member can change repositories. Only the host owns a conversation.
              saved.some((r) => r.key !== key && sameProject(r.host, host))
            )
              return yield* new HomeUnavailableError({
                message: "This project already has a different coordinator. Refresh Home.",
              });
            const merged = [
              ...members,
              ...(previous?.members ?? []).filter((a) => !members.some((b) => sameProject(a, b))),
            ];
            // Disabling invalidates every enable in flight, including retries of a lost reply.
            const revision = (previous?.revision ?? 0) + (previous?.enabled && !enabled ? 1 : 0);
            const json = yield* encodeRoute({
              key,
              host,
              enabled,
              threadId,
              members: merged,
              ...(revision ? { revision } : {}),
              ...(verifiedFolder || previous?.verifiedFolder ? { verifiedFolder: true } : {}),
            }).pipe(Effect.mapError(storage));
            yield* sql`INSERT INTO project_coordinators(home_id,project_key,route_json)
              VALUES(${here},${key},${json})
              ON CONFLICT(home_id,project_key) DO UPDATE SET route_json=excluded.route_json`;
          }),
        )
        .pipe(Effect.catchTags({ SqlError: () => Effect.fail(storage()) }));
      yield* home?.guard ? home.guard(current, undefined, save) : save;
      yield* PubSub.publish(settings.homeChanges, undefined);
      return yield* snapshot(peers);
    }
    const byId = new Map(peers.map((peer) => [peer.environmentId, peer]));
    const modes = new Map(input.workers.map(({ environmentId, mode }) => [environmentId, mode]));
    if (modes.size !== input.workers.length)
      return yield* new HomeUnavailableError({ message: "Specify each worker only once." });
    const local = {
      home_id: here,
      worker_id: here,
      mode: modes.get(here) ?? "enabled",
      linked_at: null,
      coordination_only: Number(input.coordinationOnly),
    };
    const rows: Arr.NonEmptyArray<WorkerRow & { home_id: EnvironmentId }> = [local];
    for (const [id, mode] of modes) {
      if (id === here) continue;
      const peer = byId.get(id);
      if (!peer) return yield* waiting("That machine is no longer linked.");
      if (mode !== "paused" && peer.access !== "full-access")
        return yield* waiting("The link needs full access.");
      rows.push({
        home_id: here,
        worker_id: id,
        mode,
        linked_at: DateTime.formatIso(peer.linkedAt),
        coordination_only: 0,
      });
    }
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM captain_workers WHERE home_id=${here}`;
          yield* sql`INSERT INTO captain_workers ${sql.insert(rows)}`;
        }),
      )
      .pipe(Effect.mapError(storage));
    return yield* snapshot(peers);
  });

  const select = Effect.fn("CaptainRouting.select")(function* (
    actor: FleetActor,
    input: CaptainConsultInput,
    allowLinks: boolean,
    runId: RunId | null,
    resolveKey?: ResolveKey,
  ) {
    const { role, clientRequestId, environmentId } = input;
    const privateAdvice = role === "coordinator" && !!input.message && !input.task;
    if (
      !role ||
      !clientRequestId ||
      (!input.task && !privateAdvice) ||
      (role === "coordinator") !== !!input.projectId ||
      (input.message && !privateAdvice) ||
      input.threadId ||
      input.homeEnvironmentId ||
      input.homeThreadId
    )
      return yield* new HomeUnavailableError({
        message:
          "A captain task needs a role, a stable clientRequestId and a projectId only for a coordinator.",
      });
    const here = yield* environment.getEnvironmentId;
    if (actor.environmentId !== here || !isHomeThreadId(actor.threadId))
      return yield* new HomeUnavailableError({ message: "Only local Home can route a task." });
    const current = (yield* settings.getSettings.pipe(Effect.mapError(storage))).home;
    if (current.threadId !== actor.threadId)
      return yield* new HomeUnavailableError({ message: "This thread is no longer Home." });
    const routes = input.projectId ? yield* coordinatorRoutes(sql, here) : [];
    const origin = environmentId ?? here;
    let route: CoordinatorRoute | undefined;
    // Membership is a snapshot at opt-in. Either checkout can have changed remotes since then.
    if (input.projectId && resolveKey && routes.length && (origin === here || allowLinks)) {
      const ref = { environmentId: origin, projectId: input.projectId };
      const key = yield* resolveKey(ref);
      if (key) {
        const direct = routes.find((r) => r.key === key);
        let matching = direct;
        if (direct) {
          if (
            // An offline folder can return with a remote another host claimed explicitly.
            // Its own chat stays separate until the conflict is resolved.
            routes.some((r) => r.key !== key && sameProject(r.host, ref)) ||
            (!allowLinks && direct.host.environmentId !== here) ||
            (!sameProject(ref, direct.host) && (yield* resolveKey(direct.host)) !== key)
          )
            matching = undefined;
        } else if (key !== coordinatorProjectKey(ref)) {
          matching = yield* findScopedRoute(
            here,
            routes.filter((r) => allowLinks || r.host.environmentId === here),
            key,
            ref,
            resolveKey,
          );
        }
        // Recheck after any peer lookup in case another client just disabled the coordinator.
        if (matching)
          route = (yield* coordinatorRoutes(sql, here)).find(
            (r) => r.key === matching.key && sameProject(r.host, matching.host),
          );
      }
    }
    if (role === "coordinator" && (!route?.enabled || !route.threadId))
      return yield* new HomeUnavailableError({
        message: "Enable a coordinator for this active project in Home first.",
      });
    const target = route?.host.environmentId ?? environmentId;
    const projectId = route?.host.projectId;
    const coordinator =
      route?.threadId && projectId ? { projectId, threadId: route.threadId } : undefined;
    const checkLinks =
      allowLinks &&
      target !== here &&
      (target !== undefined ||
        (yield* sql`SELECT 1 FROM captain_workers WHERE home_id=${here} AND worker_id != ${here}
        LIMIT 1`.pipe(Effect.mapError(storage))).length > 0);
    const { workers } = yield* snapshot(checkLinks ? yield* listed : [], false);
    // Pin before sending. A lost response must never move a retry to a second machine.
    const destination = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [pin] = yield* sql<{
            worker_id: EnvironmentId;
            role: string;
            project_id: string | null;
            origin_home_id: EnvironmentId | null;
          }>`
        SELECT worker_id,role,project_id,origin_home_id FROM captain_routes WHERE
        home_id=${here} AND thread_id=${actor.threadId} AND request_id=${clientRequestId}`;
          if (
            pin &&
            (pin.role !== role ||
              pin.project_id !== (projectId ?? null) ||
              (target !== undefined && pin.worker_id !== target))
          )
            return yield* new HomeUnavailableError({
              message: "This clientRequestId already belongs to a different captain destination.",
            });
          // The worker deduplicates per sender. Even a missing receipt can mean a lost reply.
          if (pin?.origin_home_id)
            return yield* new HomeUnavailableError({
              message:
                "The previous Home reserved this clientRequestId. Check the original worker before sending more work.",
            });
          // An old request stays on its original worker even after Home acquired a local advisor.
          const personal =
            !pin &&
            role === "technical" &&
            (yield* HomeOwnership.hasLocalTechnical(sql, here, current));
          if (personal && target !== undefined && target !== here)
            return yield* new HomeUnavailableError({
              message: "Technical CoS belongs to the current Home.",
            });
          const fixed = pin?.worker_id ?? (personal ? here : target);
          const selected =
            fixed !== undefined
              ? workers.find((item) => item.environmentId === fixed)
              : (workers.find((item) => item.eligible && item.mode === "preferred") ??
                workers.find((item) => item.eligible));
          if (!selected) {
            if (fixed !== undefined)
              return yield* waiting(
                allowLinks
                  ? "The requested machine is no longer linked."
                  : "Linked environments are disabled.",
              );
            return yield* waiting(workers.map((item) => `${item.label}: ${item.reason}`).join(" "));
          }
          if (!selected.eligible) return yield* waiting(`${selected.label}: ${selected.reason}`);
          if (!pin && !privateAdvice) {
            yield* sql`INSERT INTO captain_routes
              (home_id,thread_id,request_id,role,project_id,worker_id,home_run_id)
              VALUES (${here},${actor.threadId},${clientRequestId},${role},${projectId ?? null},${selected.environmentId},
                (SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE run_id=${runId} AND thread_id=${actor.threadId}
                  AND json_extract(payload_json, '$.startedByUser') = 1))`;
            const current = yield* attempt;
            if (current) current.newPin = clientRequestId;
          }
          return selected.environmentId;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: () => Effect.fail(storage()) }));
    const accept = Effect.fn("CaptainRouting.accept")(function* (result: unknown) {
      if (privateAdvice) {
        if (
          isResult(result) &&
          "reply" in result &&
          result.reply.environmentId === destination &&
          result.reply.threadId === coordinator?.threadId
        )
          return;
        return yield* new HomeUnavailableError({
          message: "The coordinator did not confirm the private reply.",
        });
      }
      if (
        !isResult(result) ||
        !("delivery" in result) ||
        result.environmentId !== destination ||
        (coordinator &&
          (result.projectId !== coordinator.projectId || result.threadId !== coordinator.threadId))
      )
        return yield* new HomeUnavailableError({
          message: "The captain did not confirm delivery to the requested destination.",
        });
      const delivered = yield* sql`UPDATE captain_routes SET delivery_thread_id=${result.threadId},
        delivery_name=${result.name}, delivery_run_id=${result.runId}
        WHERE home_id=${here} AND thread_id=${actor.threadId} AND request_id=${clientRequestId}
          AND worker_id=${destination} AND home_run_id IS NOT NULL AND delivery_run_id IS NULL
          RETURNING 1`.pipe(Effect.mapError(storage));
      if (role === "technical" && destination === here && delivered.length)
        yield* PubSub.publish(settings.homeChanges, undefined);
    });
    return { environmentId: destination, coordinator, accept };
  });

  const receipts = Effect.fn("CaptainRouting.receipts")(function* ({
    homeThreadId,
    runIds,
    importedMessageIds,
  }: CaptainReceiptsInput) {
    const home = (yield* settings.getSettings.pipe(Effect.mapError(storage))).home.threadId;
    if (homeThreadId !== home || !isHomeThreadId(homeThreadId))
      return yield* new HomeUnavailableError({
        message: "Receipts are only available for the current Home.",
      });
    const here = yield* environment.getEnvironmentId;
    const items =
      yield* sql<CaptainReceipt>`SELECT home_run_id AS runId, worker_id AS environmentId,
      delivery_thread_id AS threadId, delivery_name AS name, delivery_run_id AS deliveryRunId
      FROM captain_routes WHERE home_id=${here} AND thread_id=${homeThreadId}
      AND delivery_run_id IS NOT NULL AND ${sql.in("home_run_id", runIds)} ORDER BY rowid`.pipe(
        Effect.mapError(storage),
      );
    if (!importedMessageIds?.length) return { items };
    const imported =
      yield* sql<ImportedCaptainReceipt>`SELECT imported_message_id AS messageId,origin_home_id AS homeEnvironmentId,
      worker_id AS environmentId,delivery_thread_id AS threadId,delivery_name AS name,delivery_run_id AS deliveryRunId
      FROM captain_routes WHERE home_id=${here} AND thread_id=${homeThreadId} AND delivery_run_id IS NOT NULL
      AND ${sql.in("imported_message_id", importedMessageIds)} ORDER BY rowid`.pipe(
        Effect.mapError(storage),
      );
    return { items, imported };
  });

  return { read, configure, select, receipts };
});
