import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("replays stored events in order across catch-up pages", () =>
  Effect.gen(function* () {
    const store = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerInstanceId = ProviderInstanceId.make("codex");
    const total = 2 * 256 + 1;
    yield* store.append({
      events: Array.from({ length: total }, (_, index) => {
        const id = ThreadId.make(`paged-${index}`);
        return {
          id: EventId.make(`paged-created-${index}`),
          type: "thread.created" as const,
          threadId: id,
          occurredAt: now,
          payload: {
            id,
            projectId: ProjectId.make("project"),
            title: `Paged ${index}`,
            createdBy: "user" as const,
            creationSource: "web" as const,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            lastVisitedAt: null,
          },
        };
      }),
    });
    const afterSequence = 10;
    const replayed = yield* sink
      .stream({ afterSequence })
      .pipe(Stream.take(total - afterSequence), Stream.runCollect);
    assert.deepStrictEqual(
      Array.from(replayed, (stored) => stored.sequence),
      Array.from({ length: total - afterSequence }, (_, index) => afterSequence + index + 1),
    );
  }).pipe(Effect.provide(layer)),
);
