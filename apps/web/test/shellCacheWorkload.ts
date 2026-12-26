import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import * as Storage from "../src/connection/storage.ts";

const environmentId = EnvironmentId.make("shell-benchmark");
const origin = {
  serverVersion: "1.0.0",
  databaseMigration: 160,
  omitIdleSubagents: true,
  omitOlderSettled: true,
  snapshotAt: Date.UTC(2026, 0, 1),
};
const areas = ["search", "export", "navigation", "sync", "preview"];
const verbs = ["Improve", "Test", "Review", "Document"];
function row(index: number, second: number): OrchestrationV2ThreadShell {
  const id = ThreadId.make(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
  const area = areas[index % areas.length]!;
  const initialTime = DateTime.makeUnsafe(origin.snapshotAt - index);
  const updatedAt = DateTime.add(initialTime, { seconds: second });
  const run = RunId.make(`run-${id}`);
  return {
    ...v2ThreadShell,
    id,
    title: `${verbs[index % verbs.length]} ${area} when offline in workspace ${index}`,
    branch: `feature/${area}-${index}`,
    worktreePath: `/workspace/project/${area}-${index}`,
    lineage: { ...v2ThreadShell.lineage, rootThreadId: id },
    latestRunId: run,
    activeRunId: second ? run : null,
    status: second ? "running" : "idle",
    createdAt: DateTime.subtract(initialTime, { hours: 1 }),
    updatedAt,
    itemCount: 20 + index + second,
    visibleItemCount: 10 + index + second,
    latestUserMessageAt: DateTime.subtract(initialTime, { minutes: 5 }),
    latestVisibleMessage: {
      id: MessageId.make(`message-${id}`),
      role: "assistant",
      text: `Verified ${area} with a disconnected workspace. Checked ${index + second} records and queued the remaining updates for the next connection.`,
      updatedAt,
    },
  };
}

export const run = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const threads = Array.from({ length: 500 }, (_, index) => row(index, 0));
      const initial = { ...v2ShellSnapshot, threads, eventLogId: "history" };
      let snapshot = initial;
      yield* cache.saveShell(environmentId, snapshot, origin);

      const writes: string[] = [];
      const encoder = new TextEncoder();
      const put = IDBObjectStore.prototype.put;
      let putMs = 0;
      IDBObjectStore.prototype.put = function (value, key) {
        const start = performance.now();
        const request = put.call(this, value, key);
        putMs += performance.now() - start;
        if (typeof value !== "string") throw new Error("Expected JSON text");
        writes.push(value);
        return request;
      };
      const saves = [];
      // Replay one warm minute at runCachePersistence's 10 s cadence without sleeping.
      for (let second = 1; second <= 60; second++) {
        const next = snapshot.threads.slice();
        for (let agent = 0; agent < 12; agent++) {
          const index = agent * 41;
          next[index] = row(index, second);
        }
        snapshot = { ...initial, threads: next, snapshotSequence: second * 12 };
        if (second % 10 !== 0) continue;
        writes.length = 0;
        putMs = 0;
        yield* Effect.promise(() => scheduler.yield());
        performance.mark("shell-start");
        yield* cache.saveShell(environmentId, snapshot, origin);
        performance.mark("shell-end");
        yield* Effect.promise(() => scheduler.yield());
        if (!writes.length) throw new Error("No IndexedDB writes");
        const bytes = writes.reduce((sum, value) => sum + encoder.encode(value).length, 0);
        saves.push({ bytes, putMs, puts: writes.length });
      }
      IDBObjectStore.prototype.put = put;
      return saves;
    }).pipe(Effect.provide(Storage.layer)),
  );

export const read = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      performance.mark("shell-read-start");
      const loaded = Option.getOrThrow(yield* cache.loadShell(environmentId));
      performance.mark("shell-read-end");
      if (
        loaded.threads.length !== 500 ||
        loaded.snapshotSequence !== 720 ||
        loaded.origin?.snapshotAt !== origin.snapshotAt ||
        loaded.eventLogId !== "history" ||
        loaded.threads.some((thread, i) => {
          const expected = row(i, i % 41 === 0 && i / 41 < 12 ? 60 : 0);
          return (
            thread.id !== expected.id ||
            thread.title !== expected.title ||
            thread.itemCount !== expected.itemCount ||
            thread.status !== expected.status ||
            thread.latestVisibleMessage?.text !== expected.latestVisibleMessage?.text
          );
        })
      ) {
        throw new Error("Incomplete shell after restart");
      }
    }).pipe(Effect.provide(Storage.layer)),
  );
