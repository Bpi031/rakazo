import type { HospitalWardDoctor } from "@rakazo/contracts";
import { rosterParticipation } from "@rakazo/contracts";
import { strToU8, zipSync } from "fflate";
import type { WardMonth } from "../../ward-assignment/model";
import type { ReviewAnalysis, ReviewCell } from "../../ward-assignment/review/review-types";
import { excelColumnName } from "../../ward-assignment/ward-xlsx";

export const workbookMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function contactRows(
  month: string,
  doctors: readonly HospitalWardDoctor[],
  workbook: WardMonth,
  analysis: Pick<ReviewAnalysis, "assignments">,
) {
  const byDoctor = new Map(doctors.map((d) => [d.corpId, [] as string[]]));
  const sheets = new Map(
    workbook.sheets.map((sheet, i) => [sheet.source?.native?.index ?? i, sheet.name]),
  );
  function address({ sheetIndex, row, column }: ReviewCell) {
    const name = sheets.get(sheetIndex);
    if (!name) throw new Error("Could not locate a reviewed worksheet.");
    return `'${name.replaceAll("'", "''")}'!${excelColumnName(column)}${row + 1}`;
  }
  if (!analysis.assignments.length)
    throw new Error("Confirm which doctors appear in the workbook before sharing it.");
  for (const { corpId, cell } of analysis.assignments) {
    const entry = byDoctor.get(corpId);
    if (!entry) throw new Error("A linked doctor is no longer in the shared directory.");
    entry.push(address(cell));
  }
  return [
    [
      "Month",
      "Corp ID",
      "Name",
      "Team",
      "Priority",
      "Eligible call",
      "Participation",
      "Position",
      "Specialty",
      "Senior",
      "Ward Assignment locations",
      "Monthly participation confirmed",
      "Found in Ward Assignment",
    ],
    ...doctors.map((doctor) => {
      const {
        corpId,
        name,
        team,
        priority,
        eligibleCall,
        participation,
        position,
        specialty,
        senior,
      } = doctor;
      const names = byDoctor.get(corpId)!;
      return [
        month,
        corpId,
        name,
        team,
        priority,
        eligibleCall,
        rosterParticipation(participation),
        position,
        specialty,
        senior ? "Yes" : "No",
        names.join(", "),
        !participation || doctor.monthConfirmed === false ? "No" : "Yes",
        names.length ? "Yes" : "No",
      ];
    }),
  ];
}

function inlineCell(value: string, address: string) {
  if (!value) return "";
  if (
    value.length > 32767 ||
    !/^[\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]*$/u.test(value)
  )
    throw new Error(`Doctor locations cell ${address} cannot be saved in Excel.`);
  const text = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

export function contactWorkbook(
  month: string,
  doctors: readonly HospitalWardDoctor[],
  workbook: WardMonth,
  analysis: Pick<ReviewAnalysis, "assignments">,
) {
  const rows = contactRows(month, doctors, workbook, analysis);
  const body = rows
    .map(
      (row, i) =>
        `<row r="${i + 1}">${row.map((value, j) => inlineCell(value, excelColumnName(j) + (i + 1))).join("")}</row>`,
    )
    .join("");
  const cols = [13, 17, 28, 12, 12, 20, 16, 18, 20, 12, 48, 25, 25]
    .map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`)
    .join("");
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkg = "http://schemas.openxmlformats.org/package/2006";
  const relationship = (type: string, target: string) =>
    strToU8(
      `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`,
    );
  return zipSync({
    "[Content_Types].xml": strToU8(
      `<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    ),
    "_rels/.rels": relationship("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": strToU8(
      `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Doctor locations" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": relationship("worksheet", "worksheets/sheet1.xml"),
    "xl/worksheets/sheet1.xml": strToU8(
      `<worksheet xmlns="${ns}"><sheetViews><sheetView workbookViewId="0"><pane xSplit="3" ySplit="1" topLeftCell="D2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:M${rows.length}"/></worksheet>`,
    ),
  });
}
