import { describe, expect, it } from "vitest";
import type { AssignmentRow, WardDemo } from "./model";
import { createWardMonth, replaceWardMonth } from "./model";
import {
  canCopyPreviousMonth,
  copyPreviousMonth,
  groupStartRows,
  previousMonthKey,
} from "./workbook-layout";

function example(): WardDemo {
  return {
    version: 1,
    doctors: {},
    fields: [],
    months: {
      "2026-12": {
        sheets: [
          {
            id: "wards",
            name: "Ward assignments",
            rows: [
              {
                id: "row-a",
                corpId: null,
                slots: { senior: "doc-a" },
                appearance: { senior: { bold: true } },
                cells: { ward: "2A", "leave-senior": "27", "leave-intern": "17" },
              },
              { id: "row-b", corpId: null, cells: { ward: "2A" } },
            ],
            layout: {
              groupBy: "ward",
              columnLabels: { ward: "Unit" },
              merges: [{ columnKey: "ward", rowIds: ["row-a", "row-b"] }],
            },
          },
          { id: "float", name: "Float cover", rows: [] },
        ],
        special: [{ id: "additional", corpId: "extra", cells: {} }],
        specialLayout: { columnWidths: { doctor: 240 } },
        plannedLeave: { "doc-a": { 27: "full" } },
      },
    },
  };
}

describe("copying a new month's workbook", () => {
  it("finds the previous calendar month across a year boundary", () => {
    expect(previousMonthKey("2027-01")).toBe("2026-12");
  });

  it("carries forward sheet rows and layout without retaining month-specific takeaways", () => {
    const state = example();
    const source = state.months["2026-12"]!;
    const copied = copyPreviousMonth(state, "2027-01");
    const target = copied.months["2027-01"]!;

    expect(target.sheets.map(({ id }) => id)).toEqual(["wards", "float"]);
    expect(target.sheets[0]?.layout).toEqual(source.sheets[0]?.layout);
    expect(target.sheets[0]?.rows[0]).toMatchObject({
      id: "row-a",
      slots: { senior: "doc-a" },
      appearance: { senior: { bold: true } },
    });
    expect(target.sheets[0]?.rows[0]?.cells).toEqual({ ward: "2A" });
    expect(target.plannedLeave).toEqual({});
    expect(target.special).toEqual([]);
    expect(target.specialLayout).toEqual(source.specialLayout);
    expect(source.sheets[0]?.rows[0]?.cells["leave-intern"]).toBe("17");
    expect(target.sheets[0]?.layout?.merges).not.toBe(source.sheets[0]?.layout?.merges);
    expect(copied.months["2026-12"]).toBe(source);
  });

  it("cannot overwrite a workbook that is already initialized", () => {
    const copied = copyPreviousMonth(example(), "2027-01");
    expect(canCopyPreviousMonth(copied, "2027-01")).toBe(false);
    expect(() => copyPreviousMonth(copied, "2027-01")).toThrow(
      "This month already has a workbook.",
    );
  });

  it("keeps leave entered through contacts before the month is copied", () => {
    const targetMonth = "2027-01";
    const state = replaceWardMonth(example(), targetMonth, {
      ...createWardMonth(),
      hasOnlyPlannedLeave: true,
      plannedLeave: { "doc-a": { 7: "AM" } },
    });
    expect(canCopyPreviousMonth(state, targetMonth)).toBe(true);
    const target = copyPreviousMonth(state, targetMonth).months[targetMonth];
    expect(target?.sheets[0]?.id).toBe("wards");
    expect(target?.plannedLeave).toEqual({ "doc-a": { 7: "AM" } });
    expect(target?.hasOnlyPlannedLeave).toBeUndefined();
  });
});

it("starts each contiguous section in sheet order and keeps disjoint repeats separate", () => {
  const rows: AssignmentRow[] = ["A", "A", "B", "A", "", "A"].map((team, index) => ({
    id: `row-${index}`,
    corpId: null,
    cells: { team },
  }));
  expect([...groupStartRows(rows, "team")]).toEqual([
    [0, "A"],
    [2, "B"],
    [3, "A"],
    [5, "A"],
  ]);
});
