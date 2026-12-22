import type { AssignmentRow } from "./model";
import { columnLetters } from "./ward-xlsx-structure";

const dayMs = 86_400_000;
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function calendarDate(serial: number, date1904: boolean) {
  if (!Number.isInteger(serial) || serial < 0 || (!date1904 && serial <= 60)) return;
  const date = new Date((serial - (date1904 ? 24_107 : 25_569)) * dayMs);
  if (Number.isFinite(date.valueOf())) return date;
}

export function wardCalendarDayLabel(value: string, date1904: boolean) {
  const date = value && calendarDate(Number(value), date1904);
  return date ? String(date.getUTCDate()) : undefined;
}
/** Locate an unambiguous complete month of date-formatted cells in any row or column. */
export function findWardCalendar(
  rows: readonly AssignmentRow[],
  columns: readonly { key: string }[],
  date1904: boolean,
) {
  let match:
    | { calendarHeader: number; calendarWeekdayRow?: number; dailyColumns: string[] }
    | undefined;
  for (const [index, row] of rows.entries()) {
    for (const [columnIndex, { key }] of columns.entries()) {
      if (!row.sourceCells?.[key]?.dateNumberFormat || !row.cells[key]) continue;
      const serial = Number(row.cells[key]);
      const date = calendarDate(serial, date1904);
      if (date?.getUTCDate() !== 1) continue;
      const nextMonth = new Date(date.valueOf());
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 0);
      const length = nextMonth.getUTCDate();
      const keys = columns.slice(columnIndex, columnIndex + length).map((column) => column.key);
      if (
        keys.length !== length ||
        keys.some(
          (day, offset) =>
            !row.sourceCells?.[day]?.dateNumberFormat || Number(row.cells[day]) !== serial + offset,
        )
      )
        continue;
      if (match) return undefined;
      const calendarWeekdayRow = [index + 1, index - 1].find((candidate) => {
        const weekdayRow = rows[candidate];
        return (
          weekdayRow &&
          keys.every((day, offset) => {
            const expected = weekdays[(date.getUTCDay() + offset) % 7];
            const cell = weekdayRow.cells[day]?.trim() ?? "";
            const displayed = weekdayRow.sourceCells?.[day]?.text ?? cell;
            const formula =
              /^=TEXT\(\s*(\$?[A-Z]+\$?\d+)\s*,\s*"\s*(?:\[[^\]]+\])?\s*D{3,4}\s*"\s*\)$/i.exec(
                cell,
              );
            return (
              displayed.trim().toLowerCase() === expected?.toLowerCase() ||
              formula?.[1]?.replaceAll("$", "").toUpperCase() ===
                `${columnLetters(columnIndex + offset)}${index + 1}`
            );
          })
        );
      });
      match = {
        calendarHeader: index,
        dailyColumns: keys,
        ...(calendarWeekdayRow !== undefined && { calendarWeekdayRow }),
      };
    }
  }
  return match;
}

export function showWardCalendarDays(
  row: AssignmentRow,
  columns: readonly string[],
  date1904: boolean,
) {
  for (const key of columns) {
    const cell = row.sourceCells?.[key];
    const day = wardCalendarDayLabel(row.cells[key] ?? "", date1904);
    if (cell && day) cell.text = day;
  }
}
