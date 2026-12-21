import { expect, test, vi } from "vitest";
import { openDraftFileHandoff, stageDraftFileHandoff } from "./draft-file-handoff";

const owner = { userId: "user-1", spaceId: "space-1", botId: "bot-1" };

test("a workbook is staged in an explicitly selected draft once", () => {
  const workbook = new File(["synthetic"], "ward-assignment.xlsx");
  const contacts = new File(["contacts"], "Doctor Contact List.xlsx");
  const routeState = stageDraftFileHandoff([workbook, contacts], owner);
  const attach = vi.fn(() => true);

  expect(JSON.stringify(routeState)).not.toContain("ward-assignment.xlsx");
  expect(openDraftFileHandoff(routeState, { ...owner, botId: "bot-2" }, attach)).toBe(false);
  expect(openDraftFileHandoff(routeState, { ...owner, userId: "user-2" }, attach)).toBe(false);
  expect(openDraftFileHandoff(routeState, { ...owner, spaceId: "space-2" }, attach)).toBe(false);
  expect(attach).not.toHaveBeenCalled();
  expect(openDraftFileHandoff(routeState, owner, attach)).toBe(true);
  expect(openDraftFileHandoff(routeState, owner, attach)).toBe(false);
  expect(attach).toHaveBeenCalledExactlyOnceWith([workbook, contacts], true);
});

test("rejected attachment stays available to the intended draft for retry", () => {
  const workbook = new File(["synthetic"], "ward-assignment.xlsx");
  const routeState = stageDraftFileHandoff(workbook, owner);

  expect(openDraftFileHandoff(routeState, owner, () => false)).toBe(false);
  expect(openDraftFileHandoff(routeState, owner, (files) => files[0] === workbook)).toBe(true);
});

test("a later explicit handoff invalidates older route tokens", () => {
  const before = stageDraftFileHandoff(new File([], "older.xlsx"), owner);
  const current = stageDraftFileHandoff(new File([], "current.xlsx"), owner);
  const attach = vi.fn(() => true);

  expect(openDraftFileHandoff(before, owner, attach)).toBe(false);
  expect(openDraftFileHandoff(current, owner, attach)).toBe(true);
  expect(attach.mock.calls).toHaveLength(1);
});
