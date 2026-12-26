import { OrchestrationV2ThreadShellJson } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
import { StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";

const ROWS_PER_CHUNK = 32;

type ShellSnapshot = (typeof StoredOrchestrationShellSnapshot.Type)["snapshot"];
type RowIndex = WeakMap<OrchestrationV2ThreadShellJson, number>;

// Updates refer directly to the full copy. The weak index lets replaced rows leave memory.
export function indexStoredShellRows(snapshot: ShellSnapshot) {
  const positions: RowIndex = new WeakMap();
  let count = 0;
  for (const row of snapshot.threads) positions.set(row, count++);
  for (const row of snapshot.archivedThreads) positions.set(row, count++);
  return (next: ShellSnapshot) => {
    let reused = 0;
    for (const row of next.threads) if (positions.has(row)) reused++;
    for (const row of next.archivedThreads) if (positions.has(row)) reused++;
    // Replace the base when more than a quarter of either list would need separate rows.
    const size = Math.max(count, next.threads.length + next.archivedThreads.length);
    return reused > 0 && reused >= size * 0.75 ? positions : undefined;
  };
}

const encodeThreadChunk = Schema.encodeEffect(Schema.Array(OrchestrationV2ThreadShellJson));
const EncodedRows = Schema.Array(Schema.Unknown);
const encodeEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredOrchestrationShellSnapshot.mapFields((fields) => ({
      ...fields,
      snapshot: fields.snapshot.mapFields((snapshotFields) => ({
        ...snapshotFields,
        threads: EncodedRows,
        archivedThreads: EncodedRows,
      })),
    })),
  ),
);

/**
 * Shell rows are immutable and the shell reducer keeps unchanged rows by
 * reference, so each encoder remembers the canonical encoding of rows it has
 * already encoded successfully and only runs the row codec for new rows.
 *
 * `yieldToHost` defaults to a zero-delay timer.
 */
export function makeStoredShellSnapshotEncoder(
  options: {
    readonly rowsPerChunk?: number;
    readonly yieldToHost?: Effect.Effect<void>;
  } = {},
) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const rowsPerChunk = options.rowsPerChunk ?? ROWS_PER_CHUNK;
  const encodedRows = new WeakMap<OrchestrationV2ThreadShellJson, unknown>();

  return Effect.fnUntraced(function* (
    stored: typeof StoredOrchestrationShellSnapshot.Type,
    base?: RowIndex,
  ) {
    let hasWorked = false;
    const yieldBetweenChunks = Effect.suspend(() => {
      if (hasWorked) return yieldToHost;
      hasWorked = true;
      return Effect.void;
    });
    const encodeMisses =
      /* Cache encoding runs for shell update batches; avoid tracing each batch. */
      Effect.fnUntraced(function* (misses: ReadonlyArray<OrchestrationV2ThreadShellJson>) {
        yield* yieldBetweenChunks;
        const chunk = yield* encodeThreadChunk(misses);
        chunk.forEach((row, index) => encodedRows.set(misses[index]!, row));
      });
    const encodeRows =
      /* Cache encoding runs for shell update batches; avoid tracing each batch. */
      Effect.fnUntraced(function* (rows: ReadonlyArray<OrchestrationV2ThreadShellJson>) {
        let misses: Array<OrchestrationV2ThreadShellJson> = [];
        for (const row of rows) {
          if (encodedRows.has(row) || base?.has(row)) continue;
          misses.push(row);
          if (misses.length >= rowsPerChunk) {
            yield* encodeMisses(misses);
            misses = [];
          }
        }
        if (misses.length > 0) yield* encodeMisses(misses);
        return rows.map((row) => base?.get(row) ?? encodedRows.get(row));
      });

    const { snapshot } = stored;
    const threads = yield* encodeRows(snapshot.threads);
    const archivedThreads = yield* encodeRows(snapshot.archivedThreads);
    if (hasWorked) yield* yieldToHost;
    return yield* encodeEnvelope({
      ...stored,
      snapshot: { ...snapshot, threads, archivedThreads },
    });
  });
}
