import { describe, expect, it } from "vitest";
import {
  addCellRange,
  expandMergedRuns,
  isCellSelected,
  selectCellRange,
  selectedVerticalRuns,
  toggleSelectedCell,
} from "./cell-selection";

const at = (row: number, column: number) => ({ row, column });

describe("worksheet selection", () => {
  it("normalizes a rectangle drawn upwards and to the left", () => {
    const selection = selectCellRange(at(4, 3), at(1, 2));
    expect(isCellSelected(selection, at(2, 2))).toBe(true);
    expect(isCellSelected(selection, at(4, 4))).toBe(false);
    expect(selectedVerticalRuns(selection)).toEqual([
      { column: 2, startRow: 1, endRow: 4 },
      { column: 3, startRow: 1, endRow: 4 },
    ]);
  });

  it("toggles individual cells in and out of a rectangular selection", () => {
    const range = selectCellRange(at(0, 1), at(2, 1));
    const withHole = toggleSelectedCell(range, at(1, 1));
    const disjoint = toggleSelectedCell(withHole, at(5, 1));
    expect(selectedVerticalRuns(disjoint)).toEqual([
      { column: 1, startRow: 0, endRow: 0 },
      { column: 1, startRow: 2, endRow: 2 },
      { column: 1, startRow: 5, endRow: 5 },
    ]);
    expect(isCellSelected(disjoint, at(1, 1))).toBe(false);
    expect(isCellSelected(toggleSelectedCell(disjoint, at(1, 1)), at(1, 1))).toBe(true);
  });

  it("joins overlapping rectangles by column and restores holes inside the new rectangle", () => {
    const first = toggleSelectedCell(selectCellRange(at(0, 0), at(4, 1)), at(3, 1));
    const next = addCellRange(first, at(2, 1), at(5, 2));
    expect(selectedVerticalRuns(next)).toEqual([
      { column: 0, startRow: 0, endRow: 4 },
      { column: 1, startRow: 0, endRow: 5 },
      { column: 2, startRow: 2, endRow: 5 },
    ]);
  });

  it("keeps large selections as intervals with sparse exceptions", () => {
    const range = selectCellRange(at(0, 0), at(99_999, 1));
    const selection = toggleSelectedCell(range, at(50_000, 0));
    expect(selection.ranges).toHaveLength(1);
    expect(selection.overrides.size).toBe(1);
    expect(selectedVerticalRuns(selection)).toEqual([
      { column: 0, startRow: 0, endRow: 49_999 },
      { column: 0, startRow: 50_001, endRow: 99_999 },
      { column: 1, startRow: 0, endRow: 99_999 },
    ]);
  });

  it("combines adjacent merged cells when only their anchors are selected", () => {
    const selection = toggleSelectedCell(selectCellRange(at(0, 1)), at(2, 1));
    const spans = [
      { start: 0, end: 1 },
      { start: 2, end: 4 },
    ];
    expect(
      expandMergedRuns(selectedVerticalRuns(selection), (column, row) =>
        column === 1 ? spans.find(({ start, end }) => row >= start && row <= end) : undefined,
      ),
    ).toEqual([{ column: 1, startRow: 0, endRow: 4 }]);
  });

  it("includes both ends of a partially selected merge without filling an unselected gap", () => {
    const selection = toggleSelectedCell(selectCellRange(at(1, 1), at(2, 1)), at(5, 1));
    const spans = [
      { start: 0, end: 1 },
      { start: 2, end: 3 },
      { start: 5, end: 6 },
    ];
    expect(
      expandMergedRuns(selectedVerticalRuns(selection), (_column, row) =>
        spans.find(({ start, end }) => row >= start && row <= end),
      ),
    ).toEqual([
      { column: 1, startRow: 0, endRow: 3 },
      { column: 1, startRow: 5, endRow: 6 },
    ]);
  });
});
