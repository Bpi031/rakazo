import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { scopedTaskGuidance } from "../../codex-protocol-wire.mjs";
import { policyCorrectionRequest } from "../turn/run-model-turn.js";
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

it("gives the managed Codex rerun one launch path and does not suggest it in native Plan mode", () => {
  const tools = managedTools({
    runtime: "codex",
    direct: true,
    completion: false,
    roster: true,
    privateRoster: true,
    rosterAction: true,
  });
  expect(tools.map((tool) => tool.name)).toContain("roster_action");
  const execution = scopedTaskGuidance(tools, undefined);
  expect(execution).toContain("call roster_action");
  expect(execution).not.toContain("rost job start");
  expect(execution).not.toContain("ask for a missing limit");
  expect(execution).toContain("adaptive");
  expect(scopedTaskGuidance(tools, undefined, true)).not.toMatch(/roster_action|rost job start/);
});

it("enables legacy rule tracking only on existing direct managed roster tools, never delegated launch", () => {
  const input = {
    runtime: "codex",
    roster: true,
    legacyRuleTracking: true,
    direct: true,
    completion: false,
    rosterAction: true,
  };
  const tools = managedTools(input).map(({ name }) => name);
  expect(tools).toContain("roster_rule_tasks");
  expect(tools).not.toContain("roster_action");
  for (const overrides of [
    { runtime: "pi" },
    { direct: false, completion: true },
    { roster: false },
    { legacyRuleTracking: false },
  ]) {
    expect(managedTools({ ...input, ...overrides }).map(({ name }) => name)).not.toContain(
      "roster_rule_tasks",
    );
  }
});

it("gives Pi-hosted Claude Code policy tasks and reviews but not launch tools", () => {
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
    { name: "roster_rule_tasks" },
  ]);
  expect(managedTools({ ...input, roster: false })).toEqual([]);
  expect(managedTools({ ...input, privateRoster: false })).toEqual([]);
  expect(managedTools({ ...input, direct: false, completion: true })).toEqual([]);
});

it.each(["codex", "pi"])(
  "limits the %s corrective request to draft and review",
  async (runtime) => {
    const executeTool = vi.fn(async () => ({ ok: true }));
    const tools = [
      ...managedTools({
        runtime,
        direct: true,
        roster: true,
        privateRoster: true,
        rosterAction: true,
        completion: false,
      }),
      ...["shell", "write_file", "schedule_create", "remember", "attach_file"].map((name) => ({
        name,
      })),
    ];
    const request = policyCorrectionRequest(
      { tools, executeTool, prompt: "Change a rule" } as unknown as AgentRunRequest,
      "rule-correction-test.rost",
    );
    expect(request.policyCorrection).toBe(true);
    expect(request.tools.map(({ name }) => name)).toEqual([
      "policy_workflow",
      "roster_rule_tasks",
      "write_file",
    ]);
    const call = (name: string, args: Record<string, unknown>) =>
      request.executeTool?.(name, args, "test");
    expect(await call("shell", {})).toHaveProperty("error");
    expect(await call("policy_workflow", { operation: "apply" })).toHaveProperty("error");
    expect(await call("write_file", { path: "workspace/jan/baseline.rost" })).toHaveProperty(
      "error",
    );
    expect(
      await call("write_file", { path: "workspace/../rule-correction-test.rost" }),
    ).toHaveProperty("error");
    expect(await call("write_file", { path: "workspace/jan/rule-correction-test.rost" })).toEqual({
      ok: true,
    });
    expect(executeTool).toHaveBeenCalledOnce();
  },
);
