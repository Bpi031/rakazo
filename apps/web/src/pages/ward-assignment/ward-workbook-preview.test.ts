// @vitest-environment jsdom
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { WardMonth } from "./model";
import { moveWardCellRange } from "./ward-cell-move";
import { createWardWorkbookPreview } from "./ward-workbook-preview";
import { exportWardXlsx, importWardXlsx } from "./ward-xlsx";

const workbookNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const officeRelationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRelationships = "http://schemas.openxmlformats.org/package/2006/relationships";
const worksheet = "xl/worksheets/ward.xml";

function novemberDay(day: number) {
  return String(Date.UTC(2026, 10, day) / 86_400_000 + 25_569);
}

function previewFixture() {
  return importWardXlsx(
    zipSync({
      "xl/workbook.xml": strToU8(`
        <workbook xmlns="${workbookNamespace}" xmlns:r="${officeRelationships}">
          <sheets><sheet name="Ward" sheetId="1" r:id="ward"/></sheets>
        </workbook>
      `),
      "xl/_rels/workbook.xml.rels": strToU8(`
        <Relationships xmlns="${packageRelationships}">
          <Relationship Id="ward" Type="${officeRelationships}/worksheet" Target="worksheets/ward.xml"/>
          <Relationship Id="styles" Type="${officeRelationships}/styles" Target="styles.xml"/>
        </Relationships>
      `),
      [worksheet]: strToU8(`
        <worksheet xmlns="${workbookNamespace}">
          <sheetData>
            <row r="1">
              <c r="A1"><v>1</v></c>
              <c r="B1" t="inlineStr"><is><t>Ward #</t></is></c>
              <c r="C1" t="inlineStr"><is><t>Other ward</t></is></c>
              <c r="D1"><v>${novemberDay(1)}</v></c>
              <c r="E1"><v>${novemberDay(2)}</v></c>
            </row>
            <row r="2">
              <c r="D2" t="str"><f t="shared" ref="D2:E2" si="0">TEXT(D1,"[$-en-us] ddd")</f><v> Sun</v></c>
              <c r="E2" t="str"><f t="shared" si="0"/><v> Mon</v></c>
              <c r="F2"><f>SUM(A1,A1*3)</f><v>4</v></c>
              <c r="G2"><f>UNSUPPORTED(A1)</f><v>11</v></c>
            </row>
          </sheetData>
          <conditionalFormatting sqref="B1:C1">
            <cfRule type="expression" dxfId="0" priority="1"><formula>COUNTIF(B1,"*#*")&gt;0</formula></cfRule>
            <cfRule type="expression" dxfId="1" priority="2"><formula>ISNUMBER(SEARCH("~*",B1))</formula></cfRule>
          </conditionalFormatting>
          <conditionalFormatting sqref="A1">
            <cfRule type="cellIs" operator="greaterThan" dxfId="0" priority="3"><formula>2</formula></cfRule>
          </conditionalFormatting>
        </worksheet>
      `),
      "xl/styles.xml": strToU8(`
        <styleSheet xmlns="${workbookNamespace}"><dxfs>
          <dxf><font><b/><i val="0"/></font></dxf>
          <dxf><fill><patternFill><bgColor rgb="FF6699CC"/></patternFill></fill></dxf>
        </dxfs></styleSheet>
      `),
    }),
    "ward.xlsx",
  );
}

function changeRow(month: WardMonth, rowIndex: number, edits: Record<string, string>) {
  return {
    ...month,
    sheets: month.sheets.map((sheet) => ({
      ...sheet,
      rows: sheet.rows.map((row, index) =>
        index === rowIndex ? { ...row, cells: { ...row.cells, ...edits } } : row,
      ),
    })),
  };
}

describe("Ward Assignment formula preview", () => {
  it("recalculates shared weekday formulas and arithmetic from live cells", () => {
    const imported = previewFixture();
    const initial = createWardWorkbookPreview(imported, {}, "2026-11")!;
    expect(initial.formula(0, 1, "E")).toBe('=TEXT(E1,"[$-en-us] ddd")');
    expect(initial.calculated(0, 1, "E")).toEqual({ text: " Mon", live: true });
    const edited = changeRow(imported, 0, { A: "3", E: novemberDay(5) });
    const preview = createWardWorkbookPreview(edited, {}, "2026-11")!;
    expect(preview.calculated(0, 1, "E")).toEqual({ text: " Thu", live: true });
    expect(preview.calculated(0, 1, "F")).toEqual({ text: "12", live: true });
  });

  it("reapplies relative conditional formatting on edits and honors explicit false font flags", () => {
    const imported = previewFixture();
    const initial = createWardWorkbookPreview(imported, {}, "2026-11")!;
    expect(initial.conditionalStyle(0, 0, "B")).toEqual({ bold: true, italic: false });
    expect(initial.conditionalStyle(0, 0, "C")).toBeUndefined();
    const preview = createWardWorkbookPreview(
      changeRow(imported, 0, { A: "3", B: "Ward", C: "Other ward # *" }),
      {},
      "2026-11",
    )!;
    expect(preview.conditionalStyle(0, 0, "A")).toEqual({ bold: true, italic: false });
    expect(preview.conditionalStyle(0, 0, "B")).toBeUndefined();
    expect(preview.conditionalStyle(0, 0, "C")).toEqual({
      bold: true,
      italic: false,
      backgroundColor: "#6699CC",
    });
  });

  it("keeps the cached value for formulas outside the browser calculation subset", () => {
    const preview = createWardWorkbookPreview(previewFixture(), {}, "2026-11")!;
    expect(preview.calculated(0, 1, "G")).toEqual({ text: "11", live: false });
  });

  it("evaluates the relocated references recorded by a cut", () => {
    const moved = moveWardCellRange(previewFixture(), {
      kind: "moveCells",
      sheet: 0,
      destinationSheet: 0,
      from: { row: 0, column: 3 },
      to: { row: 2, column: 6 },
      height: 1,
      width: 1,
    });
    const edited = changeRow(moved, 2, { G: novemberDay(3) });
    const preview = createWardWorkbookPreview(edited, {}, "2026-11")!;
    expect(preview.formula(0, 1, "D")).toBe('=TEXT(G3,"[$-en-us] ddd")');
    expect(preview.calculated(0, 1, "D")).toEqual({ text: " Tue", live: true });
  });

  it("keeps the other shared formulas when their original anchor is overwritten", () => {
    const edited = changeRow(previewFixture(), 1, { D: "Replaced" });
    const archive = unzipSync(exportWardXlsx(edited, "2026-11", {}));
    const xml = new DOMParser().parseFromString(strFromU8(archive[worksheet]!), "application/xml");
    expect(xml.querySelector('c[r="D2"] t')?.textContent).toBe("Replaced");
    const remaining = xml.querySelector('c[r="E2"] f');
    expect(remaining?.textContent).toBe('TEXT(E1,"[$-en-us] ddd")');
    expect(remaining?.hasAttribute("si")).toBe(false);
  });
});
