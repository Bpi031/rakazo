import { expect, it } from "vitest";
import { scopedTaskGuidance } from "../../codex-protocol-wire.mjs";
import { managedTools } from "./run-tools-managed.js";

it("only offers roster tools in a roster-capable owned managed turn", () => {
  const owned = { runtime: "codex", direct: true, completion: false };
  const offered = (roster: boolean) => managedTools({ ...owned, roster });
  expect(offered(true).map(({ name }) => name)).toContain("policy_workflow");
  expect(offered(false).map(({ name }) => name)).not.toContain("policy_workflow");
  expect(scopedTaskGuidance(offered(true), undefined)).toContain("while review is pending");
  expect(scopedTaskGuidance(offered(false), undefined)).not.toMatch(/Rost|policy_workflow/);
  expect(managedTools({ ...owned, direct: false, roster: true })).toEqual([]);
});
