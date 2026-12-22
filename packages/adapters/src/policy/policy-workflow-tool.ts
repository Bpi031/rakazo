import { rosterInstructions } from "./roster-edit.prompt.js";

export { policyWorkflowTools } from "./policy-workflow.tool-definition.js";

export const managerChatPolicy = () => process.env.ROST_POLICY_REVIEW_MODE === "manager_chat";
export function policyWorkflowInstruction() {
  return rosterInstructions(managerChatPolicy());
}
