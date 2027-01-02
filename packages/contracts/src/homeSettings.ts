import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";

export const HomeWatchReason = Schema.Literals(["launched", "requested"]);
export type HomeWatchReason = typeof HomeWatchReason.Type;

export const HomeWatch = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  reason: HomeWatchReason,
});
export type HomeWatch = typeof HomeWatch.Type;

/** Evidence about this environment's current Home only. It grants no access to another host. */
export const HomeOwnership = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  established: Schema.Boolean,
  explicit: Schema.optionalKey(Schema.Boolean),
  technicalThreadId: Schema.NullOr(ThreadId),
  technicalDelivery: Schema.optionalKey(Schema.Boolean),
});
export type HomeOwnership = typeof HomeOwnership.Type;

/**
 * Home's state on the hub. It lives in server settings so every client sees
 * it with the settings it already streams, but clients cannot patch it: only
 * the Home RPCs and Home's own tools change it.
 */
export const HomeSettings = Schema.Struct({
  /** The current Home thread. Null when Home is off. */
  threadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  ownership: Schema.optionalKey(HomeOwnership),
  /** Phone clients follow a promotion only when the two hosts agree on the same Home. */
  backup: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  ),
  promotedFrom: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  /** Wake Home for every thread in the fleet, not only watched ones. */
  watchAll: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  watches: Schema.Array(HomeWatch).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type HomeSettings = typeof HomeSettings.Type;

export const DEFAULT_HOME_SETTINGS: HomeSettings = { threadId: null, watchAll: false, watches: [] };
