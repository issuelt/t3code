import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import { ThreadViewers } from "./ThreadViewers.ts";

export const makeVoiceCall = Effect.gen(function* () {
  const ids = yield* IdAllocator.IdAllocatorV2.pipe(Effect.provide(IdAllocator.layer));
  const threads = yield* ThreadManagementService;
  const viewers = yield* ThreadViewers;
  const adapters = yield* ProviderAdapterRegistryV2;
  const policies = yield* RuntimePolicyV2;
  const sessions = yield* ProviderSessionManagerV2;

  const prepare = Effect.fn("VoiceCall.prepare")(function* (input: {
    threadId: ThreadId;
    modelSelection: ModelSelection;
  }) {
    const { thread, providerThreads } = yield* threads.getThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    if (thread.deletedAt || thread.archivedAt) return;
    const { modelSelection } = input;
    const providerInstanceId = modelSelection.instanceId;
    if (
      !(yield* threads.isProviderInstanceEnabledForProject({
        projectId: thread.projectId,
        instanceId: providerInstanceId,
      }))
    )
      return;
    const adapter = yield* adapters.get(providerInstanceId);
    const shared = (yield* adapter.getCapabilities()).sessions
      .supportsMultipleProviderThreadsPerSession;
    // A cold resume may need the native history and credentials resolved by turn admission.
    // Keep an existing conversation alive without opening a blank replacement.
    if (
      !shared &&
      providerThreads.some(
        (owner) => owner.ownerNodeId === null && owner.providerInstanceId === providerInstanceId,
      )
    ) {
      yield* viewers.call(thread.id);
      if (adapter.preload) yield* adapter.preload;
      return;
    }
    const runtimePolicy = yield* policies.resolve({ thread, modelSelection });
    const providerSessionId = shared
      ? ids.derive.providerSession({ providerInstanceId })
      : (viewers.callSession(thread.id, modelSelection, thread.runtimeMode) ??
        (yield* ids.allocate.providerSession({ providerInstanceId, threadId: thread.id })));
    if (!shared) {
      // Registered before the subscription so it runs after this caller leaves. A
      // committed turn may own the session before the adapter starts executing it.
      yield* Effect.addFinalizer(() =>
        sessions
          .releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [],
            throughRunOrdinal: 0,
            reason: "manual_shutdown",
            keepIf: threads.getThreadRecords(thread.id, ["providerThreads"]).pipe(
              Effect.map(
                ({ providerThreads }) =>
                  viewers.callSession(thread.id, modelSelection, thread.runtimeMode) ===
                    providerSessionId ||
                  providerThreads.some((owner) => owner.providerSessionId === providerSessionId),
              ),
              Effect.orElseSucceed(() => true),
            ),
          })
          .pipe(Effect.ignore),
      );
    }
    yield* viewers.call(
      thread.id,
      shared
        ? undefined
        : {
            modelSelection,
            runtimeMode: thread.runtimeMode,
            providerSessionId,
          },
    );
    yield* sessions
      .open({
        threadId: thread.id,
        providerSessionId,
        modelSelection,
        runtimePolicy,
        expectedDriver: adapter.driver,
        initialTurnAllowsPromptSuggestions: false,
      })
      .pipe(Effect.scoped);
  });
  return (input: Parameters<typeof prepare>[0]) =>
    Stream.unwrap(
      prepare(input).pipe(
        Effect.ignore,
        Effect.as(Stream.succeed(true as const).pipe(Stream.concat(Stream.never))),
      ),
    );
});
