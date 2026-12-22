import { describe, expect, it } from "vitest";
import { createWardDemo, DEMO_MONTH } from "./demo-data";
import {
  applyDoctorContactImport,
  getWardMonth,
  participantIds,
  rankDoctorMatches,
  removeWardField,
  replaceWardMonth,
  withDoctorRanks,
  withSharedPlannedLeave,
} from "./model";

describe("doctor contact list imports", () => {
  it("preserves assignments and omitted contacts, without enrolling newly imported doctors", () => {
    const state = createWardDemo();
    const initialMonth = getWardMonth(state, DEMO_MONTH);
    const next = applyDoctorContactImport(state, [
      {
        row: { corpId: " demo-101 ", name: "Avery North", aliases: [] },
        existingCorpId: "DEMO-101",
      },
      { row: { corpId: "DEMO-500", name: "Nova Marlow", aliases: [] }, existingCorpId: null },
    ]);
    const month = getWardMonth(next, DEMO_MONTH);

    expect(month).toBe(initialMonth);
    expect(next.doctors["DEMO-102"]).toEqual(state.doctors["DEMO-102"]);
    expect(next.doctors["DEMO-500"]?.name).toBe("Nova Marlow");
    expect(participantIds(month)).toContain("DEMO-102");
    expect(participantIds(month)).not.toContain("DEMO-500");
  });

  it("rekeys a manually matched doctor across months and preserves their previous names", () => {
    const initial = createWardDemo();
    const history = getWardMonth(initial, DEMO_MONTH);
    const state = replaceWardMonth(initial, "2026-10", history);
    const next = applyDoctorContactImport(state, [
      {
        row: { corpId: "DEMO-1099", name: "Morgan Vael", aliases: ["M. Vael"] },
        existingCorpId: "DEMO-102",
      },
    ]);

    expect(next.doctors["DEMO-102"]).toBeUndefined();
    expect(next.doctors["DEMO-1099"]).toEqual({
      corpId: "DEMO-1099",
      name: "Morgan Vael",
      aliases: ["M. Vael", "Morgan Vale", "M. Vale"],
    });
    for (const key of ["2026-10", DEMO_MONTH]) {
      const month = getWardMonth(next, key);
      expect(month.sheets[0]?.rows[0]?.slots?.resident).toBe("DEMO-1099");
      expect(month.plannedLeave?.["DEMO-1099"]).toEqual(["18 PM, 23–24"]);
      expect(month.plannedLeave?.["DEMO-102"]).toBeUndefined();
    }
    expect(participantIds(getWardMonth(next, "2026-10"))).toContain("DEMO-1099");
    expect(getWardMonth(state, "2026-10").sheets[0]?.rows[0]?.slots?.resident).toBe("DEMO-102");
  });

  it("updates doctor references saved in user-designated columns", () => {
    const initial = createWardDemo();
    const month = getWardMonth(initial, DEMO_MONTH);
    const sheet = month.sheets[0]!;
    const row = { ...sheet.rows[0]!, slots: { "field-cover": "DEMO-102" } };
    const state = replaceWardMonth(initial, DEMO_MONTH, {
      ...month,
      sheets: [{ ...sheet, rows: [row] }],
    });
    const next = applyDoctorContactImport(state, [
      {
        row: { corpId: "DEMO-1099", name: "Morgan Vale", aliases: [] },
        existingCorpId: "DEMO-102",
      },
    ]);
    const current = getWardMonth(next, DEMO_MONTH);
    expect(current.sheets[0]?.rows[0]?.slots?.["field-cover"]).toBe("DEMO-1099");
    expect(participantIds(current)).toContain("DEMO-1099");
  });

  it("rejects collisions before changing the stored month or any doctor", () => {
    const state = createWardDemo();
    const snapshot = JSON.stringify(state);
    expect(() =>
      applyDoctorContactImport(state, [
        { row: { corpId: "DEMO-500", name: "Nova Marlow", aliases: [] }, existingCorpId: null },
        { row: { corpId: "demo-500", name: "Another record", aliases: [] }, existingCorpId: null },
      ]),
    ).toThrow(/appears more than once/);
    expect(() =>
      applyDoctorContactImport(state, [
        {
          row: { corpId: "DEMO-101", name: "Another record", aliases: [] },
          existingCorpId: "DEMO-102",
        },
      ]),
    ).toThrow(/already belongs to an existing doctor/);
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it("counts assigned doctors even when an older snapshot contains a different monthly roster", () => {
    const state = createWardDemo();
    const month = getWardMonth(state, DEMO_MONTH);
    const legacyMonth = { ...month, roster: ["DEMO-101"] };
    expect(participantIds(legacyMonth)).toEqual(participantIds(month));
    expect(participantIds(legacyMonth)).toContain("DEMO-102");
    expect(participantIds(legacyMonth)).toContain("DEMO-127");
  });
});

describe("shared Planned Leave", () => {
  it("collapses duplicate legacy cells and keeps conflicting entries available for review", () => {
    const month = withSharedPlannedLeave({
      sheets: [
        {
          id: "legacy",
          name: "Legacy",
          rows: [
            { id: "01", corpId: null, slots: { intern: "D1" }, cells: { "leave-intern": "2–7" } },
            { id: "02", corpId: null, slots: { senior: "D1" }, cells: { "leave-senior": "2–7" } },
            { id: "03", corpId: null, slots: { intern: "D2" }, cells: { "leave-intern": "2–7" } },
            { id: "04", corpId: null, cells: { "leave-intern": "8" } },
          ],
        },
      ],
      special: [{ id: "05", corpId: "D1", cells: { "leave-additional": "9 AM" } }],
    });
    expect(month.plannedLeave).toEqual({ D1: ["2–7", "9 AM"], D2: ["2–7"] });
    expect(month.sheets[0]?.rows[0]?.cells).toEqual({});
    expect(month.sheets[0]?.rows[3]?.cells).toEqual({ "leave-intern": "8" });
    expect(withSharedPlannedLeave(month)).toBe(month);
  });
});

describe("deleting assignment attributes", () => {
  it("removes the attribute across sheets and months without changing doctors or leave", () => {
    const seed = createWardDemo();
    const month = getWardMonth(seed, DEMO_MONTH);
    const state = replaceWardMonth(seed, "2026-10", month);
    const next = removeWardField(state, "priority");

    expect(next.fields.some((field) => field.id === "priority")).toBe(false);
    expect(next.doctors).toBe(state.doctors);
    for (const key of ["2026-10", DEMO_MONTH]) {
      const updated = getWardMonth(next, key);
      expect(updated.sheets[0]?.rows[0]?.cells).not.toHaveProperty("priority");
      expect(updated.special[0]?.cells).not.toHaveProperty("priority");
      expect(updated.sheets[0]?.rows[0]?.cells).toHaveProperty("team", "Team A");
      expect(updated.plannedLeave).toBe(month.plannedLeave);
    }
    expect(month.special[0]?.cells).toHaveProperty("priority", "2");
  });
});

describe("doctor ranks", () => {
  it("uses the legacy sheet's position on a multi-doctor row and leaves an ambiguous custom row intact", () => {
    const rows = [
      {
        id: "a",
        corpId: null,
        slots: { intern: "A", resident: "B", senior: "C" },
        cells: { rank: "Junior AC" },
      },
    ];
    const month = withDoctorRanks({
      sheets: [
        { id: "junior", name: "Renamed sheet", rows },
        { id: "custom", name: "Custom", rows },
      ],
      special: [],
    });
    expect(month.doctorRanks).toEqual({ B: ["Junior AC"] });
    expect(month.sheets[0]?.rows[0]?.cells.rank).toBeUndefined();
    expect(month.sheets[1]?.rows[0]?.cells.rank).toBe("Junior AC");
  });
});

describe("doctor match suggestions", () => {
  const doctors = createWardDemo().doctors;

  it("gives an exact Corp ID precedence over an unrelated matching name", () => {
    const matches = rankDoctorMatches(
      { corpId: "demo-101", name: "Morgan Vale", aliases: [] },
      doctors,
    );
    expect(matches[0]).toMatchObject({
      doctor: { corpId: "DEMO-101" },
      score: 1,
      reason: "corp-id",
    });
  });

  it("suggests known aliases, reversed names, and likely typing mistakes", () => {
    const match = (name: string) =>
      rankDoctorMatches({ corpId: "DEMO-999", name, aliases: [] }, doctors)[0];
    expect(match(" M. Vale ")).toMatchObject({ doctor: { corpId: "DEMO-102" }, reason: "alias" });
    expect(match("Vale, Morgan")).toMatchObject({
      doctor: { corpId: "DEMO-102" },
      reason: "similar-name",
    });
    expect(match("Morgan Vael")).toMatchObject({
      doctor: { corpId: "DEMO-102" },
      reason: "similar-name",
    });
  });

  it("leaves a new sample doctor for manual review when the closest names are weak matches", () => {
    expect(
      rankDoctorMatches({ corpId: "DEMO-1201", name: "Parker Elm", aliases: [] }, doctors),
    ).toEqual([]);
  });
});
