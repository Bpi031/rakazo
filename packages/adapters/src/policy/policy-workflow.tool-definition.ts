const reviewSummary = {
  type: "string",
  maxLength: 2000,
  description:
    "In the manager's language, give one short Markdown bullet per change: who, when, before and after, required or preferred. Keep exceptions and exact limits. Omit paths and internal IDs.",
};
const suggestedMinutes = {
  type: "integer",
  minimum: 1,
  maximum: 1440,
  description:
    "For review or amendment_review with a requested solve, supply one total limit in minutes. Respect the manager's time first, otherwise use comparable runs or estimate from complexity. Do not ask a separate timing question. Omit for review only. Does not grant permission.",
};

export const policyWorkflowTools = [
  {
    name: "policy_workflow",
    description:
      "For ordinary roster rule additions, edits or removals use review with purpose rule_change and all changed ruleIds, even for multiple changes. Exact source evidence and bounded diagnosis. conflict_status reads the owned result and any legacy checkpoint without numerical work. Follow the host deployment mode. In manager_chat mode there is NO separate approval card: current returns not_required; source review/amendment_review returns checked evidence tied to the direct manager message; apply adopts it. policyApprovalGranted=false is not a run blocker in that mode, and no independent approval is claimed. In owner_review mode only, use current/status to reuse approval or obtain one card for a changed policy, never per run. For a manager-selected person-specific change, keep the baseline and draft a separate .rost: wrap the original hard-rule outer person iteration body in if p != PERSON:. For a quota override add if p == PERSON: with the original single count comparison and only its integer bound changed. Submit amendment_review with baseline/candidate, working directories, reason and changes[{ruleId,personId,action:exclude|quota,value?}]. The compiler rejects other semantic changes. If roster_action is available, use it for authorized reruns, never a shell command. Otherwise use unified rost job start --background with the unused authorized finite allowance, new output and token-free completion watch. Existing formal contracts and relaxation ledgers are not bypassed; ledger background jobs remain unsupported. No operation starts a solve, renews compute or delivers workbooks. Expert/composed models require their separate route. ",
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: [
            "review",
            "status",
            "current",
            "conflict_status",
            "diagnose",
            "amendment_review",
            "relaxation_review",
            "apply",
          ],
        },
        baseline: { type: "string" },
        baselineWorkingDirectory: { type: "string" },
        policy: { type: "string" },
        workingDirectory: { type: "string" },
        reason: reviewSummary,
        suggestedMinutes,
        purpose: { type: "string", enum: ["new_policy", "model_correction", "rule_change"] },
        ruleIds: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 128,
          uniqueItems: true,
        },
        changes: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              ruleId: { type: "string" },
              personId: { type: "string" },
              action: { type: "string", enum: ["exclude", "quota"] },
              value: { type: "integer", minimum: 0, maximum: 1000000 },
            },
            required: ["ruleId", "personId", "action"],
            additionalProperties: false,
          },
        },
        id: { type: "string", pattern: "^[a-f0-9]{64}$" },
        jobOut: {
          type: "string",
          description:
            "Optional with status only. Check an existing owned watched job by workspace-relative directory. Verify the exact revision and independently validate a saved candidate when present. Never starts a solve.",
        },
        flowId: { type: "string" },
        proposal: { type: "string" },
        diagnosisId: {
          type: "string",
          description:
            "Completed server-held diagnosis of the exact baseline, checked whenever supplied. In owner_review mode it is required for model_correction; amendments require this or an approved baseline. Manager-chat source preparation does not require an approval card.",
        },
        seconds: { type: "integer", minimum: 1, maximum: 300 },
      },
      required: ["operation"],
      additionalProperties: false,
    },
  },
];

// Pi-hosted CLI adapters share the private review service, not job control.
export const ruleReviewTool = {
  name: "policy_workflow",
  description:
    "Check the separate Rost rule draft against the baseline and submit the full change for review. Include every added, edited or removed rule ID. This never launches a job.",
  inputSchema: {
    type: "object",
    properties: {
      operation: { type: "string", enum: ["review"] },
      purpose: { type: "string", enum: ["rule_change"] },
      baseline: { type: "string" },
      baselineWorkingDirectory: { type: "string" },
      policy: { type: "string" },
      workingDirectory: { type: "string" },
      reason: reviewSummary,
      suggestedMinutes,
      ruleIds: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 128,
        uniqueItems: true,
      },
    },
    required: [
      "operation",
      "purpose",
      "baseline",
      "baselineWorkingDirectory",
      "policy",
      "workingDirectory",
      "reason",
      "ruleIds",
    ],
    additionalProperties: false,
  },
};
