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

it("restricts Pi-hosted CLI tools to rule review on private roster bots", () => {
  const input = {
    runtime: "pi",
    direct: true,
    roster: true,
    privateRoster: true,
    completion: false,
  };
  expect(managedTools(input)).toMatchObject([
    {
      name: "policy_workflow",
      inputSchema: {
        properties: { operation: { enum: ["review"] }, purpose: { enum: ["rule_change"] } },
      },
    },
  ]);
  expect(managedTools({ ...input, roster: false })).toEqual([]);
  expect(managedTools({ ...input, privateRoster: false })).toEqual([]);
  expect(managedTools({ ...input, direct: false, completion: true })).toEqual([]);
});
