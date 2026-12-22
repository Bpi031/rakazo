// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyWardXlsxStructure } from "./ward-xlsx-structure";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function document(root: string, body: string) {
  return new DOMParser().parseFromString(
    `<${root} xmlns="${ns}">${body}</${root}>`,
    "application/xml",
  );
}

function values(xml: Document, element: string, key: string) {
  return Array.from(xml.getElementsByTagNameNS(ns, element)).map((node) => node.getAttribute(key));
}

function formulas(xml: Document) {
  return Array.from(xml.getElementsByTagNameNS(ns, "f")).map((node) => node.textContent);
}

describe("XLSX structural edits", () => {
  it("moves formulas and styles on row insertion and updates dependent sheets and names", () => {
    const main = document(
      "worksheet",
      `
      <dimension ref="A1:AJ4"/>
      <sheetViews><sheetView workbookViewId="0"><pane xSplit="2" ySplit="3" topLeftCell="C4" state="frozen"/></sheetView></sheetViews>
      <sheetData>
        <row r="1"><c r="A1"><v>1</v></c></row>
        <row r="3" ht="23" customHeight="1"><c r="D3" s="5"><v>3</v></c><c r="E3"><v>4</v></c></row>
        <row r="4">
          <c r="D4" s="6"><f t="shared" si="0" ref="D4:E4">D3+$A$1</f><v>4</v></c>
          <c r="E4"><f t="shared" si="0"/><v>5</v></c>
          <c r="AJ4" s="18"><v>42</v></c>
        </row>
      </sheetData>
      <mergeCells count="1"><mergeCell ref="A1:B3"/></mergeCells>
      <conditionalFormatting sqref="D3:E4">
        <cfRule type="expression" priority="1" dxfId="2"><formula>COUNTIF(D3,"A1")</formula></cfRule>
      </conditionalFormatting>`,
    );
    const dependent = document(
      "worksheet",
      `
      <sheetData><row r="1"><c r="A1">
        <f>SUM('Main Ward'!D3:E4)+LOG10(10)+AA1</f>
      </c></row></sheetData>`,
    );
    const book = document(
      "workbook",
      `
      <definedNames>
        <definedName name="_xlnm.Print_Area" localSheetId="0">'Main Ward'!$A$1:$AJ$4</definedName>
        <definedName name="Old">#REF!</definedName>
      </definedNames>`,
    );
    applyWardXlsxStructure(
      [
        { name: "Main Ward", xml: main },
        { name: "Reference", xml: dependent },
      ],
      book,
      { sheet: 0, axis: "row", kind: "insert", start: 2, count: 1 },
    );
    expect(values(main, "row", "r")).toEqual(["1", "4", "5"]);
    expect(values(main, "row", "ht")).toEqual([null, "23", null]);
    expect(values(main, "c", "r")).toEqual(["A1", "D4", "E4", "D5", "E5", "AJ5"]);
    expect(values(main, "c", "s")).toEqual([null, "5", null, "6", null, "18"]);
    expect(values(main, "f", "t")).toEqual([null, null]);
    expect(formulas(main)).toEqual(["D4+$A$1", "E4+$A$1"]);
    expect(formulas(dependent)).toEqual(["SUM('Main Ward'!D4:E5)+LOG10(10)+AA1"]);
    expect(values(main, "mergeCell", "ref")).toEqual(["A1:B4"]);
    expect(values(main, "conditionalFormatting", "sqref")).toEqual(["D4:E5"]);
    expect(main.getElementsByTagNameNS(ns, "formula")[0]?.textContent).toBe('COUNTIF(D4,"A1")');
    expect(values(main, "pane", "ySplit")).toEqual(["4"]);
    expect(values(main, "pane", "topLeftCell")).toEqual(["C5"]);
    expect(book.getElementsByTagNameNS(ns, "definedName")[0]?.textContent).toBe(
      "'Main Ward'!$A$1:$AJ$5",
    );
  });

  it("moves an entire merged block and its conditional formatting to a valid destination", () => {
    const xml = document(
      "worksheet",
      `
      <sheetData>
        <row r="2"><c r="A2"><v>4</v></c></row>
        <row r="7" ht="20"><c r="A7" s="1"><v>2</v></c><c r="C7"><f>A7+A2</f><v>6</v></c></row>
        <row r="8"><c r="A8" s="1"/><c r="C8"><f>A8+A7</f><v>2</v></c></row>
        <row r="10"><c r="A10"><v>5</v></c></row>
      </sheetData>
      <mergeCells count="1"><mergeCell ref="A7:B8"/></mergeCells>
      <conditionalFormatting sqref="A4:A9"><cfRule type="expression" priority="1"><formula>A4&gt;0</formula></cfRule></conditionalFormatting>`,
    );
    applyWardXlsxStructure([{ name: "Ward", xml }], document("workbook", ""), {
      sheet: 0,
      axis: "row",
      kind: "move",
      start: 6,
      count: 2,
      before: 2,
    });
    expect(values(xml, "row", "r")).toEqual(["2", "3", "4", "10"]);
    expect(values(xml, "mergeCell", "ref")).toEqual(["A3:B4"]);
    expect(values(xml, "conditionalFormatting", "sqref")).toEqual(["A3:A4 A6:A9"]);
    expect(xml.getElementsByTagNameNS(ns, "formula")[0]?.textContent).toBe("A3>0");
    expect(formulas(xml)).toEqual(["A3+A2", "A4+A3"]);
  });

  it("splits relative formatting when moving two columns and preserves the referenced values", () => {
    const xml = document(
      "worksheet",
      `
      <cols><col min="5" max="6" width="16"/><col min="7" max="8" width="9"/></cols>
      <sheetData><row r="3" spans="5:8">
        <c r="E3" s="2"><v>5</v></c><c r="G3" s="3"><v>7</v></c>
      </row></sheetData>
      <conditionalFormatting sqref="E3:F3">
        <cfRule type="expression" dxfId="2" priority="1"><formula>E3&lt;&gt;G3</formula></cfRule>
      </conditionalFormatting>`,
    );
    applyWardXlsxStructure([{ name: "Ward", xml }], document("workbook", ""), {
      sheet: 0,
      axis: "column",
      kind: "move",
      start: 4,
      count: 2,
      before: 8,
    });
    expect(values(xml, "c", "r")).toEqual(["E3", "G3"]);
    expect(values(xml, "c", "s")).toEqual(["3", "2"]);
    expect(values(xml, "col", "width")).toEqual(["9", "16"]);
    expect(values(xml, "row", "spans")).toEqual([null]);
    expect(values(xml, "conditionalFormatting", "sqref")).toEqual(["G3:G3", "H3:H3"]);
    expect(values(xml, "cfRule", "priority")).toEqual(["1", "2"]);
    expect(
      Array.from(xml.getElementsByTagNameNS(ns, "formula")).map((node) => node.textContent),
    ).toEqual(["G3<>E3", "H3<>F3"]);
  });

  it("shrinks ranges on deletion and preserves existing Excel error tokens", () => {
    const xml = document(
      "worksheet",
      `
      <sheetData>
        <row r="3"><c r="A3"><v>5</v></c></row>
        <row r="5"><c r="B5"><f>SUM(A2:A5)+A3+IFERROR(#REF!,0)</f></c></row>
      </sheetData>`,
    );
    applyWardXlsxStructure([{ name: "Ward", xml }], document("workbook", ""), {
      sheet: 0,
      axis: "row",
      kind: "delete",
      start: 2,
      count: 1,
    });
    expect(values(xml, "c", "r")).toEqual(["B4"]);
    expect(formulas(xml)).toEqual(["SUM(A2:A4)+#REF!+IFERROR(#REF!,0)"]);
  });

  it("leaves every document unchanged if a move would split an existing merge", () => {
    const xml = document(
      "worksheet",
      `
      <sheetData><row r="5"><c r="A5"><v>10</v></c></row></sheetData>
      <mergeCells count="1"><mergeCell ref="A5:B7"/></mergeCells>`,
    );
    const book = document("workbook", "<definedNames/>");
    const before = [xml.documentElement.outerHTML, book.documentElement.outerHTML];
    expect(() =>
      applyWardXlsxStructure([{ name: "Ward", xml }], book, {
        sheet: 0,
        axis: "row",
        kind: "move",
        start: 5,
        count: 1,
        before: 1,
      }),
    ).toThrow(/merged cell/);
    expect([xml.documentElement.outerHTML, book.documentElement.outerHTML]).toEqual(before);
  });
});
