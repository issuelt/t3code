import { HomeUnavailableError } from "@t3tools/contracts/home";
import {
  HomeFailoverConfigureInput,
  HomeReplica,
  type HomeExchange,
  type HomeExchangeResult,
  type HomeFailoverStatus,
} from "@t3tools/contracts/homeFailover";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { encodeActivity } from "./homeDelivery.ts";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

interface Row {
  readonly config: string;
  readonly linked_at: string | null;
  readonly state: HomeFailoverStatus["state"];
  readonly revision: number;
  readonly pairing: string | null;
  readonly preparing: string | null;
  readonly dispatching: string | null;
  readonly pending: string | null;
  readonly pending_key: string | null;
  readonly deadline: number;
  readonly reason: string | null;
}

export const unavailable = (message: string) => new HomeUnavailableError({ message });
export const storage = () => unavailable("Home ownership could not be verified in local storage.");
export const ambiguous =
  "Home paused because the previous dispatch has no confirmed outcome. Reconnect the original servers with their current databases and peer link. Check the job or approval on the worker. Do not retry or force takeover. Other threads remain available.";
export const refused = () => unavailable("This link is not authorized for this Home and backup.");
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(HomeFailoverConfigureInput));
const decodeReplica = Schema.decodeUnknownEffect(Schema.fromJsonString(HomeReplica));
const encodeReplica = Schema.encodeSync(Schema.fromJsonString(HomeReplica));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const here = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const offers = new Map<
    string,
    { expires: number; offer: HomeFailoverStatus["offers"][number] }
  >();
  const read = Effect.gen(function* () {
    const [row] =
      yield* sql<Row>`SELECT config,linked_at,state,revision,pairing,preparing,dispatching,pending,pending_key,deadline,reason FROM home_failover`;
    if (!row) return null;
    const config = yield* decodeConfig(row.config);
    if (config.role === "off" || config.role === "offer") return yield* storage();
    return { ...row, config };
  }).pipe(Effect.mapError(storage));
  const replica = Effect.gen(function* () {
    const [row] = yield* sql<{ replica: string }>`SELECT replica FROM home_failover`;
    return yield* decodeReplica(row?.replica);
  }).pipe(Effect.mapError(storage));
  const status = Effect.gen(function* (): Effect.fn.Return<
    HomeFailoverStatus,
    HomeUnavailableError
  > {
    const row = yield* read;
    if (!row) {
      const now = yield* Clock.currentTimeMillis;
      for (const [key, item] of offers) if (item.expires <= now) offers.delete(key);
      return {
        role: "off",
        state: "off",
        revision: 0,
        canDisable: true,
        offers: Array.from(offers.values(), (item) => item.offer),
      };
    }
    const { config, state, revision, reason, pending } = row;
    const stuck = pending !== null || row.preparing !== null || row.dispatching !== null;
    const detail =
      row.dispatching || (pending && config.role === "backup")
        ? ambiguous
        : row.preparing
          ? "Home has not issued the command. Reconnect the original pair to clear its reservation."
          : pending
            ? "Reconnect the original pair. Home will confirm the recorded outcome without repeating the command."
            : reason;
    return {
      offers: [],
      role: config.role,
      state: stuck ? "paused" : state,
      revision,
      homeThreadId: config.homeThreadId,
      peerEnvironmentId:
        config.role === "backup" ? config.primaryEnvironmentId : config.backupEnvironmentId,
      canDisable:
        !stuck && (config.role === "primary" || state === "waiting" || state === "promoted"),
      ...(detail ? { reason: detail } : {}),
    };
  });
  const claim = (id: string, key: string) =>
    sql`INSERT INTO home_failover_receipts(home_thread_id,request_key)
    VALUES (${id},${key}) ON CONFLICT DO NOTHING RETURNING request_key`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storage),
    );

  // Standalone retries can overlap. A refused attempt removes only its own
  // claim. Zero denotes a witness receipt that the local sender cannot replay.
  const claimLocal = (id: string, key: string, target?: string) =>
    sql`INSERT INTO home_failover_receipts(home_thread_id,request_key,local_attempts,local_target)
      VALUES (${id},${key},1,${target ?? null}) ON CONFLICT DO UPDATE SET local_attempts=local_attempts+1
      WHERE local_attempts>0 AND local_target IS excluded.local_target RETURNING request_key`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storage),
    );
  const releasePin = (id: string, newPin: string | undefined) =>
    newPin === undefined
      ? Effect.void
      : sql`DELETE FROM captain_routes WHERE home_id=${here} AND thread_id=${id}
        AND request_id=${newPin} AND delivery_run_id IS NULL AND origin_home_id IS NULL`.pipe(
          Effect.mapError(storage),
        );
  const unclaimLocal = Effect.fn("HomeWitness.unclaimLocal")(
    function* (id: string, key: string, newPin: string | undefined) {
      const removed = yield* sql`DELETE FROM home_failover_receipts WHERE home_thread_id=${id}
      AND request_key=${key} AND local_attempts=1 RETURNING request_key`;
      if (removed.length) return yield* releasePin(id, newPin);
      yield* sql`UPDATE home_failover_receipts SET local_attempts=local_attempts-1
      WHERE home_thread_id=${id} AND request_key=${key} AND local_attempts>1`;
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.mapError(storage)),
  );

  const unclaim = (id: string, key: string) =>
    sql`DELETE FROM home_failover_receipts
    WHERE home_thread_id=${id} AND request_key=${key}`.pipe(Effect.mapError(storage));

  // The backup is the only writer of the fence. Time permits takeover only between
  // operations. An unacknowledged begin survives both clocks jumping and either host crashing.
  const accept = Effect.fn("HomeWitness.accept")(
    function* (
      caller: EnvironmentAuth.McpClientSession,
      input: HomeExchange,
    ): Effect.fn.Return<HomeExchangeResult, HomeUnavailableError> {
      if (!caller.peerLink || caller.access !== "full-access" || input.backupEnvironmentId !== here)
        return yield* refused();
      const row = yield* read;
      const { pairing, action, homeThreadId: id, operation, replica: next, key } = input;
      if (action === "offer") {
        if (row || input.primaryEnvironmentId === here || next) return yield* refused();
        offers.set(caller.sessionId, {
          expires: (yield* Clock.currentTimeMillis) + 600_000,
          offer: {
            sessionId: caller.sessionId,
            label: caller.label,
            primaryEnvironmentId: input.primaryEnvironmentId,
            homeThreadId: id,
          },
        });
        return { state: "ready", revision: 0 };
      }
      const [ended] = yield* sql<{
        disposition: "released" | "retired";
      }>`SELECT disposition FROM home_failover_released WHERE pairing=${pairing}`.pipe(
        Effect.mapError(storage),
      );
      if (ended) {
        return { state: ended.disposition, revision: 0 };
      }
      if (
        !row ||
        row.config.role !== "backup" ||
        row.config.sessionId !== caller.sessionId ||
        row.config.primaryEnvironmentId !== input.primaryEnvironmentId ||
        row.config.homeThreadId !== id
      )
        return yield* refused();
      // Bind before the first checkpoint. A canceled invitation must still be
      // able to reject delayed snapshots and acknowledge release after restart.
      if (action === "check" && row.state === "waiting") {
        if (row.pairing && row.pairing !== pairing)
          yield* sql`INSERT INTO home_failover_released(pairing,disposition) VALUES(${row.pairing},'released')`.pipe(
            Effect.mapError(storage),
          );
        yield* sql`UPDATE home_failover SET pairing=${pairing}`.pipe(Effect.mapError(storage));
        return { state: "ready", revision: 0, acceptsReceipts: true };
      }
      if (row.pairing !== pairing) return yield* refused();
      const { revision, pending } = row;
      if (row.state === "promoted" || row.state === "paused") return { state: "retired", revision };
      if (action === "check") return { state: "ready", revision, acceptsReceipts: true };
      if (
        input.revision !== revision ||
        (pending !== null && (action !== "finish" || pending !== operation)) ||
        (action === "finish" && (!operation || pending !== operation))
      )
        return { state: "conflict", revision };
      if (action === "release") {
        yield* sql`INSERT INTO home_failover_released(pairing,disposition) VALUES(${pairing},'released')`.pipe(
          Effect.mapError(storage),
        );
        yield* sql`DELETE FROM home_failover`.pipe(Effect.mapError(storage));
        return { state: "released", revision };
      }
      if (
        (next && next.home.threadId !== id) ||
        (row.state === "waiting" && (!next || (action !== "sync" && action !== "seed"))) ||
        (action === "begin" && !operation)
      )
        return yield* refused();
      if (action === "seed") {
        if (revision !== 0 || !next || !input.receipts) return yield* refused();
        yield* sql`INSERT INTO home_failover_receipts(home_thread_id,request_key)
          SELECT ${id},value FROM json_each(${encodeActivity(input.receipts)}) WHERE true
          ON CONFLICT DO UPDATE SET local_attempts=0,local_target=NULL`.pipe(
          Effect.mapError(storage),
        );
      }
      if (action === "begin" && key && !(yield* claim(id, key)))
        return { state: "duplicate", revision };
      if (action === "finish" && key) {
        if (row.pending_key !== key) return yield* refused();
        yield* unclaim(id, key);
      }
      const deadline = (yield* Clock.currentTimeMillis) + 30_000;
      yield* sql`UPDATE home_failover SET pairing=${pairing},revision=revision+1,state='standby',
      pending=${action === "begin" ? operation! : null},pending_key=${action === "begin" ? (key ?? null) : null},deadline=${deadline},reason=NULL,
      replica=coalesce(${next ? encodeReplica(next) : null},replica)`.pipe(
        Effect.mapError(storage),
      );
      return { state: "accepted", revision: revision + 1 };
    },
    (effect) =>
      sql
        .withTransaction(effect)
        .pipe(Effect.catchTags({ SqlError: () => Effect.fail(storage()) })),
  );
  return { read, replica, status, claim, unclaim, claimLocal, unclaimLocal, releasePin, accept };
});
