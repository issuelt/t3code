import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { expandRunFold, INITIAL_RUN_FOLDS, runFoldsAfterLatestRunChange } from "./runFolds.ts";

const b = RunId.make("b");
const steer = RunId.make("b:steer:s1");
const other = RunId.make("a:steer:s0");
const running = { runId: b, status: "running" as const };
const completed = { runId: b, status: "completed" as const };
const interrupted = { runId: b, status: "interrupted" as const };
const next = { runId: RunId.make("c"), status: "running" as const };
const readerIn = (runId: RunId | null) => ({ runId, foldKeys: () => [b, steer, other] });
const open = (...runIds: ReadonlyArray<RunId>) => runIds.reduce(expandRunFold, INITIAL_RUN_FOLDS);

describe("runFoldsAfterLatestRunChange", () => {
  it("holds a run and its steer folds open when it ends under the reader", () => {
    const ended = runFoldsAfterLatestRunChange(INITIAL_RUN_FOLDS, running, completed, readerIn(b));
    expect(ended.expandedRunIds).toEqual(new Set([steer, b]));
    // The next run can start before the client sees this one end.
    expect(
      runFoldsAfterLatestRunChange(INITIAL_RUN_FOLDS, running, next, readerIn(b)).expandedRunIds,
    ).toEqual(new Set([steer, b]));

    expect(runFoldsAfterLatestRunChange(ended, completed, next, readerIn(b))).toBe(ended);
    expect(
      runFoldsAfterLatestRunChange(ended, completed, next, readerIn(null)).expandedRunIds,
    ).toEqual(new Set());
  });

  it("folds a run that ends while the reader follows or reads another run", () => {
    for (const reader of [readerIn(null), readerIn(RunId.make("a"))]) {
      expect(runFoldsAfterLatestRunChange(INITIAL_RUN_FOLDS, running, completed, reader)).toBe(
        INITIAL_RUN_FOLDS,
      );
    }
  });

  it("opens an interrupted run until the next run, but keeps folds the reader opened", () => {
    const stopped = runFoldsAfterLatestRunChange(INITIAL_RUN_FOLDS, running, interrupted);
    expect(stopped.expandedRunIds).toEqual(new Set([b]));
    expect(runFoldsAfterLatestRunChange(stopped, interrupted, next).expandedRunIds).toEqual(
      new Set(),
    );
    const chosen = open(b, other);
    expect(runFoldsAfterLatestRunChange(chosen, completed, next)).toBe(chosen);
  });
});
