import { expect, it } from "vitest";
import { emptyDraft, updateDirectoryReferences } from "./review-session";
import { reviewCellKey } from "./review-types";

it("rekeys explicit identity links and leave edits without changing the undo snapshot", () => {
  const draft = emptyDraft();
  const name = { sheetIndex: 0, row: 3, column: 2 };
  const otherName = { sheetIndex: 0, row: 4, column: 2 };
  const leave = { ...name, column: 3 };
  const pending = { ...leave, corpId: "ORIGINAL", attributeId: "planned-leave", value: "4PM" };
  draft.nameDecisions.set(reviewCellKey(name), { corpId: "ORIGINAL", replace: false });
  draft.nameDecisions.set(reviewCellKey(otherName), { corpId: "OTHER", replace: true });
  draft.attributeEdits.set(reviewCellKey(leave), pending);

  const changed = updateDirectoryReferences(draft, new Set(), { from: "ORIGINAL", to: "UPDATED" });

  expect(changed.nameDecisions.get(reviewCellKey(name))).toEqual({
    corpId: "UPDATED",
    replace: false,
  });
  expect(changed.nameDecisions.get(reviewCellKey(otherName))).toEqual({
    corpId: "OTHER",
    replace: true,
  });
  expect(changed.attributeEdits.get(reviewCellKey(leave))).toEqual({
    ...pending,
    corpId: "UPDATED",
  });
  expect(draft.attributeEdits.get(reviewCellKey(leave))).toEqual(pending);
  expect(draft.nameDecisions.get(reviewCellKey(name))).toEqual({
    corpId: "ORIGINAL",
    replace: false,
  });
});
