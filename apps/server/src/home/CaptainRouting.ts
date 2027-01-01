import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  CaptainConfigureInput,
  CaptainReceipt,
  ImportedCaptainReceipt,
  CaptainReceiptsInput,
  CaptainRouting,
  CaptainWorker,
  CaptainWorkerMode,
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
    return { coordinationOnly: Boolean(local?.coordination_only), workers };
  });

  const read = Effect.fn("CaptainRouting.read")(function* () {
    return yield* snapshot(yield* listed);
  });

  const configure = Effect.fn("CaptainRouting.configure")(function* (input: CaptainConfigureInput) {
    const here = yield* environment.getEnvironmentId;
    const peers = yield* listed;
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
  ) {
    const { role, projectId, clientRequestId, environmentId } = input;
    if (
      !role ||
      !clientRequestId ||
      !input.task ||
      (role === "coordinator") !== !!projectId ||
      input.message ||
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
    const target = environmentId ?? (role === "coordinator" ? here : undefined);
    const checkLinks =
      allowLinks &&
      target !== here &&
      (target !== undefined ||
        (yield* sql`SELECT 1 FROM captain_workers WHERE home_id=${here} AND worker_id != ${here}
        LIMIT 1`.pipe(Effect.mapError(storage))).length > 0);
    const { workers } = yield* snapshot(checkLinks ? yield* listed : []);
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
          const fixed = pin?.worker_id ?? target;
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
          if (!pin) {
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
      if (
        !isResult(result) ||
        !("delivery" in result) ||
        result.environmentId !== destination ||
        (projectId && result.projectId !== projectId)
      )
        return yield* new HomeUnavailableError({
          message: "The captain did not confirm delivery to the requested destination.",
        });
      yield* sql`UPDATE captain_routes SET delivery_thread_id=${result.threadId},
        delivery_name=${result.name}, delivery_run_id=${result.runId}
        WHERE home_id=${here} AND thread_id=${actor.threadId} AND request_id=${clientRequestId}
          AND worker_id=${destination} AND home_run_id IS NOT NULL AND delivery_run_id IS NULL`.pipe(
        Effect.mapError(storage),
      );
    });
    return { environmentId: destination, accept };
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
