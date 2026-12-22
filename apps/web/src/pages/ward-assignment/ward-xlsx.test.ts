// @vitest-environment jsdom
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { moveWardCellRange } from "./ward-cell-move";
import {
  exportWardXlsx,
  importWardXlsx,
  refreshSavedWardStyles,
  rewriteWardPendingFormulas,
} from "./ward-xlsx";

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const officeRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
const types = "http://schemas.openxmlformats.org/package/2006/content-types";
const worksheet = "xl/worksheets/sheet1.xml";

function fixture() {
  return zipSync({
    "[Content_Types].xml": strToU8(
      `<Types xmlns="${types}"><Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>`,
    ),
    "xl/workbook.xml": strToU8(
      `<workbook xmlns="${main}" xmlns:r="${officeRels}"><sheets><sheet name="North Ward" sheetId="1" r:id="r01"/><sheet name="Reference" sheetId="2" r:id="r02"/></sheets><calcPr calcId="1"/></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships xmlns="${rels}"><Relationship Type="${officeRels}/worksheet" Id="r01" Target="worksheets/sheet1.xml"/><Relationship Type="${officeRels}/worksheet" Id="r02" Target="worksheets/sheet2.xml"/><Relationship Type="${officeRels}/calcChain" Id="r03" Target="calcChain.xml"/></Relationships>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet xmlns="${main}">
      <dimension ref="A1:J5"/>
      <sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" state="frozen" topLeftCell="B2"/></sheetView></sheetViews>
      <cols><col min="1" max="2" width="17" customWidth="1"/><col min="3" max="10" width="12" customWidth="1"/></cols>
      <sheetData>
        <row r="1"><c r="B1" t="inlineStr"><is><t>Resident</t></is></c><c r="C1" t="inlineStr"><is><t>Planned leave</t></is></c></row>
        <row r="2"><c r="J2"><v>37</v></c></row>
        <row r="3" ht="25"><c r="A3" t="inlineStr"><is><t>Area One</t></is></c><c r="B3" t="inlineStr"><is><t>Previous clinician</t></is></c><c r="J3" s="7"><f>IF(A3="Area One",J2,0)</f><v>37</v></c></row>
        <row r="4"><c r="A4"/><c r="B4" t="inlineStr"><is><t>Another clinician</t></is></c></row>
        <row r="5"><c r="A5" t="inlineStr"><is><t>Area Two</t></is></c></row>
      </sheetData>
      <mergeCells count="1"><mergeCell ref="A3:A4"/></mergeCells>
      <conditionalFormatting sqref="B3:C4"><cfRule type="expression" priority="1"><formula>LEN(B3)&gt;0</formula></cfRule></conditionalFormatting>
    </worksheet>`),
    "xl/worksheets/sheet2.xml": strToU8(
      `<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1"><f>'North Ward'!J3</f><v>37</v></c></row></sheetData></worksheet>`,
    ),
    "xl/calcChain.xml": strToU8(`<calcChain xmlns="${main}"><c r="J3" i="1"/></calcChain>`),
    "xl/printerSettings/source.bin": new Uint8Array([17, 48, 72, 0, 29]),
  });
}

function readXml(archive: Record<string, Uint8Array>, path: string) {
  return new DOMParser().parseFromString(strFromU8(archive[path]!), "application/xml");
}

describe("native Ward Assignment workbook", () => {
  it("returns the exact original package when imported and exported without edits", () => {
    const original = fixture();
    const imported = importWardXlsx(original, "ward.xlsx");
    expect(exportWardXlsx(imported, "2026-11", {})).toEqual(original);
  });

  it("adds a style part when formatting a workbook that had no stylesheet", () => {
    const imported = importWardXlsx(fixture(), "ward.xlsx");
    imported.sheets[0]!.rows[2]!.sourceCells!.A!.nativeFormat = {
      color: "#234567",
      backgroundColor: "#EEF0CC",
      italic: true,
      underline: true,
    };
    const saved = exportWardXlsx(imported, "2026-11", {});
    const archive = unzipSync(saved);
    expect(
      readXml(archive, "xl/_rels/workbook.xml.rels").querySelector('[Target="styles.xml"]'),
    ).not.toBeNull();
    expect(
      readXml(archive, "[Content_Types].xml").querySelector('[PartName="/xl/styles.xml"]'),
    ).not.toBeNull();
    expect(importWardXlsx(saved, "ward.xlsx").sheets[0]?.rows[2]?.sourceCells?.A).toMatchObject({
      color: "#234567",
      backgroundColor: "#EEF0CC",
      italic: true,
      underline: true,
    });
  });

  it("refreshes an older saved cell's source style without changing pending edits", () => {
    const initial = importWardXlsx(fixture(), "ward.xlsx");
    initial.sheets[0]!.rows[2]!.sourceCells!.A!.nativeFormat = {
      backgroundColor: "#CCFFFF",
      bold: true,
    };
    const workbook = importWardXlsx(exportWardXlsx(initial, "2026-12", {}), "ward.xlsx");
    delete workbook.nativeWorkbook!.styleVersion;
    const edited = workbook.sheets[0]!.rows[2]!;
    delete edited.sourceCells!.A!.backgroundColor;
    edited.sourceCells!.A!.nativeFormat = { italic: true, color: "#222222" };
    edited.cells.A = "Edited ward";

    const refreshed = refreshSavedWardStyles({
      version: 1,
      doctors: {},
      fields: [],
      months: { "2026-12": workbook },
    });

    const saved = refreshed.months["2026-12"]!.sheets[0]!.rows[2]!;
    expect(saved.cells.A).toBe("Edited ward");
    expect(saved.sourceCells!.A).toMatchObject({
      backgroundColor: "#CCFFFF",
      bold: true,
      nativeFormat: { italic: true, color: "#222222" },
    });
    expect(edited.sourceCells!.A!.backgroundColor).toBeUndefined();
  });

  it("cuts a merged block and updates dependent formulas without shifting the rest of the worksheet", () => {
    const imported = importWardXlsx(fixture(), "ward.xlsx");
    const moved = moveWardCellRange(imported, {
      kind: "moveCells",
      sheet: 0,
      destinationSheet: 0,
      from: { row: 2, column: 0 },
      to: { row: 3, column: 6 },
      width: 1,
      height: 2,
    });
    const archive = unzipSync(exportWardXlsx(moved, "2026-11", {}));
    const xml = readXml(archive, worksheet);
    expect(xml.querySelector("mergeCell")?.getAttribute("ref")).toBe("G4:G5");
    expect(xml.querySelector('c[r="G4"]')?.textContent).toBe("Area One");
    expect(xml.querySelector('c[r="A3"]')).toBeNull();
    expect(xml.querySelector('c[r="J3"] f')?.textContent).toBe('IF(G4="Area One",J2,0)');
  });

  it("keeps a cut formula bound to its original sheet and redirects formulas that referred to it", () => {
    const imported = importWardXlsx(fixture(), "ward.xlsx");
    const moved = moveWardCellRange(imported, {
      kind: "moveCells",
      sheet: 0,
      destinationSheet: 1,
      from: { row: 2, column: 9 },
      to: { row: 1, column: 0 },
      width: 1,
      height: 1,
    });
    const archive = unzipSync(exportWardXlsx(moved, "2026-11", {}));
    const first = readXml(archive, worksheet);
    const second = readXml(archive, "xl/worksheets/sheet2.xml");
    expect(first.querySelector('c[r="J3"]')).toBeNull();
    expect(second.querySelector('c[r="A1"] f')?.textContent).toBe("'Reference'!A2");
    expect(second.querySelector('c[r="A2"] f')?.textContent).toBe(
      `IF('North Ward'!A3="Area One",'North Ward'!J2,0)`,
    );
    expect(second.querySelector('c[r="A2"]')?.getAttribute("s")).toBe("7");
  });

  it("relocates pending formula references on the edited and companion sheets without changing imported text", () => {
    const imported = importWardXlsx(fixture(), "ward.xlsx");
    const [north, reference] = imported.sheets;
    const [first, second, third] = north!.rows;
    const originalFormula = third!.cells.J;
    const formulaRow = {
      ...second!,
      cells: { ...second!.cells, D: "=J2" },
    };
    const referenceRow = reference!.rows[0]!;
    const sheets = [
      { ...north!, rows: [first!, formulaRow, ...north!.rows.slice(2)] },
      {
        ...reference!,
        rows: [{ ...referenceRow, cells: { ...referenceRow.cells, B: "='North Ward'!J2" } }],
      },
    ];
    const edit = { kind: "move", sheet: 0, axis: "column", start: 9, count: 1, before: 3 } as const;
    const relocated = rewriteWardPendingFormulas(sheets, edit);
    expect(relocated[0]!.rows[1]!.cells.D).toBe("=D2");
    expect(relocated[1]!.rows[0]!.cells.B).toBe("='North Ward'!D2");
    expect(relocated[0]!.rows[2]!.cells.J).toBe(originalFormula);
    expect(formulaRow.cells.D).toBe("=J2");
  });

  it("retains a pending edit when its mapped formula text equals the old package formula", () => {
    const imported = importWardXlsx(fixture(), "ward.xlsx");
    const [sheet] = imported.sheets;
    const row = sheet!.rows[0]!;
    const [firstColumn] = sheet!.source!.native!.columns;
    const key = firstColumn!.key;
    const [firstSheet] = rewriteWardPendingFormulas(
      [
        {
          ...sheet!,
          rows: [
            {
              ...row,
              cells: { ...row.cells, [key]: "=D1" },
              sourceCells: { ...row.sourceCells, [key]: { nativeValue: "=A1" } },
            },
          ],
        },
      ],
      { kind: "move", sheet: 0, axis: "column", start: 3, count: 1, before: 0 },
    );
    expect(firstSheet!.rows[0]!.cells[key]).toBe("=A1");
    expect(firstSheet!.rows[0]!.sourceCells?.[key]?.nativeValue).toBeUndefined();
  });

  it("saves an edited row block, doctor and leave without dropping workbook geometry or package parts", () => {
    const original = fixture();
    const imported = importWardXlsx(original, "ward.xlsx");
    const [sheet, reference] = imported.sheets;
    const [first, second, third, fourth, fifth] = sheet!.rows;
    const edited = {
      ...imported,
      nativeWorkbook: {
        ...imported.nativeWorkbook!,
        edits: [
          { kind: "move" as const, sheet: 0, axis: "row" as const, start: 2, count: 2, before: 5 },
        ],
      },
      sheets: [
        {
          ...sheet!,
          layout: { ...sheet!.layout, doctorColumns: ["B"] },
          rows: [first!, second!, fifth!, { ...third!, slots: { B: "TEST-001" } }, fourth!],
        },
        reference!,
      ],
      plannedLeave: { "TEST-001": { 11: "PM" as const } },
    };
    const written = exportWardXlsx(edited, "2026-11", { "TEST-001": { name: "New clinician" } });
    const output = unzipSync(written);
    const document = readXml(output, worksheet);
    const cells = new Map(
      Array.from(document.getElementsByTagNameNS(main, "c")).map((cell) => [
        cell.getAttribute("r"),
        cell,
      ]),
    );
    expect(output["xl/printerSettings/source.bin"]).toEqual(
      unzipSync(original)["xl/printerSettings/source.bin"],
    );
    expect(output["xl/calcChain.xml"]).toBeUndefined();
    expect(
      readXml(output, "xl/workbook.xml")
        .getElementsByTagNameNS(main, "calcPr")[0]
        ?.getAttribute("fullCalcOnLoad"),
    ).toBe("1");
    expect(cells.get("B4")?.textContent).toBe("New clinician");
    expect(cells.get("C4")?.textContent).toBe("11PM");
    expect(cells.get("J4")?.getAttribute("s")).toBe("7");
    expect(cells.get("J4")?.getElementsByTagNameNS(main, "f")[0]?.textContent).toBe(
      'IF(A4="Area One",J2,0)',
    );
    expect(
      readXml(output, "xl/worksheets/sheet2.xml").getElementsByTagNameNS(main, "f")[0]?.textContent,
    ).toBe("'North Ward'!J4");
    expect(document.getElementsByTagNameNS(main, "mergeCell")[0]?.getAttribute("ref")).toBe(
      "A4:A5",
    );
    expect(
      document.getElementsByTagNameNS(main, "conditionalFormatting")[0]?.getAttribute("sqref"),
    ).toBe("B4:C5");
    expect(document.getElementsByTagNameNS(main, "formula")[0]?.textContent).toBe("LEN(B4)>0");
    expect(document.getElementsByTagNameNS(main, "pane")[0]?.getAttribute("xSplit")).toBe("1");
  });
});
