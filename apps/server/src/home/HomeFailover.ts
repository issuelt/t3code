import * as Option from "effect/Option";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { HomeUnavailableError, isHomeThreadId } from "@t3tools/contracts/home";
import {
  HomeFailoverConfigureInput,
  type HomeFailoverStatus,
  type HomeExchange,
  type HomeExchangeResult,
} from "@t3tools/contracts/homeFailover";
import { DEFAULT_HOME_SETTINGS } from "@t3tools/contracts/homeSettings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainRouting from "./CaptainRouting.ts";
import { encodeActivity } from "./homeDelivery.ts";
import * as HomeReplica from "./HomeReplica.ts";
import * as HomeWitness from "./HomeWitness.ts";

const { unavailable, storage, refused, ambiguous } = HomeWitness;
const disconnected =
  "Home dispatch paused. The trusted backup must confirm ownership. Check the full-access link and reconnect both hosts.";
const retired = "The backup took over this Home. Continue on that host.";
const duplicate =
  "This Home request was already reserved. Check the original destination. No work was repeated.";
const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(HomeFailoverConfigureInput));
const api = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

interface GuardOptions {
  readonly captainCall: boolean;
  readonly captainTaskId?: string;
  readonly retryTarget?: string;
  readonly launchHost?: EnvironmentId;
  readonly pendingResponse?: boolean;
}

export class HomeFailover extends Context.Service<
  HomeFailover,
  {
    readonly status: Effect.Effect<HomeFailoverStatus, HomeUnavailableError>;
    readonly confirm: (id: ThreadId) => Effect.Effect<void, HomeUnavailableError>;
    readonly standalone: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | HomeUnavailableError, R>;
    readonly configure: (
      input: HomeFailoverConfigureInput,
    ) => Effect.Effect<HomeFailoverStatus, HomeUnavailableError>;
    readonly accept: (
      caller: EnvironmentAuth.McpClientSession,
      input: HomeExchange,
    ) => Effect.Effect<HomeExchangeResult, HomeUnavailableError>;
    readonly guard: <A, E, R>(
      id: ThreadId,
      key: string | undefined,
      effect: Effect.Effect<A, E, R>,
      options?: GuardOptions,
    ) => Effect.Effect<A, E | HomeUnavailableError, R>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly tick: Effect.Effect<void, HomeUnavailableError>;
  }
>()("t3/home/HomeFailover") {}

const make = Effect.gen(function* () {
  const witness = yield* HomeWitness.make;
  const replica = yield* HomeReplica.make;
  const settings = yield* ServerSettings.ServerSettingsService;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const here = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const sql = yield* SqlClient.SqlClient;
  const uuid = (yield* SecureRandom.SecureRandom).uuidV4().pipe(Effect.orDie);
  const ownership = yield* Semaphore.make(1);
  const lock = ownership.withPermits(1);
  const wake = yield* Queue.sliding<void>(1);
  const standalone: HomeFailover["Service"]["standalone"] = (effect) =>
    lock(
      Effect.gen(function* () {
        if (yield* witness.read)
          return yield* unavailable("Disarm Home failover before changing this Home.");
        return yield* effect;
      }),
    );
  const ceiling = settings.managedPolicy?.limits?.maxRuntimeMode;
  const allowed =
    links.disabled === undefined && (ceiling === undefined || ceiling === "full-access");
  const verifySession = Effect.fn("HomeFailover.verifySession")(function* (
    config: Extract<HomeFailoverConfigureInput, { role: "backup" }>,
  ) {
    const sessions = yield* auth
      .listClientSessions(config.sessionId)
      .pipe(Effect.mapError(refused));
    const now = yield* Clock.currentTimeMillis;
    if (
      !allowed ||
      !sessions.some(
        (session) =>
          session.sessionId === config.sessionId &&
          session.method === "bearer-access-token" &&
          session.expiresAt.epochMilliseconds > now,
      )
    )
      return yield* refused();
  });

  const exchange = Effect.fn("HomeFailover.exchange")(
    function* (input: HomeExchange, linkedAt?: string | null) {
      if (!allowed) return yield* refused();
      const peer = yield* links.resolve(input.backupEnvironmentId);
      if (
        peer.link.environmentId !== input.backupEnvironmentId ||
        (linkedAt !== undefined && linkedAt !== DateTime.formatIso(peer.link.linkedAt)) ||
        peer.link.access !== "full-access" ||
        peer.capabilities.homeFailover !== true
      )
        return yield* refused();
      const client = yield* HttpApiClient.make(api, { baseUrl: peer.url }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      const result = yield* client.peerLink.homeExchange({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: input,
      });
      if (result.expiresAt)
        yield* links.recordExpiry(peer.link.environmentId, DateTime.makeUnsafe(result.expiresAt));
      return { ...result, linkedAt: DateTime.formatIso(peer.link.linkedAt) };
    },
    (effect) =>
      effect.pipe(
        Effect.interruptible,
        Effect.timeout("8 seconds"),
        Effect.mapError(() => unavailable(disconnected)),
      ),
  );

  const accept: HomeFailover["Service"]["accept"] = (caller, input) =>
    lock(
      Effect.gen(function* () {
        if (!allowed) return yield* refused();
        const response = yield* witness.accept(caller, input);
        return {
          ...response,
          ...(caller.linkExpiresAt ? { expiresAt: DateTime.formatIso(caller.linkExpiresAt) } : {}),
        };
      }),
    );

  const pause = (reason: string) =>
    sql`UPDATE home_failover SET state='paused',reason=${reason} WHERE state!='retired'`.pipe(
      Effect.mapError(storage),
    );
  const retire = Effect.fn("HomeFailover.retire")(function* (
    id: ThreadId,
    backup: HomeFailoverConfigureInput & { role: "primary" },
  ) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(storage));
    yield* sql`INSERT OR IGNORE INTO retired_captain_pairs(environment_id,home_thread_id,thread_id)
      SELECT home_id,thread_id,delivery_thread_id FROM captain_routes
      WHERE home_id=${here} AND thread_id=${id} AND worker_id=${here}
        AND delivery_run_id IS NOT NULL AND delivery_thread_id IS NOT NULL
        AND origin_home_id IS NULL`.pipe(Effect.mapError(storage));
    if (current.home.threadId === id) {
      yield* settings
        .updateSettings({
          home: {
            ...DEFAULT_HOME_SETTINGS,
            backup: { environmentId: backup.backupEnvironmentId, threadId: id },
          },
        })
        .pipe(Effect.mapError(storage));
      yield* threads
        .dispatch({
          type: "queue.hold",
          threadId: id,
          commandId: CommandId.make(`home-retire:${id}`),
        })
        .pipe(Effect.ignore);
      const shell = yield* threads.getThreadShell(id).pipe(Effect.mapError(storage));
      if (shell?.activeRunId)
        yield* threads
          .dispatch({
            type: "run.interrupt",
            threadId: id,
            runId: shell.activeRunId,
            commandId: CommandId.make(`home-retire-run:${shell.activeRunId}`),
            holdQueue: true,
            reason: retired,
          })
          .pipe(Effect.ignore);
    }
    yield* sql`UPDATE home_failover SET state='retired',reason=${retired},preparing=NULL,pending=NULL,pending_key=NULL`.pipe(
      Effect.mapError(storage),
    );
  });
  type Row = NonNullable<Effect.Success<typeof witness.read>>;
  const receipts = (id: ThreadId) =>
    sql<{
      request_key: string;
    }>`SELECT request_key FROM home_failover_receipts WHERE home_thread_id=${id}`.pipe(
      Effect.map((rows) => rows.map((row) => row.request_key)),
      Effect.mapError(storage),
    );
  let lastSnapshot: string | undefined;
  const send = Effect.fn("HomeFailover.send")(
    function* (row: Row, action: HomeExchange["action"], operation?: string, key?: string) {
      const { config, pairing, revision } = row;
      if (config.role !== "primary" || !pairing || row.state === "retired")
        return yield* unavailable(retired);
      const base = {
        primaryEnvironmentId: here,
        backupEnvironmentId: config.backupEnvironmentId,
        homeThreadId: config.homeThreadId,
        pairing,
        revision,
      };
      const next = action === "release" ? undefined : yield* replica.capture(config.homeThreadId);
      const encoded = next ? encodeSnapshot(next) : undefined;
      const keys = action === "sync" && revision === 0 ? yield* receipts(config.homeThreadId) : [];
      if (action === "begin") {
        const saved =
          yield* sql`UPDATE home_failover SET preparing=${operation!},pending_key=${key ?? null}
          WHERE pairing=${pairing} AND revision=${revision} AND preparing IS NULL
          AND pending IS NULL AND dispatching IS NULL RETURNING revision`.pipe(
            Effect.mapError(storage),
          );
        if (!saved.length) return yield* unavailable(ambiguous);
      }
      const result = yield* exchange(
        {
          ...base,
          // Old peers must reject the action rather than silently dropping its keys.
          ...(keys.length ? { action: "seed" as const, receipts: keys } : { action }),
          ...(operation ? { operation } : {}),
          ...(key ? { key } : {}),
          ...(next && (revision === 0 || lastSnapshot !== encoded) ? { replica: next } : {}),
        },
        row.linked_at,
      );
      switch (result.state) {
        case "retired":
          yield* retire(config.homeThreadId, config);
          return yield* unavailable(retired);
        case "released":
          if (action === "release") return;
          return yield* unavailable(
            "Home replication was disarmed. Finish disarming on this host.",
          );
        case "duplicate":
          if (action !== "begin") return yield* refused();
          yield* sql`UPDATE home_failover SET preparing=NULL,pending_key=NULL WHERE preparing=${operation!}`.pipe(
            Effect.mapError(storage),
          );
          return yield* unavailable(duplicate);
        case "conflict":
          lastSnapshot = undefined;
          // A repeated begin can conflict with itself, even during recovery.
          // Keep its original revision until sync proves no reservation remains.
          if (action === "begin" || row.preparing) return yield* unavailable(ambiguous);
          // The reply to a finish may have been lost after the witness committed it.
          if (action === "finish" && result.revision === revision + 1) {
            yield* sql`UPDATE home_failover SET pending=NULL,pending_key=NULL,revision=${result.revision}
              WHERE pending=${operation!}`.pipe(Effect.mapError(storage));
            return;
          }
          yield* sql`UPDATE home_failover SET revision=${result.revision}`.pipe(
            Effect.mapError(storage),
          );
          return yield* unavailable(ambiguous);
        case "accepted":
          if (result.revision !== revision + 1 || action === "release") return yield* refused();
          const deadline = (yield* Clock.currentTimeMillis) + 15_000;
          const accepted =
            yield* sql`UPDATE home_failover SET revision=${result.revision},state='active',
            deadline=${deadline},reason=NULL,dispatching=${action === "begin" ? operation! : null},
            preparing=NULL,pending=NULL,pending_key=${action === "begin" ? (key ?? null) : null}
            WHERE pairing=${pairing} AND dispatching IS NULL
              AND preparing IS ${action === "begin" ? operation! : row.preparing}
              AND pending IS ${action === "finish" ? operation! : null}
            RETURNING revision`.pipe(Effect.mapError(storage));
          if (!accepted.length) return yield* unavailable(ambiguous);
          lastSnapshot = encoded;
          return;
        default:
          return yield* refused();
      }
    },
    (effect) =>
      effect.pipe(
        Effect.tapError((error) =>
          error.message === duplicate ? Effect.void : pause(error.message),
        ),
      ),
  );

  // This marker is cleared durably before invoking the command. Only a matching
  // begin can be finished here. Sync advances the fence past a delayed request.
  const synchronize = Effect.fn("HomeFailover.synchronize")(function* (row: Row) {
    const { config, pairing, preparing, pending_key } = row;
    if (row.dispatching) return yield* unavailable(ambiguous);
    if (!preparing) return yield* send(row, "sync");
    lastSnapshot = undefined;
    if (config.role !== "primary" || !pairing || row.pending) return yield* refused();
    const result = yield* exchange(
      {
        primaryEnvironmentId: here,
        backupEnvironmentId: config.backupEnvironmentId,
        homeThreadId: config.homeThreadId,
        pairing,
        revision: row.revision + 1,
        action: "finish",
        operation: preparing,
        ...(pending_key ? { key: pending_key } : {}),
      },
      row.linked_at,
    );
    if (result.state === "retired") {
      yield* retire(config.homeThreadId, config);
      return yield* unavailable(retired);
    }
    if (result.state !== "accepted" && result.state !== "conflict") return yield* refused();
    return yield* send({ ...row, revision: result.revision }, "sync");
  });

  // A reverse consultation holds the pair lock here, possibly on a peer.
  // Home may already hold ownership while waiting for that same pair.
  const confirm: HomeFailover["Service"]["confirm"] = (id) =>
    ownership
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const row = yield* witness.read;
          if (!row || row.config.homeThreadId !== id) return;
          if (row.pending) return yield* unavailable(ambiguous);
          if (row.config.role === "primary") return yield* synchronize(row);
          if (row.state !== "promoted")
            return yield* unavailable(row.reason ?? "The backup is not active.");
        }),
      )
      .pipe(
        Effect.flatMap((confirmed) =>
          confirmed._tag === "Some"
            ? Effect.void
            : Effect.fail(unavailable("Home is busy. Retry the private consultation.")),
        ),
      );

  const tick = lock(
    Effect.gen(function* () {
      const row = yield* witness.read;
      if (!row || row.state === "waiting" || row.state === "promoted" || row.state === "retired")
        return;
      if (row.config.role === "primary")
        return row.pending
          ? yield* send(row, "finish", row.pending, row.pending_key ?? undefined)
          : yield* synchronize(row);
      if (row.deadline > (yield* Clock.currentTimeMillis) || row.pending || !row.pairing) return;
      // Commit the fence before materializing any state. A restart retries this same import.
      yield* pause("The primary stopped responding. Restoring the last confirmed checkpoint.");
      yield* verifySession(row.config).pipe(Effect.tapError((error) => pause(error.message)));
      yield* replica
        .restore(row.config, row.pairing, yield* witness.replica)
        .pipe(Effect.tapError((error) => pause(error.message)));
      yield* sql`UPDATE home_failover SET state='promoted',reason=NULL`.pipe(
        Effect.mapError(storage),
      );
    }),
  );

  let localCalls = 0;
  const configure: HomeFailover["Service"]["configure"] = (input) =>
    lock(
      Effect.gen(function* () {
        const row = yield* witness.read;
        if (input.role === "off") {
          if (!row) return yield* witness.status;
          const status = yield* witness.status;
          if (!status.canDisable)
            return yield* unavailable(
              status.reason ?? "Disarm on the primary while both hosts are reachable.",
            );
          if (row.config.role === "primary" && row.state !== "retired") {
            yield* send(row, "release");
            const { home } = yield* settings.getSettings.pipe(Effect.mapError(storage));
            yield* settings
              .updateSettings({ home: { ...home, backup: null } })
              .pipe(Effect.mapError(storage));
          }
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                if (row.config.role === "backup" && row.pairing)
                  yield* sql`INSERT INTO home_failover_released(pairing,disposition)
                    VALUES(${row.pairing},${row.state === "promoted" ? "retired" : "released"})`;
                yield* sql`DELETE FROM home_failover`;
              }),
            )
            .pipe(Effect.mapError(storage));
          lastSnapshot = undefined;
          return yield* witness.status;
        }
        if (row) return yield* unavailable("Disarm this Home before changing its backup.");
        if (!isHomeThreadId(input.homeThreadId) || !allowed) return yield* refused();
        const { home } = yield* settings.getSettings.pipe(Effect.mapError(storage));
        const pairing = yield* uuid;
        if (input.role === "offer") {
          if (input.backupEnvironmentId === here || home.threadId !== input.homeThreadId)
            return yield* refused();
          yield* exchange({
            primaryEnvironmentId: here,
            backupEnvironmentId: input.backupEnvironmentId,
            homeThreadId: input.homeThreadId,
            pairing,
            revision: 0,
            action: "offer",
          });
          return yield* witness.status;
        }
        if (localCalls)
          return yield* unavailable(
            "Wait for current Home calls to complete before arming failover.",
          );
        let linkedAt: string | null = null;
        if (input.role === "backup") {
          if (
            !(yield* witness.status).offers.some(
              (offer) =>
                offer.sessionId === input.sessionId &&
                offer.primaryEnvironmentId === input.primaryEnvironmentId &&
                offer.homeThreadId === input.homeThreadId,
            )
          )
            return yield* refused();
          if (
            input.primaryEnvironmentId === here ||
            home.threadId !== null ||
            (yield* threads.getThreadShell(input.homeThreadId).pipe(Effect.mapError(storage))) !==
              null
          )
            return yield* unavailable(
              "Use a separate backup with Home off and no existing copy of this thread.",
            );
          yield* verifySession(input);
        } else {
          if (input.backupEnvironmentId === here || home.threadId !== input.homeThreadId)
            return yield* refused();
          const result = yield* exchange({
            primaryEnvironmentId: here,
            backupEnvironmentId: input.backupEnvironmentId,
            homeThreadId: input.homeThreadId,
            pairing,
            revision: 0,
            action: "check",
          });
          if (result.state !== "ready") return yield* refused();
          if (!result.acceptsReceipts && (yield* receipts(input.homeThreadId)).length)
            return yield* unavailable(
              "Update the backup before sharing this Home's request history.",
            );
          linkedAt = result.linkedAt;
          yield* replica.capture(input.homeThreadId);
        }
        yield* sql`INSERT INTO home_failover(singleton,config,linked_at,pairing,state) VALUES(1,${encodeConfig(input)},${linkedAt},
      ${input.role === "primary" ? pairing : null},${input.role === "primary" ? "paused" : "waiting"})`.pipe(
          Effect.mapError(storage),
        );
        yield* Queue.offer(wake, undefined);
        if (input.role === "primary") {
          yield* settings
            .updateSettings({
              home: {
                ...home,
                backup: { environmentId: input.backupEnvironmentId, threadId: input.homeThreadId },
              },
            })
            .pipe(Effect.mapError(storage));
          yield* send((yield* witness.read)!, "sync");
        }
        return yield* witness.status;
      }),
    );

  // Promotion changes the sender environment used for worker command IDs.
  // The prior witness's reservations outlive disarming and any new pairing.
  // Only the original sender can recover an unconfirmed task. Routing enforces the
  // pinned destination and the worker deduplicates its stable command ID.
  const reservationKey = Effect.fn("HomeFailover.reservationKey")(function* (
    id: ThreadId,
    key: string | undefined,
    options?: GuardOptions,
  ) {
    if (!key) return key;
    const [claimed] = yield* sql<{
      local_target: string | null;
      local_attempts: number;
    }>`SELECT local_target,local_attempts FROM home_failover_receipts
      WHERE home_thread_id=${id} AND request_key=${key}`.pipe(Effect.mapError(storage));
    if (!claimed) return key;
    // Only the original sender can replay a stable send or launch on its pinned worker.
    if (
      claimed.local_attempts > 0 &&
      options?.retryTarget &&
      claimed.local_target === options.retryTarget
    )
      return undefined;
    const taskId = options?.captainTaskId;
    if (taskId && key === encodeActivity(["t3_captain", taskId])) {
      const [pinned] = yield* sql`SELECT 1 FROM captain_routes WHERE home_id=${here}
        AND thread_id=${id} AND request_id=${taskId} AND origin_home_id IS NULL
        AND delivery_run_id IS NULL`.pipe(Effect.mapError(storage));
      if (pinned) return undefined;
    }
    return yield* unavailable(duplicate);
  });

  const attemptFor = (options?: GuardOptions): CaptainRouting.Attempt | undefined =>
    options?.captainCall || options?.pendingResponse ? { started: false } : undefined;

  // Another attempt must not start using a new pin while its creator can still release it.
  const localCaptains = yield* KeyedLock.make<string>();
  const localGuard = Effect.fn("HomeFailover.localGuard")(
    function* <A, E, R>(
      id: ThreadId,
      key: string | undefined,
      effect: Effect.Effect<A, E, R>,
      options?: GuardOptions,
    ) {
      if (!key) return yield* effect;
      if (!(yield* witness.claimLocal(id, key, options?.retryTarget)))
        return yield* unavailable(duplicate);
      const attempt = attemptFor(options);
      if (!attempt) return yield* effect;
      return yield* effect.pipe(
        Effect.provideService(CaptainRouting.attempt, attempt),
        Effect.onError(() =>
          attempt.started
            ? Effect.void
            : witness.unclaimLocal(id, key, attempt.newPin).pipe(Effect.asVoid, Effect.orDie),
        ),
      );
    },
    (invoke, id, key, _effect, options) =>
      key && options?.captainCall
        ? localCaptains.withLock(encodeActivity([id, key]), invoke)
        : invoke,
  );

  const guarded: HomeFailover["Service"]["guard"] = (id, key, effect, options) =>
    lock(
      Effect.gen(function* () {
        let row = yield* witness.read;
        if (!row || row.config.homeThreadId !== id)
          return yield* localGuard(id, key, effect, options);
        if (row.config.role === "primary") {
          if (row.pending || row.dispatching) return yield* unavailable(ambiguous);
          if (row.preparing || row.revision === 0) {
            yield* synchronize(row);
            row = (yield* witness.read)!;
          }
        }
        const reservation = yield* reservationKey(id, key, options);
        if (key === "")
          return yield* unavailable(
            "Shared Home dispatch needs a stable clientRequestId. Supply one and retry.",
          );
        const attempt = attemptFor(options);
        const invoke = effect.pipe(Effect.provideService(CaptainRouting.attempt, attempt));
        if (row.config.role === "backup") {
          if (row.state !== "promoted")
            return yield* unavailable(row.reason ?? "The backup is not active.");
          if (
            reservation &&
            !(yield* options?.captainTaskId || options?.retryTarget
              ? witness.claimLocal(id, reservation, options.retryTarget)
              : witness.claim(id, reservation))
          )
            return yield* unavailable(duplicate);
          return yield* invoke.pipe(
            Effect.onError(() =>
              attempt && !attempt.started && reservation
                ? witness
                    .releasePin(id, attempt.newPin)
                    .pipe(
                      Effect.andThen(witness.unclaim(id, reservation)),
                      Effect.asVoid,
                      Effect.orDie,
                    )
                : Effect.void,
            ),
          );
        }
        const operation = yield* uuid;
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* send(row, "begin", operation, reservation);
            const result = yield* Effect.exit(restore(invoke));
            if (
              result._tag === "Failure" &&
              !attempt &&
              !options?.retryTarget &&
              result.cause.reasons.some((reason) => reason._tag !== "Fail")
            ) {
              yield* pause(ambiguous);
              return yield* Effect.failCause(result.cause);
            }
            // Cancellation before dispatch is a refusal. After dispatch retain the
            // worker pin and the witness claim even if the caller stopped listening.
            const releaseKey =
              result._tag === "Failure" && attempt && !attempt.started ? reservation : undefined;
            if (releaseKey) yield* witness.releasePin(id, attempt?.newPin);
            else if (reservation) yield* witness.claimLocal(id, reservation, options?.retryTarget);
            const recorded =
              yield* sql`UPDATE home_failover SET dispatching=NULL,pending=${operation},
          pending_key=${releaseKey ?? null} WHERE dispatching=${operation} RETURNING revision`.pipe(
                Effect.mapError(storage),
              );
            if (!recorded.length) return yield* unavailable(ambiguous);
            yield* restore(
              send({ ...row, revision: row.revision + 1 }, "finish", operation, releaseKey),
            );
            return yield* result;
          }),
        );
      }),
    );

  const guard: HomeFailover["Service"]["guard"] = (id, key, effect, options) =>
    Effect.acquireUseRelease(
      lock(
        Effect.map(witness.read, (row) => {
          if (row) return false;
          localCalls++;
          return true;
        }),
      ),
      (local) =>
        Effect.gen(function* () {
          const invoke = local ? localGuard : guarded;
          if (!key || !options?.launchHost || options.launchHost === here)
            return yield* invoke(id, key, effect, options);
          // Remote launch IDs depend on the peer's authenticated link session.
          const peer = yield* links.get(options.launchHost).pipe(Effect.mapError(storage));
          if (Option.isNone(peer)) return yield* refused();
          const linkedAt = DateTime.formatIso(peer.value.linkedAt);
          return yield* invoke(
            id,
            key,
            effect.pipe(Effect.provideService(PeerMcpClient.expectedLaunchLink, linkedAt)),
            {
              ...options,
              retryTarget: encodeActivity([options.retryTarget, linkedAt]),
            },
          );
        }),
      (local) =>
        Effect.sync(() => {
          if (local) localCalls--;
        }),
    );

  const start = Effect.gen(function* () {
    if (!(yield* witness.read)) return yield* Queue.take(wake);
    yield* tick.pipe(Effect.ignore);
    yield* Effect.sleep("5 seconds");
  }).pipe(
    Effect.catch(() => Effect.sleep("5 seconds")),
    Effect.forever,
    Effect.forkScoped,
    Effect.asVoid,
  );
  return HomeFailover.of({
    status: witness.status,
    confirm,
    standalone,
    configure,
    accept,
    guard,
    tick,
    start,
  });
});

export const layer = Layer.effect(HomeFailover, make);
