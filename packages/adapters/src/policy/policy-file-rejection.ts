const guidance = {
  ROST_POLICY_FILE_UNAVAILABLE: {
    error: "Rakazo could not verify the policy files or their inputs in the workspace.",
    action:
      "List the private workspace and confirm the exact .rost files, working directories and inputs. Use regular files, not links. Do not widen access or restart a solve.",
  },
  ROST_POLICY_CHECK_FAILED: {
    error: "Rost could not complete the policy check or controlled-language review.",
    action:
      "Inspect the Rost diagnostics for the exact source and inputs. This is not a numerical infeasibility result and does not authorize a solve.",
  },
  ROST_POLICY_FILES_CHANGED: {
    error: "The policy source or its inputs changed during review.",
    action:
      "Check the exact current files. Do not reuse the stale review, overwrite the baseline, or restart a solve.",
  },
} as const;

type Code = keyof typeof guidance;

// The pinned helpers emit fixed diagnostics. Match only exact, known exit-1
// responses; never pass through arbitrary helper output as recovery guidance.
const codes = new Map<string, Code>([
  [
    "Policy workflow failed; inspect private evidence. No retry was made.",
    "ROST_POLICY_FILE_UNAVAILABLE",
  ],
  ["Policy review failed; inspect private diagnostics", "ROST_POLICY_FILE_UNAVAILABLE"],
  ["Working directory is unavailable", "ROST_POLICY_FILE_UNAVAILABLE"],
  ["A regular file is required", "ROST_POLICY_FILE_UNAVAILABLE"],
  ["Choose a .rost source", "ROST_POLICY_FILE_UNAVAILABLE"],
  ["Symbolic links are not supported", "ROST_POLICY_FILE_UNAVAILABLE"],
  ["Rost could not complete the policy check or review.", "ROST_POLICY_CHECK_FAILED"],
  ["Review dependency changed", "ROST_POLICY_FILES_CHANGED"],
  ["Source or input drift during review", "ROST_POLICY_FILES_CHANGED"],
  ["Source or inputs changed during inspection", "ROST_POLICY_FILES_CHANGED"],
  ["Source or inputs changed during review", "ROST_POLICY_FILES_CHANGED"],
  ["Source changed; load a fresh review", "ROST_POLICY_FILES_CHANGED"],
  ["Amendment source or inputs changed during review", "ROST_POLICY_FILES_CHANGED"],
]);

export class PolicyFileRejection extends Error {
  constructor(readonly code: Code) {
    super(guidance[code].error);
  }

  agentResult() {
    return {
      code: this.code,
      ...guidance[this.code],
      policyApprovalGranted: false,
      computeAllowanceGranted: false,
      solveStarted: false,
    };
  }
}

export function policyFileRejection(exitCode: number | undefined, error: unknown) {
  if (exitCode !== 1 || typeof error !== "string") return undefined;
  const code = codes.get(error);
  return code && new PolicyFileRejection(code);
}
