import type { AssignmentRow, WardDemo } from "./model";
import {
  assignmentDoctorIds,
  firstDoctorRow,
  isWardMonthKey,
  plannedLeaveKeys,
  replaceWardMonth,
  withDoctorRanks,
} from "./model";
import { daysInMonth } from "./planned-leave";
import { findWardCalendar } from "./ward-calendar";
import { excelColumnName } from "./ward-xlsx";

export type { SheetLayout, VerticalMerge } from "./model";

export function previousMonthKey(month: string): string {
  if (!isWardMonthKey(month) || month === "0000-01")
    throw new Error("Choose a valid roster month.");
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5));
  const previousYear = String(number === 1 ? year - 1 : year).padStart(4, "0");
  const previousMonth = String(number === 1 ? 12 : number - 1).padStart(2, "0");
  return `${previousYear}-${previousMonth}`;
}

export function canCopyPreviousMonth(state: WardDemo, month: string): boolean {
  if (!isWardMonthKey(month) || month === "0000-01") return false;
  const target = state.months[month];
  const previous = state.months[previousMonthKey(month)];
  return (
    (!target || target.hasOnlyPlannedLeave === true) && !!previous && !previous.hasOnlyPlannedLeave
  );
}

export function copyPreviousMonth(state: WardDemo, month: string): WardDemo {
  const fromMonth = previousMonthKey(month);
  const previous = state.months[fromMonth];
  const target = state.months[month];
  if (target && !target.hasOnlyPlannedLeave) throw new Error("This month already has a workbook.");
  if (!previous || previous.hasOnlyPlannedLeave)
    throw new Error("No workbook is available for the previous month.");

  const source = withDoctorRanks(previous);
  const sheets = structuredClone(source.sheets);
  for (const sheet of sheets) {
    if (sheet.source) sheet.source.titleLines = [];
    const native = sheet.source?.native;
    const leaveColumns = native
      ? Object.values(native.leavePartners)
      : Object.values(plannedLeaveKeys);
    const firstBody = firstDoctorRow(sheet);
    for (const row of sheet.rows.slice(firstBody ?? sheet.rows.length)) {
      for (const key of leaveColumns) {
        delete row.cells[key];
        const original = row.sourceCells?.[key];
        if (original) delete original.text;
      }
    }
    const calendar =
      native && findWardCalendar(sheet.rows, native.columns, native.calendarDate1904 === true);
    if (native && calendar) {
      native.calendarHeader = calendar.calendarHeader;
      native.calendarWeekdayRow = calendar.calendarWeekdayRow;
      native.dailyColumns = calendar.dailyColumns;
      rollCalendarForward(
        sheet,
        fromMonth,
        month,
        Math.max(
          firstBody ?? 0,
          (native.calendarWeekdayRow ?? native.calendarHeader) + 1,
          native.calendarHeader + 1,
        ),
      );
    } else if (native) {
      native.calendarHeader = undefined;
      native.calendarWeekdayRow = undefined;
      native.dailyColumns = [];
    }
  }
  const specialLayout = previous.specialLayout && structuredClone(previous.specialLayout);
  if (specialLayout) {
    delete specialLayout.merges;
    delete specialLayout.autoMergeBlocked;
  }
  const assigned = new Set(sheets.flatMap((sheet) => sheet.rows.flatMap(assignmentDoctorIds)));
  const doctorRanks = Object.fromEntries(
    Object.entries(source.doctorRanks ?? {})
      .filter(([id]) => assigned.has(id))
      .map(([id, ranks]) => [id, [...ranks]]),
  );

  return replaceWardMonth(state, month, {
    sheets,
    special: [],
    ...(specialLayout && { specialLayout }),
    plannedLeave: target?.plannedLeave ?? {},
    doctorRanks,
    ...(source.nativeWorkbook && { nativeWorkbook: source.nativeWorkbook }),
    ...(source.groupLeads && { groupLeads: structuredClone(source.groupLeads) }),
  });
}

function rollCalendarForward(
  sheet: WardMonthSheet,
  previous: string,
  next: string,
  firstBody: number,
) {
  const native = sheet.source!.native!;
  const dayRow = sheet.rows[native.calendarHeader!];
  if (!dayRow) return;
  const previousStart = Date.parse(`${previous}-01T00:00:00Z`);
  const nextStart = Date.parse(`${next}-01T00:00:00Z`);
  const nextSerial = nextStart / 86_400_000 + (native.calendarDate1904 ? 24_107 : 25_569);
  const [first] = native.dailyColumns;
  if (!first) return;
  const start = Number(dayRow.cells[first]);
  const currentCount = native.dailyColumns.findIndex(
    (key, offset) => Number(dayRow.cells[key]) !== start + offset,
  );
  const oldDays = currentCount < 0 ? native.dailyColumns.length : currentCount;
  const newDays = daysInMonth(next);
  const weekdayRow =
    native.calendarWeekdayRow === undefined ? undefined : sheet.rows[native.calendarWeekdayRow];
  const lastExisting = native.dailyColumns[oldDays - 1];
  while (native.dailyColumns.length < newDays) {
    const last = native.columns.findIndex(({ key }) => key === native.dailyColumns.at(-1));
    const nextColumn = native.columns[last + 1];
    if (nextColumn) {
      const key = nextColumn.key;
      const reservedRows = new Set(sheet.rows.slice(native.calendarHeader).map(({ id }) => id));
      if (
        sheet.rows.some((row) => row.cells[key] || row.slots?.[key]) ||
        sheet.source?.merges?.some(
          (merge) => merge.columns.includes(key) && merge.rowIds.some((id) => reservedRows.has(id)),
        )
      )
        throw new Error(`The next calendar column in ${sheet.name} is already in use.`);
      native.dailyColumns.push(key);
      continue;
    }
    const key = `calendar-column-${native.columns.length + 1}`;
    const reference = native.columns.find(({ key }) => key === lastExisting);
    native.columns.push({ key, width: reference?.width ?? 67 });
    native.dailyColumns.push(key);
  }
  const dateColumns = native.dailyColumns.slice(0, Math.max(oldDays, newDays));
  for (const [offset, key] of dateColumns.entries()) {
    if (offset >= oldDays && sheet.rows.some((row) => !!row.cells[key]))
      throw new Error(`The next calendar column in ${sheet.name} is already in use.`);
    if (offset >= oldDays && lastExisting) {
      for (const row of sheet.rows) {
        const style = row.sourceCells?.[lastExisting];
        if (style) {
          row.sourceCells ??= {};
          row.sourceCells[key] = { ...style, nativeValue: "", text: "" };
        }
      }
    }
    if (offset < newDays) dayRow.cells[key] = String(nextSerial + offset);
    else delete dayRow.cells[key];
    if (weekdayRow) {
      if (offset >= newDays) delete weekdayRow.cells[key];
      else if (!weekdayRow.cells[key]?.startsWith("=")) {
        const address = excelColumnName(native.columns.findIndex((column) => column.key === key));
        weekdayRow.cells[key] = `=TEXT(${address}${native.calendarHeader! + 1},"ddd")`;
      }
    }
    for (const row of sheet.rows.slice(firstBody)) {
      if (row.cells[key] && !row.cells[key].startsWith("=")) delete row.cells[key];
    }
  }
  const englishMonth = (time: number, month: "short" | "long") =>
    new Intl.DateTimeFormat("en", { year: "numeric", month, timeZone: "UTC" }).format(time);
  for (const row of sheet.rows.slice(0, native.calendarHeader)) {
    for (const [key, value] of Object.entries(row.cells)) {
      const format = (["short", "long"] as const).find(
        (style) => value.trim() === englishMonth(previousStart, style),
      );
      if (format) row.cells[key] = englishMonth(nextStart, format);
    }
  }
}

type WardMonthSheet = WardDemo["months"][string]["sheets"][number];

export function groupStartRows(
  rows: readonly AssignmentRow[],
  fieldId?: string,
): ReadonlyMap<number, string> {
  const starts = new Map<number, string>();
  if (!fieldId) return starts;
  let previous: string | undefined;
  for (const [index, row] of rows.entries()) {
    const value = row.cells[fieldId]?.trim();
    if (value && value !== previous) starts.set(index, value);
    previous = value;
  }
  return starts;
}
