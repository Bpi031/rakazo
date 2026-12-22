// @vitest-environment jsdom
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { WardDemo } from "./model";
import {
  buildWardAgentContactList,
  buildWardAgentContactListFromLayout,
  prepareWardAgentXlsx,
  WARD_AGENT_ADDITIONAL_SHEET_ID,
  wardAgentContactListCells,
} from "./ward-agent-export";
import { exportWardXlsx, importWardXlsx } from "./ward-xlsx";

function workbook(): WardDemo {
  return {
    version: 1,
    doctors: {
      "100": { corpId: "100", name: "Alex Test", aliases: [] },
      "200": { corpId: "200", name: "Blair Test", aliases: [] },
      "300": { corpId: "300", name: "Casey Test", aliases: [] },
    },
    fields: [],
    months: {
      "2026-11": {
        sheets: [
          {
            id: "ward",
            name: "Ward",
            layout: { doctorColumns: ["resident"] },
            rows: [
              { id: "one", corpId: null, cells: {}, slots: { resident: "100" } },
              { id: "two", corpId: null, cells: {}, slots: { resident: "100" } },
            ],
          },
        ],
        special: [
          { id: "repeat", corpId: "100", cells: {} },
          { id: "extra", corpId: "200", cells: {} },
        ],
        plannedLeave: {
          "100": { 7: "AM", 1: "full", 2: "full", 19: "PM" },
          "300": { 10: "full" },
        },
      },
      "2026-12": {
        sheets: [],
        special: [],
        plannedLeave: { "200": { 19: "AM" } },
      },
    },
  };
}

describe("Ward Assignment Agent contacts", () => {
  it("merges repeat occurrences, includes inactive contacts, and uses only the selected month", () => {
    const result = buildWardAgentContactListFromLayout(workbook(), "2026-11", (sheet, row) => {
      if (sheet === "ward" && ["one", "two"].includes(row)) {
        return { sheetName: "Ward's list", address: "E7:E8" };
      }
      if (sheet === WARD_AGENT_ADDITIONAL_SHEET_ID && row === "extra") {
        return { sheetName: "Additional doctors", address: "A2" };
      }
    });

    expect(result.issues).toEqual([]);
    expect(wardAgentContactListCells(result).slice(1)).toEqual([
      ["100", "Alex Test", "Yes", "'Ward''s list'!E7:E8", "1, 2", "7", "19"],
      ["200", "Blair Test", "Yes", "'Additional doctors'!A2", "", "", ""],
      ["300", "Casey Test", "No", "", "10", "", ""],
    ]);
  });

  it("keeps an unconfirmed name and its ambiguous leave out of the verified attachment", () => {
    const result = buildWardAgentContactList(workbook(), "2026-11", [
      {
        sheetName: "Ward",
        address: "E8",
        rawText: "Alex Test / Blair Test",
        rawPlannedLeave: "1-8",
        leaveAddress: "F8",
      },
    ]);
    expect(result.issues.map(({ kind }) => kind)).toEqual([
      "unresolved-leave",
      "unresolved-doctor",
    ]);
    expect(result.issues[0]).toMatchObject({ location: { sheetName: "Ward", address: "F8" } });
    expect(result.rows.every(({ participates }) => !participates)).toBe(true);
    expect(() => wardAgentContactListCells(result)).toThrow(/Review unresolved.*Ward!F8.*Ward!E8/u);
  });

  it("rejects competing IDs at the same location, placeholder contacts and conflicting leave", () => {
    const state = workbook();
    state.doctors["PREVIEW-0001"] = { corpId: "PREVIEW-0001", name: "Preview Test", aliases: [] };
    state.months["2026-11"]!.plannedLeave = {
      "100": ["1-2", "2 PM"],
      "200": { 31: "full" },
      missing: { 1: "AM" },
    };
    const result = buildWardAgentContactList(state, "2026-11", [
      { sheetName: "Ward", address: "E8", corpId: "100" },
      { sheetName: "Ward", address: "E8", corpId: "200" },
      { sheetName: "Ward", address: "E9", corpId: "PREVIEW-0001" },
    ]);
    expect(result.issues.map(({ kind }) => kind)).toEqual([
      "unverified-contact",
      "conflicting-assignment",
      "unknown-doctor",
      "unconfirmed-leave",
      "unconfirmed-leave",
      "unknown-leave-doctor",
    ]);
    expect(result.rows.map(({ corpId }) => corpId)).toEqual(["100", "200", "300"]);
    expect(() => wardAgentContactListCells(result)).toThrow(/Review unresolved/);
  });

  it("reports a referenced doctor slot that the worksheet writer did not locate", () => {
    const result = buildWardAgentContactListFromLayout(workbook(), "2026-11", () => undefined);
    expect(result.issues).toContainEqual({
      kind: "missing-location",
      sheetId: "ward",
      rowId: "one",
      columnKey: "resident",
    });
  });

  it("deduplicates absolute addresses and rejects locations outside the worksheet", () => {
    const result = buildWardAgentContactList(workbook(), "2026-11", [
      { sheetName: "Ward", address: "E8", corpId: "100" },
      { sheetName: "Ward", address: "$e$8", corpId: "100" },
      { sheetName: "Ward", address: "XFE3", corpId: "200" },
    ]);
    expect(result.rows[0]?.locations).toEqual([{ sheetName: "Ward", address: "E8" }]);
    expect(result.issues).toEqual([
      { kind: "invalid-location", location: { sheetName: "Ward", address: "XFE3" }, text: "200" },
    ]);
  });

  it("gets native merge and Additional doctors coordinates from their exported row order", () => {
    const state = workbook();
    const current = state.months["2026-11"]!;
    current.nativeWorkbook = { fileName: "sample.xlsx", bytes: new Uint8Array(), edits: [] };
    current.sheets[0] = {
      id: "ward",
      name: "Ward",
      layout: { doctorColumns: ["B"] },
      source: {
        titleLines: [],
        native: {
          index: 0,
          columns: ["A", "B", "C"].map((key) => ({ key, width: 100 })),
          dailyColumns: [],
          frozenRows: 2,
          leavePartners: { B: "C" },
        },
        merges: [
          { columns: ["A", "B", "C"], rowIds: ["section"] },
          { columns: ["B"], rowIds: ["one", "two"] },
        ],
      },
      rows: [
        { id: "top", corpId: null, cells: {} },
        { id: "heading", corpId: null, cells: { B: "Resident", C: "Planned leave" } },
        { id: "section", corpId: null, cells: { B: "Group heading in a merged band" } },
        { id: "one", corpId: null, slots: { B: "100" }, cells: { C: "11–12" } },
        { id: "two", corpId: null, cells: {} },
      ],
    };

    delete current.plannedLeave!["100"];
    expect(prepareWardAgentXlsx(state, "2026-11").issues).toEqual([
      { kind: "unresolved-leave", location: { sheetName: "Ward", address: "C4" }, text: "11–12" },
    ]);
    current.plannedLeave!["100"] = {};
    const result = prepareWardAgentXlsx(state, "2026-11");
    expect(result.issues).toEqual([]);
    expect(wardAgentContactListCells(result).slice(1)).toEqual([
      ["100", "Alex Test", "Yes", "'Ward'!B4:B5", "", "", ""],
      ["200", "Blair Test", "Yes", "'Additional doctors'!A2", "", "", ""],
      ["300", "Casey Test", "No", "", "10", "", ""],
    ]);
  });

  it("puts confirmed people and dates into a single native workbook attachment", () => {
    const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const bytes = zipSync({
      "[Content_Types].xml": strToU8(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      ),
      "xl/workbook.xml": strToU8(
        `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><sheets><sheet name="Ward" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        `<worksheet xmlns="${sheetNs}"><sheetData><row r="2"><c r="A2" t="inlineStr"><is><t>Alex Test</t></is></c></row></sheetData></worksheet>`,
      ),
    });
    const month = "2026-11";
    const state = workbook();
    const current = importWardXlsx(bytes, "input.xlsx");
    const sheet = current.sheets[0]!;
    sheet.layout = { doctorColumns: ["A"], firstDoctorRowId: sheet.rows[1]!.id };
    sheet.rows[1]!.slots = { A: "100" };
    current.special = state.months[month]!.special;
    current.plannedLeave = { "100": { 5: "PM" } };
    state.months[month] = current;

    const table = wardAgentContactListCells(prepareWardAgentXlsx(state, month));
    const output = exportWardXlsx(current, month, state.doctors, table);
    const opened = importWardXlsx(output, "attachment.xlsx");
    expect(opened.sheets.map((entry) => entry.name)).toEqual([
      "Ward",
      "Additional doctors",
      "Doctor Contact List",
    ]);
    expect(opened.sheets[1]?.rows[1]?.cells.A).toBe("Blair Test");
    expect(opened.sheets[2]?.rows[1]?.cells).toMatchObject({
      A: "100",
      C: "Yes",
      D: "'Ward'!A2",
      G: "5",
    });
    expect(opened.sheets[2]?.rows[3]?.cells).toMatchObject({ A: "300", C: "No" });
  });
});
