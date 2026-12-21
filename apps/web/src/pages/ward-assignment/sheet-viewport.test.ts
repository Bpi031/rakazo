import { describe, expect, it } from "vitest";
import {
  nativeSheetRowOffsets,
  nativeSheetViewportRanges,
  reconcileVerticalMerges,
  sheetRowProjection,
  sheetSectionBounds,
  sheetViewportRanges,
  virtualSheetRowHeight,
  visibleVerticalSpan,
} from "./sheet-viewport";

describe("large ward sheets", () => {
  it("accounts for native row heights and retains frozen rows and the selected merge", () => {
    const rows = Array.from({ length: 160 }, (_, index) => ({
      id: String(index),
      sourceHeight: index < 12 ? 33 : 45,
      corpId: null,
      cells: {},
    }));
    const offsets = nativeSheetRowOffsets(rows);
    expect(offsets[12]).toBe(396);
    expect(offsets[13]).toBe(441);
    const ranges = nativeSheetViewportRanges(
      offsets,
      offsets[75]!,
      90,
      4,
      [
        { start: 2, end: 5 },
        { start: 12, end: 18 },
        { start: 16, end: 22 },
      ],
      15,
    );
    expect(ranges).toEqual([
      { start: 0, end: 5 },
      { start: 12, end: 22 },
      { start: 69, end: 84 },
    ]);
  });

  it("clips a native rowspan at the viewport window and group boundary", () => {
    const sections = sheetSectionBounds(
      10,
      new Map([
        [0, "A"],
        [5, "B"],
      ]),
    );
    const first = { start: sections.starts[3]!, end: sections.ends[3]! };
    expect(visibleVerticalSpan({ start: 0, end: 9 }, first, { start: 3, end: 7 })).toEqual({
      start: 3,
      end: 4,
    });
  });

  it("keeps the edit row available while scrolling past it", () => {
    const ranges = sheetViewportRanges(
      2_000,
      virtualSheetRowHeight * 1_000,
      virtualSheetRowHeight * 22,
      5,
    );
    expect(ranges).toEqual([
      { start: 5, end: 6 },
      { start: 994, end: 1_028 },
    ]);
  });

  it("keeps logical row addresses stable when adding group headers", () => {
    const result = sheetRowProjection(
      3,
      new Map([
        [0, "Group A"],
        [2, "Group B"],
      ]),
    );
    expect(result.positions).toEqual([1, 2, 4]);
    expect(result.rows[3]).toEqual({ index: 2, group: "Group B" });
  });

  it("shrinks a merge when a row is removed and ends it if a new row separates its members", () => {
    const row = (id: string) => ({ id, corpId: null, cells: {} });
    const merge = { columnKey: "ward", rowIds: ["a", "b", "c"] };
    expect(reconcileVerticalMerges([row("a"), row("c")], [merge])).toEqual([
      { columnKey: "ward", rowIds: ["a", "c"] },
    ]);
    expect(reconcileVerticalMerges([row("a"), row("new"), row("b"), row("c")], [merge])).toEqual(
      [],
    );
  });
});
