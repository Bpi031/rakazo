import type { WardSheetSource } from "./model";
import type { WardXlsxStructureEdit } from "./ward-xlsx-structure";

type Native = NonNullable<WardSheetSource["native"]>;
type Column = Native["columns"][number];

export function moveColumnRange(
  edit: WardXlsxStructureEdit,
  columns: readonly Column[],
  inserted?: Column,
) {
  const next = [...columns];
  if (edit.kind === "insert" && inserted) next.splice(edit.start, 0, inserted);
  if (edit.kind === "delete") next.splice(edit.start, edit.count);
  if (edit.kind === "move") {
    const moved = next.splice(edit.start, edit.count);
    next.splice(edit.before > edit.start ? edit.before - edit.count : edit.before, 0, ...moved);
  }
  return next;
}

export function columnMergesAfterEdit(
  columns: readonly Column[],
  merges: readonly NonNullable<WardSheetSource["merges"]>[number][],
  next: readonly Column[],
  edit: WardXlsxStructureEdit,
) {
  const positions = new Map(columns.map(({ key }, index) => [key, index]));
  const nextPositions = new Map(next.map(({ key }, index) => [key, index]));
  const updated: NonNullable<WardSheetSource["merges"]> = [];
  for (const merge of merges) {
    const keys = merge.columns.filter((key) => nextPositions.has(key));
    const first = positions.get(merge.columns[0]!);
    const last = positions.get(merge.columns.at(-1)!);
    if (first === undefined || last === undefined) continue;
    if (edit.kind === "insert" && first < edit.start && edit.start <= last)
      keys.splice(
        edit.start - first,
        0,
        ...next.slice(edit.start, edit.start + edit.count).map(({ key }) => key),
      );
    keys.sort((a, b) => nextPositions.get(a)! - nextPositions.get(b)!);
    if (keys.length * merge.rowIds.length < 2) continue;
    const start = nextPositions.get(keys[0]!)!;
    if (
      keys.some((key, index) => nextPositions.get(key) !== start + index) ||
      (edit.kind === "move" && keys[0] !== merge.columns[0])
    )
      return null;
    updated.push({ columns: keys, rowIds: merge.rowIds });
  }
  return updated;
}

export function columnEditSplitsLeave(
  columns: readonly Column[],
  leavePartners: Native["leavePartners"],
) {
  const positions = new Map(columns.map(({ key }, position) => [key, position]));
  return Object.entries(leavePartners).some(([owner, leave]) => {
    const ownerPosition = positions.get(owner);
    const leavePosition = positions.get(leave);
    return (
      ownerPosition !== undefined &&
      leavePosition !== undefined &&
      leavePosition !== ownerPosition + 1
    );
  });
}
