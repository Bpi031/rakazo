import { describe, expect, it } from "vitest";
import type { WardSheet } from "../model";
import { positionInView, reviewSheetLayout } from "./review-sheet-layout";

function sheet(): WardSheet {
  return {
    id: "demo",
    name: "Review",
    layout: { frozenThrough: "B" },
    rows: [
      { id: "row-1", corpId: null, cells: { A: "Heading" }, sourceHeight: 36 },
      { id: "row-2", corpId: null, cells: {} },
      { id: "row-3", corpId: null, cells: {} },
    ],
    source: {
      titleLines: [],
      native: {
        index: 4,
        columns: [
          { key: "A", width: 90 },
          { key: "B", width: 90, hidden: true },
          { key: "C", width: 110 },
        ],
        frozenRows: 1,
        dailyColumns: [],
        leavePartners: {},
      },
      merges: [{ columns: ["A", "B", "C"], rowIds: ["row-1", "row-2"] }],
    },
  };
}

describe("worksheet review geometry", () => {
  it("keeps the original merge anchor and coordinates through hidden rows and columns", () => {
    const layout = reviewSheetLayout(sheet(), {
      showGridLines: true,
      defaultRowHeight: 18,
      hiddenRows: new Set([1]),
    })!;
    expect(layout.frozenColumns).toBe(1);
    expect(layout.rowOffsets).toEqual([0, 36, 54]);
    expect(layout.visiblePosition({ sheetIndex: 4, row: 0, column: 2 })).toMatchObject({
      row: 0,
      column: 0,
      merged: { firstColumn: 0, lastColumn: 1, originalColumn: 0, originalRow: 0 },
    });
    expect(layout.visiblePosition({ sheetIndex: 4, row: 2, column: 2 })).toEqual({
      row: 1,
      column: 1,
      merged: undefined,
    });
  });

  it("jumps to the scrolling portion of the viewport below the frozen rows", () => {
    expect(positionInView(440, 465, 0, 230, 98)).toBe(235);
    expect(positionInView(440, 465, 400, 230, 98)).toBe(342);
    expect(positionInView(500, 525, 400, 230, 98)).toBe(400);
  });
});
