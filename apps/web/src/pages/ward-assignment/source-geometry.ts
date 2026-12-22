import type { CellRange } from "./cell-selection";
import type { VerticalMerge } from "./model";

export interface SourceMerge {
  columns: readonly string[];
  rowIds: readonly string[];
}

export interface SourceRectangle {
  startRow: number;
  endRow: number;
  startColumn: number;
  endColumn: number;
}

export function expandRangeThroughMerges(
  range: CellRange,
  rows: readonly { id: string }[],
  visibleColumns: readonly { key: string }[],
  physicalColumns: readonly { key: string }[],
  merges: readonly SourceMerge[],
): CellRange | null {
  const rowPositions = new Map(rows.map(({ id }, row) => [id, row]));
  const visiblePositions = new Map(visibleColumns.map(({ key }, column) => [key, column]));
  const physicalPositions = new Map(physicalColumns.map(({ key }, column) => [key, column]));
  const rectangles = merges.flatMap(({ columns, rowIds }) => {
    const first = columns[0];
    const last = columns.at(-1);
    const firstRow = rowIds[0];
    const lastRow = rowIds.at(-1);
    if (
      first === undefined ||
      last === undefined ||
      firstRow === undefined ||
      lastRow === undefined
    )
      return [];
    const startRow = rowPositions.get(firstRow);
    const endRow = rowPositions.get(lastRow);
    if (
      startRow === undefined ||
      endRow === undefined ||
      !columns.some((key) => visiblePositions.has(key))
    )
      return [];
    const visible = columns.flatMap((key) => {
      const position = visiblePositions.get(key);
      return position === undefined ? [] : [position];
    });
    return [
      {
        startRow,
        endRow,
        startColumn: visible[0]!,
        endColumn: visible.at(-1)!,
        hasHidden: columns.length !== visible.length,
      },
    ];
  });
  const start = { ...range.start };
  const end = { ...range.end };
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const merge of rectangles) {
      if (
        merge.startRow > end.row ||
        merge.endRow < start.row ||
        merge.startColumn > end.column ||
        merge.endColumn < start.column
      )
        continue;
      if (merge.hasHidden) return null;
      if (
        merge.startRow < start.row ||
        merge.endRow > end.row ||
        merge.startColumn < start.column ||
        merge.endColumn > end.column
      ) {
        start.row = Math.min(start.row, merge.startRow);
        end.row = Math.max(end.row, merge.endRow);
        start.column = Math.min(start.column, merge.startColumn);
        end.column = Math.max(end.column, merge.endColumn);
        expanded = true;
      }
    }
  }
  const firstPhysical = physicalPositions.get(visibleColumns[start.column]?.key ?? "");
  const lastPhysical = physicalPositions.get(visibleColumns[end.column]?.key ?? "");
  if (
    firstPhysical === undefined ||
    lastPhysical === undefined ||
    end.column - start.column !== lastPhysical - firstPhysical
  )
    return null;
  return { start, end };
}

export function frozenColumnCount(
  visible: readonly string[],
  ordered: readonly string[],
  frozenThrough: string | null | undefined,
): number {
  if (frozenThrough === undefined) {
    const first = visible[0];
    if (first === "ward" && visible[1] === "specialty") return 2;
    return first === "ward" || first === "specialty" || first === "doctor" ? 1 : 0;
  }
  if (frozenThrough === null) return 0;
  const boundary = ordered.indexOf(frozenThrough);
  if (boundary < 0) return 0;
  const leading = new Set(ordered.slice(0, boundary + 1));
  const firstScrolling = visible.findIndex((key) => !leading.has(key));
  return firstScrolling < 0 ? visible.length : firstScrolling;
}

export function frozenCellPosition(endColumn: number, frozenCount: number) {
  if (endColumn >= frozenCount) return undefined;
  return endColumn === frozenCount - 1 ? "edge" : "inside";
}

export function indexSourceRectangles(
  rows: readonly { id: string }[],
  visibleColumns: readonly { key: string }[],
  merges: readonly SourceMerge[] = [],
): ReadonlyMap<number, ReadonlyMap<number, SourceRectangle>> {
  const index = new Map<number, Map<number, SourceRectangle>>();
  if (!merges.length) return index;
  const rowPositions = new Map(rows.map(({ id }, position) => [id, position]));
  const columnPositions = new Map(visibleColumns.map(({ key }, position) => [key, position]));

  for (const merge of merges) {
    const firstColumn = merge.columns[0];
    if (merge.columns.length < 2 || firstColumn === undefined) continue;
    const startColumn = columnPositions.get(firstColumn);
    if (
      startColumn === undefined ||
      merge.columns.some((key, offset) => columnPositions.get(key) !== startColumn + offset)
    )
      continue;

    const positions = merge.rowIds.flatMap((id) => {
      const position = rowPositions.get(id);
      return position === undefined ? [] : [position];
    });
    const startRow = positions[0];
    if (
      startRow === undefined ||
      positions.some((position, offset) => position !== startRow + offset)
    )
      continue;

    const endColumn = startColumn + merge.columns.length - 1;
    const endRow = startRow + positions.length - 1;
    const occupied = positions.some((position) => {
      const rowIndex = index.get(position);
      if (!rowIndex) return false;
      for (let column = startColumn; column <= endColumn; column += 1) {
        if (rowIndex.has(column)) return true;
      }
      return false;
    });
    if (occupied) continue;

    const rectangle = { startRow, endRow, startColumn, endColumn };
    for (const position of positions) {
      const rowIndex = index.get(position) ?? new Map<number, SourceRectangle>();
      for (let column = startColumn; column <= endColumn; column += 1) {
        rowIndex.set(column, rectangle);
      }
      index.set(position, rowIndex);
    }
  }
  return index;
}

export function sourceVerticalMerges(merges: readonly SourceMerge[] = []): VerticalMerge[] {
  return merges.flatMap(({ columns, rowIds }) => {
    const columnKey = columns[0];
    return columns.length === 1 && columnKey !== undefined && rowIds.length >= 2
      ? [{ columnKey, rowIds: [...rowIds] }]
      : [];
  });
}
