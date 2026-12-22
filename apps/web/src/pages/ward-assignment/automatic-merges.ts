import type { AssignmentRow, VerticalMerge } from "./model";
import { indexVerticalMerges } from "./sheet-viewport";

interface AutomaticMergeOptions {
  rows: readonly AssignmentRow[];
  columns: readonly { key: string; identity: (row: AssignmentRow) => string | undefined }[];
  groupStarts: ReadonlyMap<number, string>;
  manual?: readonly VerticalMerge[];
  unmerged?: readonly { columnKey: string; rowId: string }[];
}

export function automaticVerticalMerges({
  rows,
  columns,
  groupStarts,
  manual,
  unmerged,
}: AutomaticMergeOptions): VerticalMerge[] {
  if (rows.length < 2 || !columns.length) return [];
  const manualSpans = indexVerticalMerges(rows, manual);
  const splitRows = new Map<string, Set<string>>();
  for (const { columnKey, rowId } of unmerged ?? []) {
    const splits = splitRows.get(columnKey) ?? new Set<string>();
    splits.add(rowId);
    splitRows.set(columnKey, splits);
  }

  const merges: VerticalMerge[] = [];
  for (const column of columns) {
    const spans = manualSpans.get(column.key);
    const splits = splitRows.get(column.key);
    let start = 0;
    let previous: string | undefined;

    function append(end: number) {
      if (!previous || end - start < 2) return;
      merges.push({
        columnKey: column.key,
        rowIds: rows.slice(start, end).map(({ id }) => id),
      });
    }

    for (const [index, row] of rows.entries()) {
      const identity = spans?.has(index) || splits?.has(row.id) ? undefined : column.identity(row);
      if (identity === previous && !groupStarts.has(index)) continue;
      append(index);
      start = index;
      previous = identity;
    }
    append(rows.length);
  }
  return merges;
}
