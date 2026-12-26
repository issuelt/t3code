import { runFoldsAfterLatestRunChange } from "@t3tools/client-runtime/work-log/run-folds";
import { resolveRunInView } from "@t3tools/client-runtime/work-log/scroll-anchor";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";

export interface RunFoldExpansionState {
  readonly expandedRuns: ReadonlySet<RunId>;
  /** Maps each failed run fold to the joined anchor IDs key that failed. */
  readonly failedAnchorsByRun: ReadonlyMap<RunId, string>;
}

export const INITIAL_RUN_FOLD_EXPANSION_STATE: RunFoldExpansionState = {
  expandedRuns: new Set(),
  failedAnchorsByRun: new Map(),
};

export function deferredWorkAnchorsKey(
  deferredWorkItemIds: ReadonlyArray<string> | undefined,
): string {
  if (deferredWorkItemIds === undefined || deferredWorkItemIds.length === 0) return "";
  return deferredWorkItemIds.filter((id) => id.length > 0).join("\n");
}

export function isRunFoldLoadFailed(
  entry: ThreadFeedEntry,
  failedAnchorsByRun: ReadonlyMap<RunId, string>,
): boolean {
  if (entry.type !== "run-fold") return false;
  const key = deferredWorkAnchorsKey(entry.deferredWorkItemIds);
  return key.length > 0 && failedAnchorsByRun.get(entry.runId) === key;
}

interface LatestRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
}

type FoldReader = NonNullable<Parameters<typeof runFoldsAfterLatestRunChange>[3]>;

/** A mounted cell's top and bottom in window points. */
export interface CellFrame {
  readonly top: number;
  readonly bottom: number;
}

/**
 * The run whose rows the reader has in view, from the frames of the mounted cells: none while the
 * last row is on screen, since that reader follows the end. Cells above the first mounted one sit
 * above the viewport.
 */
export function readerRunInView<Row>(input: {
  readonly rows: ReadonlyArray<Row>;
  readonly viewport: CellFrame;
  readonly runId: RunId;
  readonly frameAt: (index: number) => CellFrame | undefined;
  readonly rowRunId: (row: Row) => RunId | null | undefined;
}): RunId | null {
  const { rows, viewport, frameAt } = input;
  if (rows.length === 0) return null;
  const lastFrame = frameAt(rows.length - 1);
  if (lastFrame !== undefined && lastFrame.bottom <= viewport.bottom + 1) return null;
  let firstMounted = -1;
  for (let index = 0; index < rows.length; index += 1) {
    if (frameAt(index) !== undefined) {
      firstMounted = index;
      break;
    }
  }
  return resolveRunInView(
    rows,
    {
      scroll: viewport.top,
      scrollLength: viewport.bottom - viewport.top,
      positionAtIndex: (index) =>
        frameAt(index)?.top ?? (firstMounted >= 0 && index < firstMounted ? -Infinity : undefined),
    },
    input.runId,
    input.rowRunId,
  );
}

export interface RunFoldExpansionController {
  readonly getState: () => RunFoldExpansionState;
  readonly toggle: (runId: RunId, deferredWorkItemIds?: ReadonlyArray<string>) => void;
  /**
   * Opens the fold of a run that was just stopped, and closes it again when the next run starts.
   * A run that ends while `reader` reads it stays open too.
   */
  readonly latestRunChanged: (previous: LatestRun, latest: LatestRun, reader?: FoldReader) => void;
  readonly syncPresentedFolds: (presented: ReadonlyArray<ThreadFeedEntry>) => void;
  readonly activate: () => void;
  readonly dispose: () => void;
}

export function createRunFoldExpansionController(input: {
  readonly loadAnchor: (workAnchorId: string) => Promise<boolean>;
  readonly onStateChange: (state: RunFoldExpansionState) => void;
}): RunFoldExpansionController {
  let state: RunFoldExpansionState = INITIAL_RUN_FOLD_EXPANSION_STATE;
  const inFlight = new Map<RunId, { readonly anchorsKey: string; readonly token: number }>();
  const attemptedByRun = new Map<RunId, string>();
  let nextToken = 0;
  let disposed = false;
  let autoExpandedRunId: RunId | null = null;

  const setState = (next: RunFoldExpansionState) => {
    state = next;
    input.onStateChange(state);
  };

  const collapse = (runId: RunId) => {
    const expandedRuns = new Set(state.expandedRuns);
    expandedRuns.delete(runId);
    const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
    failedAnchorsByRun.delete(runId);
    inFlight.delete(runId);
    attemptedByRun.delete(runId);
    if (autoExpandedRunId === runId) autoExpandedRunId = null;
    setState({ expandedRuns, failedAnchorsByRun });
  };

  const loadAnchors = (runId: RunId, anchors: ReadonlyArray<string>, force: boolean) => {
    const anchorsKey = deferredWorkAnchorsKey(anchors);
    if (disposed || anchorsKey.length === 0) return;
    if (inFlight.get(runId)?.anchorsKey === anchorsKey) return;
    if (!force && attemptedByRun.get(runId) === anchorsKey) return;
    const anchorIds = anchorsKey.split("\n");
    const token = ++nextToken;
    inFlight.set(runId, { anchorsKey, token });
    attemptedByRun.set(runId, anchorsKey);
    void Promise.all(
      anchorIds.map((workAnchorId) => input.loadAnchor(workAnchorId).catch(() => false)),
    ).then((results) => {
      if (disposed || inFlight.get(runId)?.token !== token) return;
      inFlight.delete(runId);
      if (!state.expandedRuns.has(runId)) return;
      const failed = results.some((ok) => !ok);
      if (failed) {
        if (state.failedAnchorsByRun.get(runId) === anchorsKey) return;
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.set(runId, anchorsKey);
        setState({ expandedRuns: state.expandedRuns, failedAnchorsByRun });
      } else if (state.failedAnchorsByRun.has(runId)) {
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.delete(runId);
        setState({ expandedRuns: state.expandedRuns, failedAnchorsByRun });
      }
    });
  };

  return {
    getState: () => state,
    toggle: (runId, deferredWorkItemIds) => {
      if (disposed) return;
      const anchors = deferredWorkItemIds ?? [];
      const anchorsKey = deferredWorkAnchorsKey(anchors);
      if (state.expandedRuns.has(runId)) {
        if (anchorsKey.length > 0 && state.failedAnchorsByRun.get(runId) === anchorsKey) {
          const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
          failedAnchorsByRun.delete(runId);
          setState({ expandedRuns: state.expandedRuns, failedAnchorsByRun });
          loadAnchors(runId, anchors, true);
          return;
        }
        collapse(runId);
        return;
      }
      const expandedRuns = new Set(state.expandedRuns);
      expandedRuns.add(runId);
      const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
      failedAnchorsByRun.delete(runId);
      setState({ expandedRuns, failedAnchorsByRun });
      if (anchorsKey.length > 0) {
        loadAnchors(runId, anchors, true);
      }
    },
    latestRunChanged: (previous, latest, reader) => {
      if (disposed) return;
      const folds = { expandedRunIds: state.expandedRuns, autoExpandedRunId };
      const next = runFoldsAfterLatestRunChange(folds, previous, latest, reader);
      if (next === folds) return;
      if (!next.expandedRunIds.has(previous.runId) && state.expandedRuns.has(previous.runId)) {
        collapse(previous.runId);
        return;
      }
      // The next presentation loads the fold's deferred work through syncPresentedFolds.
      autoExpandedRunId = next.autoExpandedRunId;
      setState({ expandedRuns: next.expandedRunIds, failedAnchorsByRun: state.failedAnchorsByRun });
    },
    syncPresentedFolds: (presented) => {
      if (disposed) return;
      const activeAnchorsByRun = new Map<RunId, string>();
      for (const entry of presented) {
        if (entry.type !== "run-fold") continue;
        const anchorsKey = deferredWorkAnchorsKey(entry.deferredWorkItemIds);
        if (anchorsKey.length > 0) activeAnchorsByRun.set(entry.runId, anchorsKey);
        if (
          entry.expanded &&
          anchorsKey.length > 0 &&
          state.failedAnchorsByRun.get(entry.runId) !== anchorsKey
        ) {
          loadAnchors(entry.runId, entry.deferredWorkItemIds ?? [], false);
        }
      }
      for (const runId of attemptedByRun.keys()) {
        if (activeAnchorsByRun.get(runId) !== attemptedByRun.get(runId)) {
          attemptedByRun.delete(runId);
        }
      }
    },
    activate: () => {
      disposed = false;
    },
    dispose: () => {
      disposed = true;
      inFlight.clear();
      attemptedByRun.clear();
    },
  };
}
