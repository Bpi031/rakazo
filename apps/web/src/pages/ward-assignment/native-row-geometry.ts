import type { SourceMerge } from "./source-geometry";
import type { WardXlsxStructureEdit } from "./ward-xlsx-structure";

type Row = { id: string };
type RowInterval = { start: number; end: number };

function rowMergeIntervals(rows: readonly Row[], merges: readonly SourceMerge[]) {
  const positions = new Map(rows.map(({ id }, index) => [id, index]));
  return merges.flatMap((merge) => {
    const start = positions.get(merge.rowIds[0] ?? "");
    const end = positions.get(merge.rowIds.at(-1) ?? "");
    return start === undefined || end === undefined ? [] : [{ merge, start, end }];
  });
}

export function extendThroughMergedRows(
  rows: readonly Row[],
  merges: readonly SourceMerge[],
  bounds: RowInterval,
): RowInterval {
  const intervals = rowMergeIntervals(rows, merges);
  let { start, end } = bounds;
  let changed = true;
  while (changed) {
    changed = false;
    for (const span of intervals) {
      if (span.start > end || span.end < start || (span.start >= start && span.end <= end))
        continue;
      start = Math.min(start, span.start);
      end = Math.max(end, span.end);
      changed = true;
    }
  }
  return { start, end };
}

export function boundarySplitsMergedRows(
  rows: readonly Row[],
  merges: readonly SourceMerge[],
  before: number,
) {
  return rowMergeIntervals(rows, merges).some(({ start, end }) => start < before && before <= end);
}

export function rowMergesAfterEdit(
  rows: readonly Row[],
  merges: readonly SourceMerge[],
  next: readonly Row[],
  edit: WardXlsxStructureEdit,
) {
  const inserted =
    edit.kind === "insert"
      ? next.slice(edit.start, edit.start + edit.count).map(({ id }) => id)
      : [];
  const deleted = new Set(
    edit.kind === "delete"
      ? rows.slice(edit.start, edit.start + edit.count).map(({ id }) => id)
      : [],
  );
  return rowMergeIntervals(rows, merges).flatMap(({ merge, start, end }) => {
    const rowIds = merge.rowIds.filter((id) => !deleted.has(id));
    if (inserted.length && start < edit.start && edit.start <= end)
      rowIds.splice(edit.start - start, 0, ...inserted);
    return rowIds.length * merge.columns.length > 1
      ? [{ columns: [...merge.columns], rowIds }]
      : [];
  });
}
