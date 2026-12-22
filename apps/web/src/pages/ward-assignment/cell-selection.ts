export interface CellPosition {
  row: number;
  column: number;
}

export interface CellRange {
  start: CellPosition;
  end: CellPosition;
}

export interface CellSelection {
  ranges: readonly CellRange[];
  overrides: ReadonlyMap<string, { at: CellPosition; selected: boolean }>;
}

export interface CellVerticalRun {
  column: number;
  startRow: number;
  endRow: number;
}

export function normalizeCellRange({ start, end }: CellRange): CellRange {
  return {
    start: { row: Math.min(start.row, end.row), column: Math.min(start.column, end.column) },
    end: { row: Math.max(start.row, end.row), column: Math.max(start.column, end.column) },
  };
}

export function cellRangeContains(range: CellRange, at: CellPosition): boolean {
  return (
    at.row >= Math.min(range.start.row, range.end.row) &&
    at.row <= Math.max(range.start.row, range.end.row) &&
    at.column >= Math.min(range.start.column, range.end.column) &&
    at.column <= Math.max(range.start.column, range.end.column)
  );
}

export function selectCellRange(start: CellPosition, end = start): CellSelection {
  return { ranges: [normalizeCellRange({ start, end })], overrides: new Map() };
}

export function addCellRange(
  selection: CellSelection,
  start: CellPosition,
  end: CellPosition,
): CellSelection {
  const range = normalizeCellRange({ start, end });
  const contains = (outer: CellRange, inner: CellRange) =>
    cellRangeContains(outer, inner.start) && cellRangeContains(outer, inner.end);
  const ranges = selection.ranges.some((current) => contains(current, range))
    ? selection.ranges
    : [...selection.ranges.filter((current) => !contains(range, current)), range];
  const overrides = new Map(selection.overrides);
  for (const [key, { at }] of overrides) {
    if (cellRangeContains(range, at)) overrides.delete(key);
  }
  return { ranges, overrides };
}

function positionKey(at: CellPosition): string {
  return `${at.row}:${at.column}`;
}

export function isCellSelected(selection: CellSelection, at: CellPosition): boolean {
  return (
    selection.overrides.get(positionKey(at))?.selected ??
    selection.ranges.some((range) => cellRangeContains(range, at))
  );
}

export function toggleSelectedCell(selection: CellSelection, at: CellPosition): CellSelection {
  const key = positionKey(at);
  const overrides = new Map(selection.overrides);
  if (overrides.has(key)) overrides.delete(key);
  else overrides.set(key, { at, selected: !isCellSelected(selection, at) });
  return { ranges: selection.ranges, overrides };
}

interface RowInterval {
  startRow: number;
  endRow: number;
}

interface ColumnSelection {
  intervals: RowInterval[];
  removedRows: number[];
}

export function selectedVerticalRuns(selection: CellSelection): CellVerticalRun[] {
  const byColumn = new Map<number, ColumnSelection>();
  function getColumn(column: number): ColumnSelection {
    const existing = byColumn.get(column);
    if (existing) return existing;
    const created = { intervals: [], removedRows: [] };
    byColumn.set(column, created);
    return created;
  }

  for (const original of selection.ranges) {
    const { start, end } = normalizeCellRange(original);
    for (let column = start.column; column <= end.column; column += 1) {
      getColumn(column).intervals.push({ startRow: start.row, endRow: end.row });
    }
  }
  for (const { at, selected } of selection.overrides.values()) {
    const current = getColumn(at.column);
    if (selected) current.intervals.push({ startRow: at.row, endRow: at.row });
    else current.removedRows.push(at.row);
  }

  const runs: CellVerticalRun[] = [];
  for (const [column, { intervals, removedRows }] of [...byColumn].sort(
    ([left], [right]) => left - right,
  )) {
    intervals.sort((left, right) => left.startRow - right.startRow || left.endRow - right.endRow);
    removedRows.sort((left, right) => left - right);
    let removal = 0;

    function append(interval: RowInterval) {
      let startRow = interval.startRow;
      for (; removal < removedRows.length; removal += 1) {
        const removed = removedRows[removal];
        if (removed === undefined || removed > interval.endRow) break;
        if (removed < startRow) continue;
        if (removed > startRow) runs.push({ column, startRow, endRow: removed - 1 });
        startRow = removed + 1;
      }
      if (startRow <= interval.endRow) runs.push({ column, startRow, endRow: interval.endRow });
    }

    let current: RowInterval | undefined;
    for (const interval of intervals) {
      if (!current || interval.startRow > current.endRow + 1) {
        if (current) append(current);
        current = interval;
      } else {
        current.endRow = Math.max(current.endRow, interval.endRow);
      }
    }
    if (current) append(current);
  }
  return runs;
}

export function expandMergedRuns(
  runs: readonly CellVerticalRun[],
  spanAt: (column: number, row: number) => { start: number; end: number } | undefined,
): CellVerticalRun[] {
  // Runs are sorted by column and row. Including the complete endpoint spans can join runs.
  const expanded: CellVerticalRun[] = [];
  for (const { column, startRow, endRow } of runs) {
    const start = spanAt(column, startRow)?.start ?? startRow;
    const end = spanAt(column, endRow)?.end ?? endRow;
    const previous = expanded.at(-1);
    if (previous?.column === column && start <= previous.endRow + 1) {
      previous.endRow = Math.max(previous.endRow, end);
    } else {
      expanded.push({ column, startRow: start, endRow: end });
    }
  }
  return expanded;
}
