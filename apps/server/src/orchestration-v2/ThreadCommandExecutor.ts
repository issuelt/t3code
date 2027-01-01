import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

export class ThreadCommandExecutor extends Context.Service<
  ThreadCommandExecutor,
  KeyedLock.KeyedLock<ThreadId> & {
    /** Under the thread lock, finish recording an accepted prompt before reusing its queue. */
    readonly pendingJoinedSteers: Map<ThreadId, Effect.Effect<void, unknown>>;
    /** Queue entries committed to a starting turn until the adapter accepts or refuses it. */
    readonly reservedSteers: Set<RunId>;
    /** An interrupt can time out while the provider can still report a dropped prompt. */
    readonly joinedPrompts: Map<RunId, Deferred.Deferred<void>>;
    /**
     * One thread deletion plans and commits at a time: each decides what its deleted fork
     * sources keep for the forks still alive. A fork takes it too, as it can add to what is kept.
     * Take it before any thread lock.
     */
    readonly withDeletionLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /**
     * Removing a project and delegating into it from another project exclude each other, so no
     * child lands between removal's snapshot and its commit. Take it before any other lock here.
     */
    readonly withProjectLock: KeyedLock.KeyedLock<ProjectId>["withLock"];
  }
>()("t3/orchestration-v2/ThreadCommandExecutor") {}

export const make = Effect.gen(function* () {
  const deletion = yield* Semaphore.make(1);
  const projects = yield* KeyedLock.make<ProjectId>();
  return ThreadCommandExecutor.of({
    ...(yield* KeyedLock.make<ThreadId>()),
    pendingJoinedSteers: new Map(),
    reservedSteers: new Set(),
    joinedPrompts: new Map(),
    withDeletionLock: Effect.fn("ThreadCommandExecutor.withDeletionLock")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* deletion.withPermit(effect);
    }),
    withProjectLock: projects.withLock,
  });
});

export const layer = Layer.effect(ThreadCommandExecutor, make);
