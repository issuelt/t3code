import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { HtmlPreviewTheme } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

type CallSession = {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly providerSessionId: ProviderSessionId;
};

export class ThreadViewers extends Context.Service<
  ThreadViewers,
  {
    /** Counts a client viewing `threadId` until the enclosing scope closes. */
    readonly view: (threadId: string) => Effect.Effect<void, never, Scope.Scope>;
    readonly call: (
      threadId: string,
      session?: CallSession,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly isCalling: (threadId: string) => boolean;
    readonly callSession: (
      threadId: string,
      modelSelection: ModelSelection,
      mode: RuntimeMode,
    ) => ProviderSessionId | undefined;
    readonly whenViewed: (threadId: string) => Effect.Effect<void>;
    readonly isViewed: (threadId: string) => boolean;
    readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
    readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
  }
>()("t3/orchestration-v2/ThreadViewers") {}

export const layer = Layer.sync(ThreadViewers, () => {
  const viewers = new Map<string, number>();
  const calls = new Map<string, Set<{ session: CallSession | undefined }>>();
  const waiting = new Map<string, Set<() => void>>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();
  return ThreadViewers.of({
    view: Effect.fn("ThreadViewers.view")(function* (threadId: string) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          viewers.set(threadId, (viewers.get(threadId) ?? 0) + 1);
          const listeners = waiting.get(threadId);
          if (listeners) {
            waiting.delete(threadId);
            for (const wake of listeners) wake();
          }
        }),
        () =>
          Effect.sync(() => {
            const remaining = (viewers.get(threadId) ?? 1) - 1;
            if (remaining > 0) viewers.set(threadId, remaining);
            else viewers.delete(threadId);
          }),
      );
    }),
    call: Effect.fn("ThreadViewers.call")((id, session) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const active = calls.get(id) ?? new Set();
          const subscription = { session };
          active.add(subscription);
          calls.set(id, active);
          return subscription;
        }),
        (subscription) =>
          Effect.sync(() => {
            const active = calls.get(id);
            active?.delete(subscription);
            if (!active?.size) calls.delete(id);
          }),
      ).pipe(Effect.asVoid),
    ),
    isCalling: (id) => calls.has(id),
    callSession: (id, model, mode) => {
      for (const { session } of calls.get(id) ?? []) {
        if (session?.runtimeMode === mode && modelSelectionsEqual(session.modelSelection, model))
          return session.providerSessionId;
      }
      return undefined;
    },
    whenViewed: Effect.fn("ThreadViewers.whenViewed")((threadId) =>
      Effect.callback<void>((resume) => {
        if (viewers.has(threadId)) return resume(Effect.void);
        const listeners = waiting.get(threadId) ?? new Set<() => void>();
        waiting.set(threadId, listeners);
        const wake = () => resume(Effect.void);
        listeners.add(wake);
        return Effect.sync(() => {
          listeners.delete(wake);
          if (listeners.size === 0 && waiting.get(threadId) === listeners) waiting.delete(threadId);
        });
      }),
    ),
    isViewed: (threadId) => viewers.has(threadId),
    previewTheme: (threadId) => [...(previewThemes.get(threadId) ?? [])].at(-1),
    // Once a viewer leaves, use the previous viewer's palette without persisting device settings.
    watchPreviewTheme: (threadId, theme) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.sync(() => {
            const active = previewThemes.get(threadId) ?? new Set<HtmlPreviewTheme>();
            const entry = { ...theme };
            active.add(entry);
            previewThemes.set(threadId, active);
            return { active, entry };
          }),
          ({ active, entry }) =>
            Effect.sync(() => {
              active.delete(entry);
              if (active.size === 0) previewThemes.delete(threadId);
            }),
        ).pipe(Effect.as(Stream.succeed(true as const).pipe(Stream.concat(Stream.never)))),
      ),
  });
});
