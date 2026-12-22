import { describe, expect, it } from "vitest";
import {
  expandRangeThroughMerges,
  frozenCellPosition,
  frozenColumnCount,
  indexSourceRectangles,
  sourceVerticalMerges,
} from "./source-geometry";

const rows = ["r1", "r2", "r3"].map((id) => ({ id }));
const columns = ["ward", "specialty", "resident", "leave-resident"].map((key) => ({ key }));

describe("source merge geometry", () => {
  it("expands an anchor into its entire merged cell", () => {
    const at = { row: 0, column: 0 };
    expect(
      expandRangeThroughMerges({ start: at, end: at }, rows, columns, columns, [
        { columns: ["ward", "specialty"], rowIds: ["r1", "r2"] },
      ]),
    ).toEqual({ start: at, end: { row: 1, column: 1 } });
  });

  it("includes a merge reached only after expanding the selected rectangle", () => {
    expect(
      expandRangeThroughMerges(
        { start: { row: 0, column: 0 }, end: { row: 1, column: 1 } },
        rows,
        columns,
        columns,
        [
          { columns: ["ward"], rowIds: ["r2", "r3"] },
          { columns: ["specialty", "resident"], rowIds: ["r3"] },
          { columns: ["resident", "leave-resident"], rowIds: ["r1"] },
        ].reverse(),
      ),
    ).toEqual({ start: { row: 0, column: 0 }, end: { row: 2, column: 3 } });
  });

  it("requires showing hidden columns inside either a selection or a touched merge", () => {
    const visible = columns.filter(({ key }) => key !== "specialty");
    const at = { row: 0, column: 0 };
    expect(
      expandRangeThroughMerges(
        { start: at, end: { row: 0, column: 1 } },
        rows,
        visible,
        columns,
        [],
      ),
    ).toBeNull();
    expect(
      expandRangeThroughMerges({ start: at, end: at }, rows, visible, columns, [
        { columns: ["ward", "specialty"], rowIds: ["r1"] },
      ]),
    ).toBeNull();
  });

  it("maps every coordinate of a rectangle back to the same bounds", () => {
    const index = indexSourceRectangles(rows, columns, [
      { columns: ["ward", "specialty"], rowIds: ["r1", "r2"] },
    ]);
    const bounds = index.get(0)?.get(0);
    expect(bounds).toEqual({ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 });
    expect(index.get(1)?.get(1)).toBe(bounds);
    expect(index.get(1)?.has(2)).toBe(false);
  });

  it("ignores regions when hiding or reordering columns breaks their source order", () => {
    const merge = { columns: ["ward", "specialty"], rowIds: ["r1"] };
    const [ward, specialty, resident] = columns;
    expect(indexSourceRectangles(rows, [ward!, resident!], [merge]).size).toBe(0);
    expect(indexSourceRectangles(rows, [specialty!, ward!, resident!], [merge]).size).toBe(0);
  });

  it("reprojects contiguous surviving rows and drops a region interrupted by a new row", () => {
    const merge = { columns: ["ward", "specialty"], rowIds: ["r1", "removed", "r2"] };
    const bounds = indexSourceRectangles(rows, columns, [merge]).get(1)?.get(1);
    expect(bounds).toEqual({ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 });
    expect(indexSourceRectangles([rows[0]!, rows[2]!, rows[1]!], columns, [merge]).size).toBe(0);
  });

  it("keeps horizontal source regions separate from existing vertical merge geometry", () => {
    expect(
      sourceVerticalMerges([
        { columns: ["ward", "specialty"], rowIds: ["r1", "r2"] },
        { columns: ["resident"], rowIds: ["r2", "r3"] },
      ]),
    ).toEqual([{ columnKey: "resident", rowIds: ["r2", "r3"] }]);
  });
});

describe("frozen leading columns", () => {
  const ordered = columns.map(({ key }) => key);

  it("distinguishes legacy defaults from explicitly unfrozen sheets", () => {
    expect(frozenColumnCount(ordered, ordered, undefined)).toBe(2);
    expect(frozenColumnCount(ordered, ordered, null)).toBe(0);
    expect(frozenColumnCount(["doctor"], ["doctor"], undefined)).toBe(1);
  });

  it("keeps preceding visible columns frozen when the selected boundary is hidden", () => {
    expect(frozenColumnCount(["ward", "resident"], ordered, "specialty")).toBe(1);
    expect(frozenColumnCount(["ward", "resident"], ordered, "leave-resident")).toBe(2);
  });

  it("freezes a rectangular merge only when it fits entirely inside the pane", () => {
    const rectangle = indexSourceRectangles(rows, columns, [
      { columns: ["ward", "specialty"], rowIds: ["r1", "r2"] },
    ])
      .get(0)
      ?.get(0);
    expect(rectangle).toBeDefined();
    expect(frozenCellPosition(rectangle!.endColumn, 2)).toBe("edge");
    expect(frozenCellPosition(rectangle!.endColumn, 3)).toBe("inside");
    expect(frozenCellPosition(rectangle!.endColumn, 1)).toBeUndefined();
  });
});
