import { describe, expect, it } from "vitest";
import type { WardMonth, WardSheet } from "../model";
import { analyzeWardReview } from "./review-analysis";
import type { ReviewCell, ReviewOptions } from "./review-types";
import { plannedLeaveAttribute, reviewCellKey } from "./review-types";

const physicians = [
  { corpId: "a", name: "Alicia Chong" },
  { corpId: "b", name: "Malcolm Verne" },
  { corpId: "c", name: "Xiaoyu Tan" },
];

function sheet(index: number, values: Record<string, string>[]): WardSheet {
  const keys = [...new Set(values.flatMap(Object.keys))].sort();
  return {
    id: `sheet-${index}`,
    name: `Page ${index + 1}`,
    rows: values.map((cells, row) => ({ id: `r${row}`, corpId: null, cells })),
    source: {
      titleLines: [],
      native: {
        index,
        columns: keys.map((key) => ({ key, width: 80 })),
        dailyColumns: [],
        frozenRows: 0,
        leavePartners: {},
      },
    },
  };
}

function examine(sheets: WardSheet[], options?: Partial<ReviewOptions>) {
  const book: WardMonth = { sheets, special: [] };
  return analyzeWardReview(book, {
    month: "2026-11",
    doctors: physicians,
    attributes: [],
    columnOverrides: [],
    nameDecisions: new Map(),
    attributeEdits: new Map(),
    ...options,
  });
}

const location = (sheetIndex: number, row: number, column: number): ReviewCell => ({
  sheetIndex,
  row,
  column,
});

describe("Ward Assignment review", () => {
  it("identifies people from the directory even when headers sit well below row one without a freeze", () => {
    const heading = Array.from({ length: 12 }, () => ({ A: "Other text" }));
    const result = examine(
      [
        sheet(0, [
          ...heading,
          { A: "Notes", K: "Physician", M: "Planned Leave" },
          { K: "Alicia Chong", M: "12PM" },
          { K: "Malcolm Verne", M: "8–9" },
        ]),
      ],
      { attributes: [plannedLeaveAttribute] },
    );
    expect(result.issues).toEqual([]);
    expect(result.regions).toEqual([
      {
        kind: "doctor",
        group: 1,
        sheetIndex: 0,
        startColumn: 1,
        endColumn: 1,
        startRow: 13,
        endRow: 14,
      },
      {
        kind: "attribute",
        group: 1,
        sheetIndex: 0,
        startColumn: 2,
        endColumn: 2,
        startRow: 13,
        endRow: 14,
        label: "Planned Leave",
        attributeId: plannedLeaveAttribute.id,
      },
    ]);
  });

  it("groups likely variants of a known person and writes only a chosen cell without changing its whitespace or marks", () => {
    const sheets = [
      sheet(0, [
        { B: "Alicia Chong" },
        { B: "  Alcia Chong  (ICU)  #  * " },
        { B: "Malcolm Verne" },
      ]),
      sheet(1, [{ A: "Alicia Chong" }, { A: "Alica Chong" }, { A: "Malcolm Verne" }]),
    ];
    const initial = examine(sheets);
    expect(initial.namePatches).toEqual([]);
    expect(initial.issues).toEqual([
      expect.objectContaining({
        kind: "name",
        reason: "spelling",
        suggestedCorpId: "a",
        entries: [
          expect.objectContaining({ cell: location(0, 1, 0), candidates: ["a"] }),
          expect.objectContaining({ cell: location(1, 1, 0), candidates: ["a"] }),
        ],
      }),
    ]);
    const result = examine(sheets, {
      nameDecisions: new Map([[reviewCellKey(location(0, 1, 0)), { corpId: "a", replace: true }]]),
    });
    expect(result.namePatches).toEqual([
      { ...location(0, 1, 0), value: "  Alicia Chong  (ICU)  #  * " },
    ]);
    expect(result.issues).toHaveLength(1);
  });

  it("distinguishes multiple doctors from a same-name identity collision", () => {
    const book = sheet(0, [
      { A: "Malcolm Verne" },
      { A: "Alicia Chong (MO) / Xiaoyu Tan (ICU)" },
      { A: "Alicia Chong" },
      { A: "Malcolm Verne" },
    ]);
    const result = examine([book], {
      doctors: [...physicians, { corpId: "another-a", name: "Alicia Chong" }],
    });
    expect(result.issues).toEqual([
      expect.objectContaining({
        kind: "name",
        reason: "multiple",
        entries: [
          expect.objectContaining({ editable: false, candidates: ["a", "another-a", "c"] }),
        ],
      }),
      expect.objectContaining({
        kind: "name",
        reason: "ambiguous",
        entries: [expect.objectContaining({ editable: true, candidates: ["a", "another-a"] })],
      }),
    ]);
  });

  it("keeps a weak single match as a suggestion without grouping it as a known doctor's spelling", () => {
    const result = examine(
      [sheet(0, [{ B: "Alicia Chong" }, { B: "Alissa Chang" }, { B: "Alicia Chong" }])],
      { doctors: [physicians[0]!] },
    );
    expect(result.issues).toEqual([
      expect.objectContaining({
        kind: "name",
        reason: "unmatched",
        entries: [expect.objectContaining({ raw: "Alissa Chang", candidates: ["a"] })],
      }),
    ]);
  });

  it("corrects an unmarked multi-name cell only after the reviewer chooses one doctor", () => {
    const cell = location(0, 1, 0);
    const sheets = [
      sheet(0, [
        { A: "Malcolm Verne" },
        { A: "  Alicia Chong / Xiaoyu Tan " },
        { A: "Malcolm Verne" },
      ]),
    ];
    const initial = examine(sheets);
    expect(initial.namePatches).toEqual([]);
    expect(initial.issues).toEqual([
      expect.objectContaining({
        kind: "name",
        reason: "multiple",
        entries: [expect.objectContaining({ cell, editable: true, candidates: ["a", "c"] })],
      }),
    ]);
    const corrected = examine(sheets, {
      nameDecisions: new Map([[reviewCellKey(cell), { corpId: "c", replace: true }]]),
    });
    expect(corrected.namePatches).toEqual([{ ...cell, value: "  Xiaoyu Tan " }]);
    expect(corrected.issues).toEqual([]);
  });

  it("requires a column owner when two equally aligned doctors could share an attribute heading", () => {
    const book = sheet(0, [
      { A: "Doctor", C: "Planned Leave", E: "Doctor" },
      { A: "Alicia Chong", C: "7AM", E: "Xiaoyu Tan" },
    ]);
    const options = { attributes: [plannedLeaveAttribute] };
    const initial = examine([book], options);
    expect(initial.issues).toEqual([
      expect.objectContaining({ kind: "attribute-owner", cell: location(0, 0, 1) }),
    ]);
    const result = examine([book], {
      ...options,
      columnOverrides: [
        {
          sheetIndex: 0,
          column: 1,
          kind: "attribute",
          attributeId: plannedLeaveAttribute.id,
          doctorColumn: 2,
        },
      ],
    });
    expect(result.regions).toContainEqual(
      expect.objectContaining({ kind: "attribute", startColumn: 1, group: 2 }),
    );
    expect(result.issues).toEqual([
      expect.objectContaining({ kind: "attribute-missing", cell: location(0, 1, 0) }),
    ]);
  });

  it("pairs alternating attribute columns by eliminating already associated doctor columns", () => {
    const result = examine(
      [
        sheet(0, [
          {
            A: "Physician",
            B: "Planned Leave",
            C: "Physician",
            D: "Planned Leave",
            E: "Physician",
            F: "Planned Leave",
          },
          { A: "Alicia Chong", B: "12AM", C: "Malcolm Verne", D: "4", E: "Xiaoyu Tan", F: "2–3" },
        ]),
      ],
      { attributes: [plannedLeaveAttribute] },
    );
    expect(result.issues).toEqual([]);
    expect(
      result.regions
        .filter(({ kind }) => kind === "attribute")
        .map(({ startColumn, group }) => [startColumn, group]),
    ).toEqual([
      [1, 0],
      [3, 2],
      [5, 4],
    ]);
  });

  it("compares equivalent dates, separates blanks and rejects stale confirmation for a different doctor", () => {
    const books = ["2–7", "2, 3, 4, 5, 6, 7", ""].map((value, index) =>
      sheet(index, [
        { C: "Intern", D: "Planned Leave" },
        { C: "Alicia Chong", D: value },
      ]),
    );
    const policy = { attributes: [plannedLeaveAttribute] };
    const blank = examine(books, policy);
    expect(blank.issues.map(({ kind }) => kind)).toEqual(["value-blank"]);
    const cell = location(2, 1, 1);
    const edit = { ...cell, value: "2-7", attributeId: plannedLeaveAttribute.id };
    const stale = examine(books, {
      ...policy,
      attributeEdits: new Map([[reviewCellKey(cell), { ...edit, corpId: "c" }]]),
    });
    expect(stale.attributePatches).toEqual([]);
    expect(stale.issues.map(({ kind }) => kind)).toEqual(["value-blank"]);
    const filled = examine(books, {
      ...policy,
      attributeEdits: new Map([[reviewCellKey(cell), { ...edit, corpId: "a" }]]),
    });
    expect(filled.issues).toEqual([]);
    expect(filled.attributePatches).toEqual([
      { ...cell, value: "2-7", excel: { type: "text", value: "2-7" } },
    ]);
  });

  it("uses the edited name for identity and clears a leave patch for the previous doctor", () => {
    const books = [
      sheet(0, [
        { C: "Doctor", D: "Planned Leave" },
        { C: "Alicia Chong  #", D: "3" },
      ]),
      sheet(1, [
        { C: "Doctor", D: "Planned Leave" },
        { C: "Malcolm Verne", D: "7" },
      ]),
    ];
    const name = location(0, 1, 0);
    const leave = location(0, 1, 1);
    const namePatch = { ...name, value: "Malcolm Verne  #" };
    const result = examine(books, {
      attributes: [plannedLeaveAttribute],
      nameEdits: new Map([[reviewCellKey(name), namePatch]]),
      attributeEdits: new Map([
        [
          reviewCellKey(leave),
          { ...leave, value: "7", corpId: "a", attributeId: plannedLeaveAttribute.id },
        ],
      ]),
    });
    expect(result.namePatches).toEqual([namePatch]);
    expect(result.editableNames.get(reviewCellKey(name))).toEqual({
      raw: namePatch.value,
      start: 0,
      end: "Malcolm Verne".length,
    });
    expect(result.attributePatches).toEqual([]);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ kind: "value-conflict", corpId: "b" });
  });

  it("keeps explicit contact edits writable when automatic checks are off", () => {
    const book = sheet(0, [
      { A: "Doctor", B: "Planned Leave" },
      { A: "Alicia Chong", B: "6" },
      { A: "Malcolm Verne", B: "" },
    ]);
    const clear = location(0, 1, 1);
    const fill = location(0, 2, 1);
    const attributeId = plannedLeaveAttribute.id;
    const result = examine([book], {
      attributes: [{ ...plannedLeaveAttribute, checkOnUpload: false }],
      attributeEdits: new Map([
        [reviewCellKey(clear), { ...clear, corpId: "a", attributeId, value: "" }],
        [reviewCellKey(fill), { ...fill, corpId: "b", attributeId, value: "8AM" }],
      ]),
    });
    expect(result.issues).toEqual([]);
    expect(result.attributePatches).toEqual([
      { ...clear, value: "" },
      { ...fill, value: "8AM", excel: { type: "text", value: "8AM" } },
    ]);
    expect(result.observedAttributes).toEqual([
      expect.objectContaining({ cell: clear, corpId: "a", editable: true, value: "" }),
      expect.objectContaining({ cell: fill, corpId: "b", editable: true, value: "8AM" }),
    ]);
  });

  it("requires an explicit override when two attributes claim the same column", () => {
    const book = sheet(0, [
      { A: "Doctor", B: "Status" },
      { B: "Priority" },
      { A: "Alicia Chong", B: "Pending" },
    ]);
    const attributes = ["Status", "Priority"].map((label) => ({
      ...plannedLeaveAttribute,
      id: label,
      label,
    }));
    const initial = examine([book], { attributes });
    expect(initial.issues.map(({ kind }) => kind)).toEqual(["attribute-owner", "attribute-owner"]);
    expect(initial.observedAttributes).toEqual([]);

    const corrected = examine([book], {
      attributes,
      columnOverrides: [
        { sheetIndex: 0, column: 1, kind: "attribute", attributeId: "Status", doctorColumn: 0 },
      ],
    });
    expect(corrected.observedAttributes).toEqual([
      expect.objectContaining({ attributeId: "Status", editable: true }),
    ]);
  });

  it("leaves a formula or a merged leave cell that covers different doctors unwritable", () => {
    const first = sheet(0, [
      { A: "Doctor", B: "Planned Leave" },
      { A: "Alicia Chong", B: "=C1" },
      { A: "Malcolm Verne" },
    ]);
    first.source!.merges = [{ columns: ["B"], rowIds: ["r1", "r2"] }];
    const cell = location(0, 1, 1);
    const merged = examine([first], { attributes: [plannedLeaveAttribute] });
    expect(merged.issues).toEqual([expect.objectContaining({ kind: "attribute-owner", cell })]);
    first.source!.merges = [];
    first.rows[1]!.sourceCells = { B: { text: "8AM", reviewReadOnly: true } };
    const second = sheet(1, [
      { A: "Doctor", B: "Planned Leave" },
      { A: "Alicia Chong", B: "7AM" },
    ]);
    const result = examine([first, second], {
      attributes: [plannedLeaveAttribute],
      attributeEdits: new Map([
        [
          reviewCellKey(cell),
          { ...cell, value: "7AM", corpId: "a", attributeId: plannedLeaveAttribute.id },
        ],
      ]),
    });
    expect(result.attributePatches).toEqual([]);
    expect(result.issues).toEqual([
      expect.objectContaining({
        kind: "value-conflict",
        entries: [
          expect.objectContaining({ cell, value: "8AM", editable: false }),
          expect.objectContaining({ value: "7AM", editable: true }),
        ],
      }),
    ]);
  });
});
