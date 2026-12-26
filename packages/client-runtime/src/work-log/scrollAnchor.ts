/** Save the row at the current offset; a virtualizer's cached visible range can lag a fling. */
export function resolveWorkGroupScrollAnchor(state: {
  readonly data: ReadonlyArray<{ readonly id: string }>;
  readonly scroll: number;
  readonly positionAtIndex: (index: number) => number | undefined;
}) {
  if (state.data.length === 0 || !Number.isFinite(state.scroll)) return undefined;
  const scrollOffset = Math.max(0, state.scroll);
  let low = 0;
  let high = state.data.length - 1;
  let index = 0;
  let rowTop = state.positionAtIndex(0);
  if (rowTop === undefined || !Number.isFinite(rowTop)) return undefined;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const top = state.positionAtIndex(middle);
    if (top === undefined || !Number.isFinite(top)) return undefined;
    if (top <= scrollOffset) {
      index = middle;
      rowTop = top;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return {
    rowId: state.data[index]!.id,
    offsetWithinRow: Math.max(0, scrollOffset - rowTop),
    scrollOffset,
  };
}

/**
 * The run whose rows reach into the view, scanning back from the end through `runId`'s rows.
 * Folding it would pull away the rows a reader who stopped following is reading.
 */
export function resolveRunInView<Row, RunId>(
  rows: ReadonlyArray<Row>,
  state: {
    readonly scroll: number;
    readonly scrollLength: number;
    readonly positionAtIndex: (index: number) => number | undefined;
  },
  runId: RunId | undefined,
  rowRunId: (row: Row) => RunId | null | undefined,
): RunId | null {
  if (runId === undefined) return null;
  let firstIndex = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const rowRun = rowRunId(rows[index]!);
    if (rowRun === null || rowRun === undefined) continue;
    if (rowRun !== runId) break;
    firstIndex = index;
  }
  const top = firstIndex < 0 ? undefined : state.positionAtIndex(firstIndex);
  return top !== undefined && top < state.scroll + state.scrollLength ? runId : null;
}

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
export function readerRunInView<Row, RunId>(input: {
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
