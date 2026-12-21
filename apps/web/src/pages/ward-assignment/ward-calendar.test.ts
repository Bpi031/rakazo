import { describe, expect, it } from "vitest";
import type { AssignmentRow, WardSheet } from "./model";
import { firstDoctorRow } from "./model";
import { findWardCalendar } from "./ward-calendar";

const columns = Array.from({ length: 39 }, (_, index) => ({ key: `column-${index}` }));
const serial = Date.UTC(2028, 1, 1) / 86_400_000 + 25_569;

function row(index: number): AssignmentRow {
  return { id: `row-${index}`, corpId: null, cells: {} };
}

describe("native ward layout", () => {
  it("finds a date-formatted month in an arbitrary row and column without capturing later columns", () => {
    const rows = Array.from({ length: 16 }, (_, index) => row(index));
    const dates = rows[13]!;
    dates.sourceCells = {};
    for (const [offset, { key }] of columns.slice(2, 31).entries()) {
      dates.cells[key] = String(serial + offset);
      dates.sourceCells[key] = { dateNumberFormat: true };
    }
    dates.cells[columns[31]!.key] = "Unrelated notes";
    expect(findWardCalendar(rows, columns, false)).toEqual({
      calendarHeader: 13,
      dailyColumns: columns.slice(2, 31).map(({ key }) => key),
    });
  });

  it("ignores an equally long run of unformatted numeric values", () => {
    const dates = row(0);
    dates.cells = Object.fromEntries(
      columns.slice(8, 37).map(({ key }, offset) => [key, String(serial + offset)]),
    );
    expect(findWardCalendar([dates], columns, false)).toBeUndefined();
  });

  it("uses the explicit doctor row independently of the date band and its position", () => {
    const sheet: WardSheet = {
      id: "ward",
      name: "Ward",
      rows: Array.from({ length: 16 }, (_, index) => row(index)),
      source: {
        titleLines: [],
        native: {
          index: 0,
          columns: [],
          dailyColumns: [],
          leavePartners: {},
          frozenRows: 2,
          calendarHeader: 9,
        },
      },
      layout: { firstDoctorRowId: "row-4" },
    };
    expect(firstDoctorRow(sheet)).toBe(4);
    expect(firstDoctorRow({ ...sheet, rows: [row(-1), ...sheet.rows] })).toBe(5);
  });
});
