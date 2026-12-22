import type { WardSheet } from "../model";
import type { ReviewCell } from "./review-types";

export const sheetColumnHeaderHeight = 29;
export const sheetRowHeaderWidth = 39;

type Range = { start: number; end: number };

type MergedCell = {
  firstRow: number;
  lastRow: number;
  firstColumn: number;
  lastColumn: number;
  originalRow: number;
  originalColumn: number;
};

type WorksheetFormat = {
  defaultRowHeight: number;
  hiddenRows: ReadonlySet<number>;
  showGridLines: boolean;
};

function offsetList(sizes: readonly number[], start = 0) {
  const offsets = [start];
  for (const size of sizes) offsets.push(offsets[offsets.length - 1]! + size);
  return offsets;
}

function positions(indexes: readonly number[]) {
  return new Map(indexes.map((physical, visible) => [physical, visible]));
}

/** Keep the original Excel coordinates when hidden rows or columns are omitted. */
export function reviewSheetLayout(sheet: WardSheet, format?: WorksheetFormat, focus?: ReviewCell) {
  const native = sheet.source?.native;
  if (!native) return;

  const columns = native.columns.flatMap((column, physical) =>
    !column.hidden || focus?.column === physical ? [{ ...column, physical }] : [],
  );
  const rows = sheet.rows.flatMap((row, physical) =>
    !format?.hiddenRows.has(physical) || focus?.row === physical
      ? [{ row, physical, height: row.sourceHeight ?? format?.defaultRowHeight ?? 20 }]
      : [],
  );
  const rowPositions = positions(rows.map(({ physical }) => physical));
  const colPositions = positions(columns.map(({ physical }) => physical));
  const rowIndexes = new Map(sheet.rows.map(({ id }, index) => [id, index]));
  const columnIndexes = new Map(native.columns.map(({ key }, index) => [key, index]));
  const rowOffsets = offsetList(rows.map(({ height }) => height));
  const colOffsets = offsetList(
    columns.map(({ width }) => width),
    sheetRowHeaderWidth,
  );
  const firstFrozen = sheet.layout?.frozenThrough;
  const frozenColumn = firstFrozen ? (columnIndexes.get(firstFrozen) ?? -1) : -1;
  const frozenRows = rows.filter(({ physical }) => physical < native.frozenRows).length;
  const frozenColumns = columns.filter(({ physical }) => physical <= frozenColumn).length;
  const verticalRanges: Range[] = [];
  const mergedByRow = new Map<number, MergedCell[]>();

  for (const merge of sheet.source?.merges ?? []) {
    const originalRow = rowIndexes.get(merge.rowIds[0] ?? "");
    const originalColumn = columnIndexes.get(merge.columns[0] ?? "");
    if (originalRow === undefined || originalColumn === undefined) continue;
    const inRows = merge.rowIds.flatMap((id) => {
      const visible = rowPositions.get(rowIndexes.get(id) ?? -1);
      return visible === undefined ? [] : [visible];
    });
    const inColumns = merge.columns.flatMap((key) => {
      const visible = colPositions.get(columnIndexes.get(key) ?? -1);
      return visible === undefined ? [] : [visible];
    });
    const firstRow = inRows[0];
    const lastRow = inRows.at(-1);
    const firstColumn = inColumns[0];
    const lastColumn = inColumns.at(-1);
    if (
      firstRow === undefined ||
      lastRow === undefined ||
      firstColumn === undefined ||
      lastColumn === undefined
    )
      continue;
    const cell = { firstRow, lastRow, firstColumn, lastColumn, originalRow, originalColumn };
    if (lastRow > firstRow) verticalRanges.push({ start: firstRow, end: lastRow + 1 });
    for (let row = firstRow; row <= lastRow; row++) {
      const entries = mergedByRow.get(row);
      if (entries) entries.push(cell);
      else mergedByRow.set(row, [cell]);
    }
  }

  function mergedCell(row: number, column: number) {
    return mergedByRow
      .get(row)
      ?.find((cell) => cell.firstColumn <= column && cell.lastColumn >= column);
  }

  function visiblePosition(cell: ReviewCell) {
    const row = rowPositions.get(cell.row);
    const column = colPositions.get(cell.column);
    if (row === undefined || column === undefined) return;
    const merged = mergedCell(row, column);
    return { row: merged?.firstRow ?? row, column: merged?.firstColumn ?? column, merged };
  }

  return {
    rows,
    columns,
    rowOffsets,
    colOffsets,
    frozenRows,
    frozenColumns,
    verticalRanges,
    showGridLines: format?.showGridLines ?? true,
    mergedCell,
    visiblePosition,
  };
}

export function positionInView(
  start: number,
  end: number,
  current: number,
  size: number,
  pinned: number,
) {
  if (start < current + pinned || end - start > size - pinned) return Math.max(0, start - pinned);
  if (end > current + size) return Math.max(0, end - size);
  return current;
}
