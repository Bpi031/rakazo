import { describe, expect, it } from "vitest";
import type { ActionApprovalResolved } from "./action-approval.js";
import { planRosterRerun } from "./roster-action-approval.js";

const defaultRule = {
  decision: "allow",
  source: "default",
  matchingRules: [],
  decisiveRules: [],
} satisfies ActionApprovalResolved;
const base = {
  mode: "auto",
  resolved: defaultRule,
  checkerConfigured: true,
  freshDirectRequest: true,
  launcherQualified: true,
  policy: "approved_current",
  ownedJob: "idle",
  deploymentSeconds: 86400,
  delegation: { preferredSeconds: 3600, maximumSeconds: 3600 },
  duration: { mode: "usual" },
} as const;

describe("delegated roster admission", () => {
  it("asks the native reviewer to judge the exact delegated limit", () => {
    expect(planRosterRerun(base)).toEqual({ decision: "judge", seconds: 3600 });
    expect(planRosterRerun({ ...base, duration: { mode: "explicit", seconds: 37 } })).toEqual({
      decision: "judge",
      seconds: 37,
    });
  });

  it("does not let a generic allow rule skip roster review", () => {
    expect(
      planRosterRerun({
        ...base,
        resolved: { ...defaultRule, decision: "allow", source: "always_allow" },
      }),
    ).toEqual({ decision: "judge", seconds: 3600 });
  });

  it("asks for a supported duration without rounding up a short request", () => {
    expect(planRosterRerun({ ...base, duration: { mode: "explicit", seconds: 9 } })).toEqual({
      decision: "ask",
      reason: "below_minimum",
    });
    expect(planRosterRerun({ ...base, duration: { mode: "explicit", seconds: 10 } })).toEqual({
      decision: "judge",
      seconds: 10,
    });
  });

  it("holds an active or unknown job without asking for repeat compute permission", () => {
    expect(planRosterRerun({ ...base, ownedJob: "active" })).toEqual({
      decision: "hold",
      reason: "job_active",
    });
    expect(planRosterRerun({ ...base, ownedJob: "unknown" })).toEqual({
      decision: "hold",
      reason: "job_unknown",
    });
  });

  it("does not use history or invalid limits as authorization", () => {
    for (const change of [
      { delegation: undefined },
      { duration: { mode: "explicit", seconds: 3601 } } as const,
      { deploymentSeconds: 3599 },
      { duration: { mode: "explicit", seconds: 1.5 } } as const,
      { delegation: { preferredSeconds: 60, maximumSeconds: Number.NaN } },
    ])
      expect(planRosterRerun({ ...base, ...change }).decision).toBe("ask");
  });

  it("retains explicit blocks and manual rules, including when the reviewer is available", () => {
    expect(
      planRosterRerun({ ...base, resolved: { ...defaultRule, decision: "deny", source: "deny" } })
        .decision,
    ).toBe("deny");
    expect(
      planRosterRerun({
        ...base,
        resolved: { ...defaultRule, decision: "ask", source: "require_approval" },
      }).decision,
    ).toBe("ask");
    expect(planRosterRerun({ ...base, mode: "ask" }).decision).toBe("ask");
    expect(planRosterRerun({ ...base, mode: "never" }).decision).toBe("ask");
    expect(planRosterRerun({ ...base, checkerConfigured: false }).decision).toBe("ask");
  });

  it("never offers review as a remedy for missing capability or a noncurrent request", () => {
    expect(planRosterRerun({ ...base, launcherQualified: false }).decision).toBe("hold");
    expect(planRosterRerun({ ...base, freshDirectRequest: false }).decision).toBe("deny");
    expect(planRosterRerun({ ...base, policy: "verification_unavailable" }).decision).toBe("hold");
    expect(planRosterRerun({ ...base, policy: "review_required", mode: "never" })).toEqual({
      decision: "ask",
      reason: "policy_review_required",
    });
  });
});
