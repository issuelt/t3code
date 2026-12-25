import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";

export interface RunFolds {
  readonly expandedRunIds: ReadonlySet<RunId>;
  /** The interrupted run the timeline opened by itself, so only that one closes by itself. */
  readonly autoExpandedRunId: RunId | null;
}

interface LatestRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
}

export const INITIAL_RUN_FOLDS: RunFolds = {
  expandedRunIds: new Set(),
  autoExpandedRunId: null,
};

export function expandRunFold(folds: RunFolds, runId: RunId): RunFolds {
  if (folds.expandedRunIds.has(runId)) return folds;
  return { ...folds, expandedRunIds: new Set(folds.expandedRunIds).add(runId) };
}

function collapseRunFold(folds: RunFolds, runId: RunId): RunFolds {
  const expandedRunIds = new Set(folds.expandedRunIds);
  expandedRunIds.delete(runId);
  return {
    expandedRunIds,
    autoExpandedRunId: folds.autoExpandedRunId === runId ? null : folds.autoExpandedRunId,
  };
}

export function toggleRunFold(folds: RunFolds, runId: RunId): RunFolds {
  return folds.expandedRunIds.has(runId)
    ? collapseRunFold(folds, runId)
    : expandRunFold(folds, runId);
}

/**
 * An interrupted run opens its fold, and the next run closes it again. So does a run that ends
 * while `reader.runId` names it, as folding it would pull away the rows a reader who stopped
 * following is reading; the next run closes it once the reader has left. Folds the reader opened
 * stay. Post-steer folds, which `reader.foldKeys` lists as `${runId}:steer:${steerId}`, open and
 * close with the reader's run.
 */
export function runFoldsAfterLatestRunChange(
  folds: RunFolds,
  previous: LatestRun,
  latest: LatestRun,
  reader: {
    readonly runId: RunId | null;
    readonly foldKeys: () => Iterable<RunId>;
  } = { runId: null, foldKeys: () => [] },
): RunFolds {
  const isSteerFoldOf = (runId: RunId) => (key: RunId) => key.startsWith(`${runId}:steer:`);
  const holdForReader = (runId: RunId): RunFolds => {
    const steerFolds = [...reader.foldKeys()].filter(isSteerFoldOf(runId));
    const opened = steerFolds.reduce(expandRunFold, folds);
    return opened.expandedRunIds.has(runId)
      ? opened
      : { ...expandRunFold(opened, runId), autoExpandedRunId: runId };
  };
  if (latest.runId !== previous.runId) {
    // The next run can start before the client sees this one end.
    if (reader.runId === previous.runId) {
      return previous.status === "running" ? holdForReader(previous.runId) : folds;
    }
    if (folds.autoExpandedRunId !== previous.runId) return folds;
    const steerFolds = [...folds.expandedRunIds].filter(isSteerFoldOf(previous.runId));
    return [previous.runId, ...steerFolds].reduce(collapseRunFold, folds);
  }
  if (previous.status !== "running") return folds;
  if (reader.runId === latest.runId && latest.status !== "running") {
    return holdForReader(latest.runId);
  }
  if (latest.status !== "interrupted" || folds.expandedRunIds.has(latest.runId)) return folds;
  return { ...expandRunFold(folds, latest.runId), autoExpandedRunId: latest.runId };
}
