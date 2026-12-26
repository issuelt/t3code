import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB connection catalog", () => {
  it.effect("pins saved from two tabs at once both survive", () =>
    Effect.gen(function* () {
      const openTab = Effect.map(Layer.build(ConnectionStorage.layer), (context) =>
        Effect.provide(context),
      );
      const first = yield* openTab;
      const second = yield* openTab;
      const pin = (environmentId: EnvironmentId) =>
        Effect.gen(function* () {
          yield* (yield* Persistence.ConnectionRegistrationStore).setPinned(environmentId, true);
        });
      const a = EnvironmentId.make("pin-first-tab");
      const b = EnvironmentId.make("pin-second-tab");

      yield* Effect.all([pin(a).pipe(first), pin(b).pipe(second)], { concurrency: "unbounded" });

      const reload = yield* openTab;
      const pinned = yield* Effect.gen(function* () {
        return yield* (yield* Persistence.ConnectionTargetStore).listPinned;
      }).pipe(reload);
      expect(pinned.toSorted()).toEqual([a, b]);
    }).pipe(Effect.scoped),
  );
});

describe("IndexedDB shell cache", () => {
  const open = Effect.map(Layer.build(ConnectionStorage.layer), (context) =>
    Context.get(context, Persistence.EnvironmentCacheStore),
  );
  const threads = Array.from({ length: 12 }, (_, index) => ({
    ...v2ThreadShell,
    id: ThreadId.make(`shell-${index}`),
  }));
  const initial = { ...v2ShellSnapshot, eventLogId: "history", threads };
  const origin = {
    serverVersion: "1.0.0",
    databaseMigration: 160,
    omitIdleSubagents: true,
    omitOlderSettled: true,
    snapshotAt: 1_000,
  };

  it.effect(
    "restarts with all saved changes and the matching replay cursor after an interrupted save",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("shell-restart");
        const cache = yield* open;
        yield* cache.saveShell(environmentId, initial, origin);
        const first = threads.with(1, { ...threads[1]!, title: "Renamed" });
        yield* cache.saveShell(
          environmentId,
          { ...initial, threads: first, snapshotSequence: 5 },
          origin,
        );
        const latest = {
          ...initial,
          threads: first.with(3, { ...threads[3]!, itemCount: 20 }),
          snapshotSequence: 10,
        };
        yield* cache.saveShell(environmentId, latest, origin);
        const reload = Effect.flatMap(open, (store) => store.loadShell(environmentId)).pipe(
          Effect.scoped,
        );
        expect(Option.getOrThrow(yield* reload)).toMatchObject({ ...latest, origin });

        const restored = {
          ...initial,
          threads: threads.slice(4),
          eventLogId: "restored",
          snapshotSequence: 2,
        };
        // Interrupt both an incremental save and a replacement that deletes the old records.
        for (const pending of [{ ...initial, snapshotSequence: 11 }, restored]) {
          const put = IDBObjectStore.prototype.put;
          using _abort = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (
            this: IDBObjectStore,
            value,
            key,
          ) {
            const request = put.call(this, value, key);
            this.transaction.abort();
            return request;
          });
          yield* cache.saveShell(environmentId, pending).pipe(Effect.flip);
          expect(Option.getOrThrow(yield* reload)).toMatchObject({ ...latest, origin });
        }
        yield* cache.saveShell(environmentId, restored);
        const reloaded = Option.getOrThrow(yield* reload);
        expect(reloaded).toMatchObject(restored);
        expect(reloaded.origin).toBeUndefined();
        yield* cache.clear(environmentId);
        expect(yield* reload).toEqual(Option.none());
      }).pipe(Effect.scoped),
  );

  it.effect("never applies one tab's changes to another tab's thread list", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("shell-tabs");
      const first = yield* open;
      const second = yield* open;
      yield* first.saveShell(environmentId, initial);
      yield* second.saveShell(environmentId, {
        ...initial,
        threads: threads.toReversed(),
        eventLogId: "other",
      });
      const next = {
        ...initial,
        threads: threads.with(1, { ...threads[1]!, title: "Updated" }),
        snapshotSequence: 2,
      };
      yield* first.saveShell(environmentId, next);
      expect(Option.getOrThrow(yield* second.loadShell(environmentId))).toMatchObject(next);
      yield* first.clear(environmentId);
    }).pipe(Effect.scoped),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
