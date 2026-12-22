import type { AssignmentRow, WardMonth, WardSheet } from "./model";
import { createAssignmentRow, firstDoctorRow } from "./model";
import { rewriteWardPendingFormulas, validateWardXlsxEdits } from "./ward-xlsx";
import type { WardXlsxCellMove } from "./ward-xlsx-structure";

type Merge = NonNullable<NonNullable<WardSheet["source"]>["merges"]>[number];
type CellPayload = {
  value?: string;
  doctor?: string;
  appearance?: NonNullable<AssignmentRow["appearance"]>[string];
  source?: NonNullable<AssignmentRow["sourceCells"]>[string];
};

function rectangle(rows: readonly AssignmentRow[], keys: string[], row: number, height: number) {
  return {
    rows: new Set(rows.slice(row, row + height).map(({ id }) => id)),
    columns: new Set(keys),
  };
}

function affectedMerges(
  sheet: WardSheet,
  area: ReturnType<typeof rectangle>,
  skip: ReadonlySet<Merge> = new Set(),
) {
  const merges = new Set<Merge>();
  for (const merge of sheet.source?.merges ?? []) {
    if (
      skip.has(merge) ||
      !merge.rowIds.some((id) => area.rows.has(id)) ||
      !merge.columns.some((key) => area.columns.has(key))
    )
      continue;
    if (
      merge.rowIds.some((id) => !area.rows.has(id)) ||
      merge.columns.some((key) => !area.columns.has(key))
    )
      throw new Error("The selection must contain the entire merged cell.");
    merges.add(merge);
  }
  return merges;
}

function changeCells(
  rows: AssignmentRow[],
  keys: string[],
  rowIndex: number,
  height: number,
  entries?: CellPayload[][],
) {
  for (let rowOffset = 0; rowOffset < height; rowOffset++) {
    const index = rowIndex + rowOffset;
    const row = rows[index]!;
    const cells = { ...row.cells };
    const slots = { ...row.slots };
    const appearance = { ...row.appearance };
    const sourceCells = { ...row.sourceCells };
    for (const [offset, key] of keys.entries()) {
      const cell = entries?.[rowOffset]?.[offset];
      if (cell?.value !== undefined) cells[key] = cell.value;
      else delete cells[key];
      if (cell?.doctor) slots[key] = cell.doctor;
      else delete slots[key];
      if (cell?.appearance) appearance[key] = cell.appearance;
      else delete appearance[key];
      if (cell?.source) sourceCells[key] = cell.source;
      else delete sourceCells[key];
    }
    rows[index] = { ...row, cells, slots, appearance, sourceCells };
  }
}

function nativeColumnRoles(sheet: WardSheet, keys: string[], rowIndex: number) {
  const native = sheet.source!.native!;
  const firstBodyRow = firstDoctorRow(sheet);
  if (firstBodyRow === undefined || rowIndex < firstBodyRow) return keys.map(() => "cell");
  const doctors = new Set(sheet.layout?.doctorColumns);
  const leave = new Set(
    Object.entries(native.leavePartners)
      .filter(([doctor]) => doctors.has(doctor))
      .map(([, key]) => key),
  );
  return keys.map((key) => (doctors.has(key) ? "doctor" : leave.has(key) ? "leave" : "cell"));
}

function ensureLeavePairs(sheet: WardSheet, keys: string[], pastLastRow: number) {
  const native = sheet.source!.native!;
  const first = firstDoctorRow(sheet);
  if (first === undefined || pastLastRow <= first) return;
  const selected = new Set(keys);
  const pairs = Object.entries(native.leavePartners).filter(([doctor]) =>
    sheet.layout?.doctorColumns?.includes(doctor),
  );
  if (pairs.some(([doctor, leave]) => selected.has(doctor) !== selected.has(leave)))
    throw new Error("Select the doctor and the adjacent Planned Leave cells together.");
}

export function moveWardCellRange(month: WardMonth, edit: WardXlsxCellMove): WardMonth {
  const packageSource = month.nativeWorkbook;
  const from = month.sheets.find(({ source }) => source?.native?.index === edit.sheet);
  const to = month.sheets.find(({ source }) => source?.native?.index === edit.destinationSheet);
  if (!packageSource || !from?.source?.native || !to?.source?.native)
    throw new Error("Open both cut and destination sheets in the same workbook.");
  if (from === to && edit.from.row === edit.to.row && edit.from.column === edit.to.column)
    return month;

  const { height, width } = edit;
  const fromKeys = from.source.native.columns
    .slice(edit.from.column, edit.from.column + width)
    .map(({ key }) => key);
  const toKeys = to.source.native.columns
    .slice(edit.to.column, edit.to.column + width)
    .map(({ key }) => key);
  if (
    fromKeys.length !== width ||
    toKeys.length !== width ||
    edit.from.row + height > from.rows.length ||
    edit.to.row + height > 4_000
  )
    throw new Error("The cut range must fit inside the worksheet.");
  ensureLeavePairs(from, fromKeys, edit.from.row + height);
  ensureLeavePairs(to, toKeys, edit.to.row + height);

  const sourceMerges = affectedMerges(from, rectangle(from.rows, fromKeys, edit.from.row, height));
  const targetMerges = affectedMerges(
    to,
    rectangle(to.rows, toKeys, edit.to.row, height),
    from === to ? sourceMerges : undefined,
  );
  const payload = from.rows.slice(edit.from.row, edit.from.row + height).map((row, offset) => {
    const roles = nativeColumnRoles(from, fromKeys, edit.from.row + offset);
    const targetRoles = nativeColumnRoles(to, toKeys, edit.to.row + offset);
    if (roles.some((role, index) => role !== targetRoles[index]))
      throw new Error("Paste doctor and Planned Leave cells into matching columns.");
    return fromKeys.map(
      (key): CellPayload => ({
        value: row.cells[key],
        doctor: row.slots?.[key],
        appearance: row.appearance?.[key],
        source: row.sourceCells?.[key],
      }),
    );
  });
  const fromRows = [...from.rows];
  const toRows = from === to ? fromRows : [...to.rows];
  while (toRows.length < edit.to.row + height) toRows.push(createAssignmentRow());
  changeCells(fromRows, fromKeys, edit.from.row, height);
  changeCells(toRows, toKeys, edit.to.row, height, payload);

  const rowOffsets = new Map(
    from.rows.slice(edit.from.row, edit.from.row + height).map(({ id }, index) => [id, index]),
  );
  const columnOffsets = new Map(fromKeys.map((key, index) => [key, index]));
  const movedMerges = [...sourceMerges].map(({ rowIds, columns }) => ({
    rowIds: rowIds.map((id) => toRows[edit.to.row + rowOffsets.get(id)!]!.id),
    columns: columns.map((key) => toKeys[columnOffsets.get(key)!]!),
  }));
  const sheets = month.sheets.map((sheet) => {
    if (sheet !== from && sheet !== to) return sheet;
    return {
      ...sheet,
      rows: sheet === to ? toRows : fromRows,
      source: {
        ...sheet.source!,
        merges: [
          ...(sheet.source?.merges ?? []).filter(
            (merge) =>
              (sheet !== from || !sourceMerges.has(merge)) &&
              (sheet !== to || !targetMerges.has(merge)),
          ),
          ...(sheet === to ? movedMerges : []),
        ],
        native: { ...sheet.source!.native!, mergesEdited: true as const },
      },
    };
  });
  const edits = [...packageSource.edits, edit];
  validateWardXlsxEdits(packageSource, edits);
  return {
    ...month,
    nativeWorkbook: { ...packageSource, edits },
    sheets: rewriteWardPendingFormulas(sheets, edit),
  };
}
