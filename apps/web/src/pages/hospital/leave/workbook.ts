import { downloadWorkbook, singleSheetWorkbook } from "../xlsx";
import type { LeaveCalendar } from "./calendar";
import { monthSheet, relNs, sheetNs, workbookStyles } from "./workbook-sheet";

export function leaveWorkbook(calendar: LeaveCalendar, holidays: readonly string[] = []) {
  const { sheet, drawing, title, printArea } = monthSheet(calendar, holidays);
  const workbook = `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="${title}" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${printArea}</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">'${title}'!$1:$2</definedName></definedNames></workbook>`;
  return singleSheetWorkbook(workbook, sheet, workbookStyles, drawing);
}

export function downloadLeaveWorkbook(calendar: LeaveCalendar, holidays: readonly string[] = []) {
  downloadWorkbook(
    leaveWorkbook(calendar, holidays),
    `Approved-leave-${calendar.month}-${calendar.scope === "annual" ? "annual-only" : "all-types"}.xlsx`,
  );
}
