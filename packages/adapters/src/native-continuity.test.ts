import { expect, it } from "vitest";
import { rosterReplyGuidance } from "./policy/roster-edit.prompt.js";
import { runtimeInstructions } from "./runs/turn/run-model-turn.js";

const parts = {
  botInstructions: "Stable owner restrictions",
  groupContext: undefined,
  messagingContext: undefined,
  redactedMemoryContext: "memory one",
  redactedScratchpadContext: "step one",
  hasHistoricalContext: false,
  computerInstruction: "Private home only",
  pageBrowserAllowed: false,
  workspaceInstruction: "Workspace",
  agentEnvironmentInstruction: undefined,
  botDirectory: "bot A",
  pluginLine: undefined,
  agentSkillsLine: undefined,
  taughtSkillsLine: undefined,
  replyGuidance: "Brief",
};
const runtimeInstructionContext = (input: Parameters<typeof runtimeInstructions>[1]) =>
  runtimeInstructions(true, input);
it("keeps roster presentation guidance in the live and managed prompts, never in ordinary chat", () => {
  for (const managed of [false, true]) {
    const roster = runtimeInstructions(managed, { ...parts, rosterStorage: true });
    const general = runtimeInstructions(managed, { ...parts, rosterStorage: false });
    expect(roster.instructions.split(rosterReplyGuidance)).toHaveLength(2);
    expect(general.instructions).not.toContain(rosterReplyGuidance);
    if (managed) {
      expect(roster.sessionInstructions).toContain(rosterReplyGuidance);
      expect(general.sessionInstructions).not.toContain(rosterReplyGuidance);
    }
  }
});
it("keeps live memory in each turn while excluding it from resume compatibility", () => {
  const one = runtimeInstructionContext(parts),
    two = runtimeInstructionContext({
      ...parts,
      redactedMemoryContext: "memory two",
      redactedScratchpadContext: "step two",
      botDirectory: "bot B",
      hasHistoricalContext: true,
    });
  expect(one.sessionInstructions).toBe(two.sessionInstructions);
  expect(one.instructions).not.toBe(two.instructions);
  expect(two.instructions).toContain("step two");
  expect(two.sessionInstructions).not.toContain("step two");
});
it("changes compatibility when actual authority or computer restrictions change", () => {
  const first = runtimeInstructionContext(parts);
  expect(
    runtimeInstructionContext({ ...parts, botInstructions: "Different permissions" })
      .sessionInstructions,
  ).not.toBe(first.sessionInstructions);
  expect(
    runtimeInstructionContext({ ...parts, computerInstruction: "Different workspace" })
      .sessionInstructions,
  ).not.toBe(first.sessionInstructions);
});
