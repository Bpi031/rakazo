import type { AssignmentRow, VerticalMerge } from "./model";

const overscan = 6;
export const virtualSheetRowHeight = 24;
export const virtualSheetThreshold = 96;

export type SheetRow = { index: number; group?: string };

export function sheetSectionBounds(count: number, groups: ReadonlyMap<number, string>) {
  const starts: number[] = [];
  const ends: number[] = [];
  let start = 0;
  let end = count - 1;
  for (let row = 0; row < count; row += 1) {
    if (groups.has(row)) start = row;
    starts.push(start);
  }
  for (let row = count - 1; row >= 0; row -= 1) {
    ends[row] = end;
    if (groups.has(row)) end = row - 1;
  }
  return { starts, ends };
}

export function visibleVerticalSpan(
  span: { start: number; end: number },
  section: { start: number; end: number },
  window: { start: number; end: number },
) {
  return {
    start: Math.max(span.start, section.start, window.start),
    end: Math.min(span.end, section.end, window.end),
  };
}

export function sheetRowProjection(count: number, groups: ReadonlyMap<number, string>) {
  const rows: SheetRow[] = [];
  const positions: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const group = groups.get(index);
    if (group) rows.push({ index, group });
    positions.push(rows.length);
    rows.push({ index });
  }
  return { rows, positions };
}

interface SheetRange {
  start: number;
  end: number;
}

export function sheetViewportRanges(
  count: number,
  top: number,
  height: number,
  retained?: number,
): SheetRange[] {
  if (count <= virtualSheetThreshold) return [{ start: 0, end: count }];
  const first = Math.min(count - 1, Math.floor(top / virtualSheetRowHeight));
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, first + Math.ceil(height / virtualSheetRowHeight) + overscan);
  const viewport = { start, end };
  if (retained === undefined || (retained >= start && retained < end)) return [viewport];
  const focusedRow = { start: retained, end: retained + 1 };
  return retained < start ? [focusedRow, viewport] : [viewport, focusedRow];
}

export function nativeSheetRowOffsets(rows: readonly AssignmentRow[]): number[] {
  const offsets = [0];
  let height = 0;
  for (const row of rows) {
    height += nativeSheetRowHeight(row);
    offsets.push(height);
  }
  return offsets;
}

export function nativeSheetRowHeight(row: AssignmentRow): number {
  return Math.max(virtualSheetRowHeight, row.sourceHeight ?? 0);
}

export function nativeSheetViewportRanges(
  offsets: readonly number[],
  top: number,
  height: number,
  frozenRows: number,
  merges: readonly SheetRange[],
  retained?: number,
): SheetRange[] {
  const count = offsets.length - 1;
  if (count < 2) return [{ start: 0, end: count }];
  function rowAt(offset: number) {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2);
      if (offsets[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return Math.min(count - 1, low);
  }
  const ranges = [
    {
      start: Math.max(0, rowAt(top) - overscan),
      end: Math.min(count, rowAt(top + height) + overscan + 1),
    },
  ];
  if (frozenRows > 0) ranges.push({ start: 0, end: Math.min(count, frozenRows) });
  if (retained !== undefined && retained >= 0 && retained < count)
    ranges.push({ start: retained, end: retained + 1 });

  for (const range of ranges) {
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const merge of merges) {
        if (
          merge.start >= range.end ||
          merge.end <= range.start ||
          (merge.start >= range.start && merge.end <= range.end)
        )
          continue;
        range.start = Math.min(range.start, merge.start);
        range.end = Math.max(range.end, merge.end);
        expanded = true;
      }
    }
  }
  const visible: SheetRange[] = [];
  for (const range of ranges.sort((left, right) => left.start - right.start)) {
    const last = visible.at(-1);
    if (last && last.end >= range.start) last.end = Math.max(last.end, range.end);
    else visible.push(range);
  }
  return visible;
}

export function indexVerticalMerges(
  rows: readonly AssignmentRow[],
  merges: readonly VerticalMerge[] = [],
) {
  const indexed = new Map<
    string,
    Map<number, { start: number; end: number; merge: VerticalMerge }>
  >();
  if (!merges.length) return indexed;
  const rowIndexes = new Map(rows.map(({ id }, index) => [id, index]));
  for (const merge of merges) {
    const positions = merge.rowIds.flatMap((id) => {
      const index = rowIndexes.get(id);
      return index === undefined ? [] : [index];
    });
    const start = positions[0];
    if (start === undefined || positions.length < 2) continue;
    if (positions.some((position, offset) => position !== start + offset)) continue;
    const end = start + positions.length - 1;
    const column = indexed.get(merge.columnKey) ?? new Map();
    if (positions.some((position) => column.has(position))) continue;
    const surviving =
      positions.length === merge.rowIds.length
        ? merge
        : {
            columnKey: merge.columnKey,
            rowIds: positions.map((position) => rows[position]!.id),
          };
    const span = { start, end, merge: surviving };
    for (const position of positions) column.set(position, span);
    indexed.set(merge.columnKey, column);
  }
  return indexed;
}

export function reconcileVerticalMerges(
  rows: readonly AssignmentRow[],
  merges?: readonly VerticalMerge[],
): VerticalMerge[] {
  const unique = new Set<VerticalMerge>();
  for (const column of indexVerticalMerges(rows, merges).values()) {
    for (const { merge } of column.values()) unique.add(merge);
  }
  return [...unique];
}
