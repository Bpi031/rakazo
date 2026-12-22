import { describe, expect, it } from "vitest";
import { automaticVerticalMerges } from "./automatic-merges";
import type { AssignmentRow } from "./model";

const row = (id: string, ward: string, corpId?: string): AssignmentRow => ({
  id,
  corpId: null,
  slots: corpId ? { resident: corpId } : undefined,
  cells: { ward },
});

describe("automatic vertical merges", () => {
  it("merges only contiguous nonempty identities and respects group boundaries", () => {
    const rows = [
      row("a", "4A", "D1"),
      row("b", "4A", "D1"),
      row("c", "4A", "D2"),
      row("d", "4A", "D2"),
      row("e", ""),
      row("f", ""),
      row("g", "4A", "D1"),
      row("h", "5B", "D1"),
    ];
    expect(
      automaticVerticalMerges({
        rows,
        columns: [
          { key: "ward", identity: ({ cells }) => cells.ward },
          { key: "resident", identity: ({ slots }) => slots?.resident },
        ],
        groupStarts: new Map([[2, "Team B"]]),
      }),
    ).toEqual([
      { columnKey: "ward", rowIds: ["a", "b"] },
      { columnKey: "ward", rowIds: ["c", "d"] },
      { columnKey: "resident", rowIds: ["a", "b"] },
      { columnKey: "resident", rowIds: ["c", "d"] },
      { columnKey: "resident", rowIds: ["g", "h"] },
    ]);
  });

  it("keeps manual spans and explicit unmerges out of automatic runs in their column", () => {
    const rows = Array.from("abcdefghi", (id) => row(id, "4A", "D1"));
    expect(
      automaticVerticalMerges({
        rows,
        columns: [
          { key: "ward", identity: ({ cells }) => cells.ward },
          { key: "resident", identity: ({ slots }) => slots?.resident },
        ],
        groupStarts: new Map(),
        manual: [{ columnKey: "ward", rowIds: ["c", "d"] }],
        unmerged: [{ columnKey: "ward", rowId: "g" }],
      }),
    ).toEqual([
      { columnKey: "ward", rowIds: ["a", "b"] },
      { columnKey: "ward", rowIds: ["e", "f"] },
      { columnKey: "ward", rowIds: ["h", "i"] },
      { columnKey: "resident", rowIds: Array.from("abcdefghi") },
    ]);
  });
});
