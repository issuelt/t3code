import { describe, expect, it } from "vite-plus/test";

import { readerRunInView, resolveRunInView, resolveWorkGroupScrollAnchor } from "./scrollAnchor.js";

describe("tool-group scroll anchors", () => {
  const data = Array.from({ length: 18 }, (_, index) => ({ id: `call-${index}` }));
  const state = { data, positionAtIndex: (index: number) => index * 33 };

  it("returns to the top after a fast flick even when the cached start is five rows behind", () => {
    const snapshot = { ...state, scroll: 0, start: 5 };
    expect(resolveWorkGroupScrollAnchor(snapshot)).toEqual({
      rowId: "call-0",
      offsetWithinRow: 0,
      scrollOffset: 0,
    });
  });
});

describe("runs a released reader is reading", () => {
  const rows = [
    { runId: "a" },
    { runId: "a" },
    { runId: "b" },
    { runId: null },
    { runId: "b" },
    { runId: "b" },
  ];
  const view = (scroll: number) => ({
    scroll,
    scrollLength: 100,
    positionAtIndex: (index: number) => index * 100,
  });

  it("finds the latest run when the view reaches its first row", () => {
    expect(resolveRunInView(rows, view(150), "b", (row) => row.runId)).toBe("b");
    expect(resolveRunInView(rows, view(400), "b", (row) => row.runId)).toBe("b");
  });

  it("ignores the latest run while the view is above it", () => {
    expect(resolveRunInView(rows, view(50), "b", (row) => row.runId)).toBeNull();
  });
});

describe("reader run in view", () => {
  it("names the run the reader is scrolled into, not one followed at the end", () => {
    const runId = "run-read";
    const rows: ReadonlyArray<string | null> = ["run-old", runId, null, runId];
    const viewport = { top: 100, bottom: 700 };
    const cells = (tops: ReadonlyArray<number | undefined>) => (index: number) => {
      const top = tops[index];
      return top === undefined ? undefined : { top, bottom: top + 300 };
    };
    const read = (tops: ReadonlyArray<number | undefined>) =>
      readerRunInView({ rows, viewport, runId, frameAt: cells(tops), rowRunId: (row) => row });

    // The run's last row runs past the screen while its first row is on it.
    expect(read([undefined, 300, 600, 900])).toBe(runId);
    // Its first row has scrolled away above the mounted cells.
    expect(read([undefined, undefined, 200, 500])).toBe(runId);
    // The last row is on screen: the reader follows the end.
    expect(read([undefined, 0, 100, 350])).toBeNull();
    // The run starts below the screen.
    expect(read([-200, 800, undefined, undefined])).toBeNull();
  });
});
