// @vitest-environment jsdom
import type { HospitalWardDoctor } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { WardMonth } from "../../ward-assignment/model";
import { analyzeWardNames } from "../../ward-assignment/review/review-analysis";
import { emptyDraft } from "../../ward-assignment/review/review-session";
import { importWardXlsx } from "../../ward-assignment/ward-xlsx";
import { contactWorkbook } from "./contact-workbook";

const month = "2031-06";
const primary: HospitalWardDoctor = {
  corpId: "A",
  name: "River Lee",
  aliases: ["R. Lee"],
  team: "Team B",
  priority: "2",
  eligibleCall: "A & B",
  participation: "Out2",
  position: "MO",
  specialty: "Medicine",
  senior: false,
};
const second: HospitalWardDoctor = {
  ...primary,
  corpId: "B",
  name: "Alex Tan",
  aliases: [],
};
const staff = [primary, second];
function book(...sheets: string[][]): WardMonth {
  return {
    special: [],
    sheets: sheets.map((lines, index) => ({
      id: `page-${index}`,
      name: index === 0 ? "Sun's ward" : "Cover",
      source: {
        titleLines: [],
        native: {
          index,
          columns: [
            { key: "A", width: 40 },
            { key: "B", width: 40 },
          ],
          dailyColumns: [],
          frozenRows: 0,
          leavePartners: {},
        },
      },
      rows: ["Doctor|Planned Leave", ...lines].map((line, i) => {
        const [A = "", B = ""] = line.split("|");
        return { id: String(i), corpId: null, cells: { A, B } };
      }),
    })),
  };
}
function inspect(workbook: WardMonth, doctors = staff, draft = emptyDraft()) {
  return analyzeWardNames(workbook, doctors, draft);
}

describe("official Ward Assignment", () => {
  it("checks the names and aliases without reading, filling or comparing leave", () => {
    const source = book(
      ["River Lee", "Alex Tan|4AM"],
      ["R. Lee", "Alex Tan|unknown"],
      ["River Lee|03 AM, 05 PM"],
    );
    const result = inspect(source);
    expect(result.issues).toEqual([]);
    expect(result.namePatches).toEqual([]);
    expect(result).not.toHaveProperty("attributePatches");
    expect(result).not.toHaveProperty("observedAttributes");
    expect(result.regions.map(({ kind }) => kind)).toEqual(["doctor", "doctor", "doctor"]);
    expect(result.assignments.map(({ corpId }) => corpId)).toEqual(["A", "B", "A", "B", "A"]);
    expect(source.sheets[0]!.rows[1]!.cells.B).toBe("");
  });

  it("catches a spelling conflict when no exact doctor name anchors the column", () => {
    const result = inspect(book(["Rivr Lee|unknown"]));
    expect(result.issues).toMatchObject([
      { kind: "name", entries: [{ raw: "Rivr Lee", candidates: ["A"] }] },
    ]);
    expect(result.assignments).toEqual([]);
    expect(result.namePatches).toEqual([]);
  });

  it("does not lose unresolved links when the directory changes", () => {
    const draft = emptyDraft();
    draft.nameDecisions.set("0:1:0", { corpId: "A", replace: true });
    const result = inspect(book(["Rivr Lee"]), [second], draft);
    expect(result.issues[0]?.entries[0]?.raw).toBe("Rivr Lee");
    expect(result.assignments).toEqual([]);
    expect(result.namePatches).toEqual([]);
  });

  it("never guesses between doctors sharing a name or alias, even when they are the only row", () => {
    const source = book(["River Lee"]);
    const doctors = [primary, { ...second, aliases: [primary.name] }];
    const ambiguous = inspect(source, doctors);
    expect(ambiguous.issues).toContainEqual(
      expect.objectContaining({ kind: "name", reason: "ambiguous" }),
    );
    expect(ambiguous.assignments).toHaveLength(0);
    expect(ambiguous.namePatches).toHaveLength(0);
    const draft = emptyDraft();
    draft.nameDecisions.set("0:1:0", { corpId: "B", replace: false });
    expect(inspect(source, doctors, draft).assignments[0]?.corpId).toBe("B");
    draft.nameDecisions.set("0:1:0", { corpId: "A", replace: false });
    expect(inspect(source, doctors, draft).assignments[0]?.corpId).toBe("A");
  });
  it("uses only the directory and positions in the workbook for the separate handoff", () => {
    const source = book(["River Lee", "Alex Tan|5, 6PM"], ["R. Lee"]);
    const doctors: HospitalWardDoctor[] = [
      primary,
      { ...second, participation: "", monthConfirmed: false },
      { ...second, corpId: "C", name: "=not a formula", monthConfirmed: false },
    ];
    const result = inspect(source, doctors);
    const contacts = importWardXlsx(
      contactWorkbook(month, doctors, source, result),
      "contacts.xlsx",
    );
    const rows = contacts.sheets[0]!.rows;
    expect(rows[1]!.cells).toMatchObject({
      A: month,
      B: "A",
      F: "A & B",
      G: "Out2",
      K: "'Sun''s ward'!A2, 'Cover'!A2",
    });
    expect(rows[2]!.cells).toMatchObject({ B: "B", G: "In", K: "'Sun''s ward'!A3", L: "No" });
    expect(doctors[1]!.participation).toBe("");
    expect(rows[3]!.cells.C).toBe("=not a formula");
    expect(rows[3]!.cells).toMatchObject({ G: "Out2", L: "No", M: "No" });
    expect(JSON.stringify(rows)).not.toMatch(
      /Planned Leave|Full day|Leave source|Leave locations|5, 6PM/,
    );
  });
  it("ignores conflicting and malformed leave in the source when sharing", () => {
    const source = book(["Alex Tan|4AM"], ["Alex Tan|not a date"]);
    const result = inspect(source);
    expect(result.issues).toEqual([]);
    expect(() => contactWorkbook(month, staff, source, result)).not.toThrow();
  });
});
