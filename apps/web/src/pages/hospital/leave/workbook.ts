import { strToU8, zipSync } from "fflate";
import type { LeaveCalendar } from "./calendar";
import { monthSheet, relNs, sheetNs, workbookStyles } from "./workbook-sheet";

const packageRels = "http://schemas.openxmlformats.org/package/2006/relationships";
const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml";
function relationships(targets: [type: string, path: string][]) {
  return `<Relationships xmlns="${packageRels}">${targets.map(([type, path], i) => `<Relationship Id="rId${i + 1}" Type="${relNs}/${type}" Target="${path}"/>`).join("")}</Relationships>`;
}

export function leaveWorkbook(calendar: LeaveCalendar, holidays: readonly string[] = []) {
  const { sheet, drawing, title, printArea } = monthSheet(calendar, holidays);
  const workbook = `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="${title}" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${printArea}</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">'${title}'!$1:$2</definedName></definedNames></workbook>`;
  const types = {
    "xl/workbook.xml": `${xlsxMime}.sheet.main+xml`,
    "xl/styles.xml": `${xlsxMime}.styles+xml`,
    "xl/worksheets/sheet1.xml": `${xlsxMime}.worksheet+xml`,
    ...(drawing
      ? {
          "xl/drawings/drawing1.xml": "application/vnd.openxmlformats-officedocument.drawing+xml",
        }
      : {}),
  };
  const parts: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(
      types,
    )
      .map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`)
      .join("")}</Types>`,
    "_rels/.rels": relationships([["officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": workbook,
    "xl/_rels/workbook.xml.rels": relationships([
      ["worksheet", "worksheets/sheet1.xml"],
      ["styles", "styles.xml"],
    ]),
    "xl/styles.xml": workbookStyles,
    "xl/worksheets/sheet1.xml": sheet,
  };
  if (drawing) {
    parts["xl/drawings/drawing1.xml"] = drawing;
    parts["xl/worksheets/_rels/sheet1.xml.rels"] = relationships([
      ["drawing", "../drawings/drawing1.xml"],
    ]);
  }
  return zipSync(
    Object.fromEntries(Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)])),
  );
}

export function downloadLeaveWorkbook(calendar: LeaveCalendar, holidays: readonly string[] = []) {
  const file = new Blob([new Uint8Array(leaveWorkbook(calendar, holidays))], {
    type: `${xlsxMime}.sheet`,
  });
  const url = URL.createObjectURL(file);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `Approved-leave-${calendar.month}-${calendar.scope === "annual" ? "annual-only" : "all-types"}.xlsx`;
    anchor.click();
  } finally {
    // Let browsers start consuming the Blob before releasing it.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
