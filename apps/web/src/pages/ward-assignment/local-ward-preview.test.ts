import { describe, expect, it } from "vitest";
import { parseLocalWardPreview } from "./local-ward-preview";
import type { WardDemo } from "./model";

const workbook = {
  version: 1,
  doctors: {
    "PREVIEW-0001": { corpId: "PREVIEW-0001", name: "Test Doctor", aliases: [] },
  },
  fields: [{ id: "ward", label: "Ward", kind: "group", options: ["Sample ward"] }],
  months: {
    "2026-11": {
      sheets: [
        {
          id: "senior",
          name: "Senior",
          rows: [
            {
              id: "row-1",
              corpId: null,
              slots: { senior: "PREVIEW-0001" },
              cells: { ward: "Sample ward" },
              sourceRow: 7,
              sourceCells: { "leave-senior": { text: "1-3; 12 PM", italic: true } },
            },
          ],
          source: { titleLines: ["Sample hospital"], merges: [] },
        },
      ],
      special: [],
      plannedLeave: { "PREVIEW-0001": ["1-3; 12 PM"] },
    },
  },
} satisfies WardDemo;

describe("local Ward Assignment preview", () => {
  it("preserves the preview's local workbook and source display", () => {
    expect(parseLocalWardPreview(JSON.stringify(workbook))).toEqual(workbook);
  });

  it("rejects invalid preview files instead of applying a partial workbook", () => {
    expect(() => parseLocalWardPreview("{")).toThrow("Choose a prepared");
    expect(() => parseLocalWardPreview(JSON.stringify({ ...workbook, months: {} }))).toThrow(
      "Choose a prepared",
    );
  });
});
