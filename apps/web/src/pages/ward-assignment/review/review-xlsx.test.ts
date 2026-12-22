// @vitest-environment jsdom
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { importWardXlsx } from "../ward-xlsx";
import { exportReviewedWardXlsx } from "./review-xlsx";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const sheetPart = "xl/worksheets/sheet1.xml";
const nameCell = '<c r="A2" s="7" t="s"><v>0</v></c>';
const decoratedName = "Test Physican  # (R) * ";
const correctedName = "Test Physician  # (R) * ";
const worksheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${ns}">
  <dimension ref="A1:C4"/>
  <sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" state="frozen" topLeftCell="B2"/></sheetView></sheetViews>
  <cols><col min="1" max="3" width="17" customWidth="1" /></cols>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Intern # *</t></is></c><c r="B1"><v>2</v></c></row>
    <row r="2" ht="24" customHeight="1">${nameCell}<c r="C2"><f t="shared" ref="C2:C3" si="0">LEN(A2)</f><v>22</v></c></row>
    <row r="3"><c r="A3" s="7" t="s"><v>0</v></c><c r="C3"><f t="shared" si="0"/><v>22</v></c></row>
    <row r="4" ht="22" customHeight="1"/>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A3:B3"/></mergeCells>
  <conditionalFormatting sqref="A1:A4"><cfRule type="expression" priority="1"><formula>LEN(A2)&gt;0</formula></cfRule></conditionalFormatting>
</worksheet>`;

function fixture() {
  return zipSync({
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Ward" sheetId="12" r:id="rId3"/><sheet name="Reference" sheetId="1" r:id="rId2"/></sheets><calcPr calcId="191029" fullCalcOnLoad="0"/><extLst /></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId4" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId5" Type="${rel}/calcChain" Target="calcChain.xml"/></Relationships>`,
    ),
    "xl/sharedStrings.xml": strToU8(
      `<sst xmlns="${ns}"><si><r><rPr><b/></rPr><t>Test Physican</t></r><r><rPr><i/><color rgb="FFFF0000"/></rPr><t xml:space="preserve">  # (R) * </t></r></si></sst>`,
    ),
    "xl/calcChain.xml": strToU8(`<calcChain xmlns="${ns}"><c r="C2" i="12"/></calcChain>`),
    [sheetPart]: strToU8(worksheet),
    "xl/worksheets/sheet2.xml": strToU8(`<worksheet xmlns="${ns}"><sheetData/></worksheet>`),
    "xl/printerSettings/printerSettings1.bin": new Uint8Array([17, 48, 72, 0, 29]),
  });
}

function read(bytes: Uint8Array, path: string) {
  return strFromU8(unzipSync(bytes)[path]!);
}

describe("review workbook export", () => {
  it("keeps the original bytes when no value changes", () => {
    const input = fixture();
    expect(exportReviewedWardXlsx(input, [])).toBe(input);
    expect(
      exportReviewedWardXlsx(input, [{ sheetIndex: 0, row: 1, column: 0, value: decoratedName }]),
    ).toBe(input);
  });

  it("updates just the chosen name cell, preserving the suffix, formats and shared string", () => {
    const input = fixture();
    const saved = exportReviewedWardXlsx(input, [
      { sheetIndex: 0, row: 1, column: 0, value: correctedName },
    ]);
    const sheet = read(saved, sheetPart);
    const parsed = new DOMParser().parseFromString(sheet, "application/xml");
    const cell = parsed.querySelector('c[r="A2"]')!;
    expect(cell.getAttribute("s")).toBe("7");
    const runs = Array.from(cell.querySelectorAll("r"));
    expect(runs[0]?.textContent).toBe("Test Physician");
    expect(runs[0]?.querySelector("b")).not.toBeNull();
    expect(runs[1]?.textContent).toBe("  # (R) * ");
    expect(runs[1]?.querySelector("i")).not.toBeNull();
    expect(sheet.replace(/<c\b[^>]*\br="A2"[^>]*>[\s\S]*?<\/c>/, nameCell)).toBe(worksheet);
    const prior = unzipSync(input);
    const after = unzipSync(saved);
    expect(Object.keys(after).sort()).toEqual(Object.keys(prior).sort());
    for (const path of Object.keys(prior).filter((p) => p !== sheetPart && p !== "xl/workbook.xml"))
      expect(after[path]).toEqual(prior[path]);
    expect(read(saved, "xl/workbook.xml").replace(/<calcPr[^>]+\/>/, "<calcPr/>")).toBe(
      read(input, "xl/workbook.xml").replace(/<calcPr[^>]+\/>/, "<calcPr/>"),
    );
    expect(read(saved, "xl/workbook.xml")).toContain('fullCalcOnLoad="1"');
  });

  it("fills an empty leave cell inside its existing row and dimensions", () => {
    const input = fixture();
    const saved = exportReviewedWardXlsx(input, [
      { sheetIndex: 0, row: 1, column: 1, value: "2–7, 10 PM" },
    ]);
    const sheet = read(saved, sheetPart);
    expect(sheet.replace(/<c\b[^>]*\br="B2"[^>]*>[\s\S]*?<\/c>/, "")).toBe(worksheet);
    expect(importWardXlsx(saved, "patched.xlsx").sheets[0]?.rows[1]?.cells.B).toBe("2–7, 10 PM");
  });

  it("keeps the numeric type when correcting an existing numeric day", () => {
    const saved = exportReviewedWardXlsx(fixture(), [
      { sheetIndex: 0, row: 0, column: 1, value: "3" },
    ]);
    const sheet = new DOMParser().parseFromString(read(saved, sheetPart), "application/xml");
    const cell = sheet.querySelector('c[r="B1"]')!;
    expect(cell.hasAttribute("t")).toBe(false);
    expect(cell.querySelector("v")?.textContent).toBe("3");
  });

  it("writes typed numeric and Boolean values without changing their cell attributes", () => {
    const saved = exportReviewedWardXlsx(fixture(), [
      { sheetIndex: 0, row: 0, column: 1, value: "2.5", excel: { type: "number", value: "2.5" } },
      { sheetIndex: 0, row: 1, column: 0, value: "TRUE", excel: { type: "boolean", value: "1" } },
    ]);
    const sheet = new DOMParser().parseFromString(read(saved, sheetPart), "application/xml");
    expect(sheet.querySelector('c[r="B1"] v')?.textContent).toBe("2.5");
    const cell = sheet.querySelector('c[r="A2"]')!;
    expect(cell.getAttribute("s")).toBe("7");
    expect(cell.getAttribute("t")).toBe("b");
    expect(cell.querySelector("v")?.textContent).toBe("1");
  });

  it("refuses to overwrite the follower of a shared formula", () => {
    const input = fixture();
    expect(
      importWardXlsx(input, "original.xlsx").sheets[0]?.rows[2]?.sourceCells?.C?.reviewReadOnly,
    ).toBe(true);
    expect(() =>
      exportReviewedWardXlsx(input, [{ sheetIndex: 0, row: 2, column: 2, value: "blocked" }]),
    ).toThrow("contains an Excel formula");
  });

  it("refuses to write into the hidden follower of a merged cell", () => {
    expect(() =>
      exportReviewedWardXlsx(fixture(), [{ sheetIndex: 0, row: 2, column: 1, value: "blocked" }]),
    ).toThrow("inside a merged cell");
  });
});
