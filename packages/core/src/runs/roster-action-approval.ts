import type { RosterRequestedDuration, RosterRerunSettings } from "@rakazo/contracts";
import { MIN_OWNED_ROSTER_SECONDS, rosterRerunSettings, rosterRunSeconds } from "@rakazo/contracts";
import type { ActionApprovalResolved, ApprovalMode } from "./action-approval.js";
import { planActionGate } from "./action-approval.js";

type RerunDecision =
  | { decision: "deny"; reason: "blocked" | "not_current_owner_request" }
  | {
      decision: "hold";
      reason: "job_active" | "job_unknown" | "verification_unavailable" | "launcher_unavailable";
    }
  | {
      decision: "ask";
      reason:
        | "policy_review_required"
        | "delegation_required"
        | "below_minimum"
        | "outside_limit"
        | "manual_run_required";
    }
  | { decision: "judge"; seconds: number };

// All evidence except duration is resolved by the host. A judge result is not
// a permit: admission and dispatch must recheck this evidence after review.
export function planRosterRerun(input: {
  mode: ApprovalMode;
  resolved: ActionApprovalResolved;
  checkerConfigured: boolean;
  freshDirectRequest: boolean;
  launcherQualified: boolean;
  policy: "approved_current" | "review_required" | "verification_unavailable";
  ownedJob: "idle" | "active" | "unknown";
  deploymentSeconds: number;
  delegation: RosterRerunSettings | undefined;
  duration: RosterRequestedDuration;
}): RerunDecision {
  if (input.resolved.decision === "deny") return { decision: "deny", reason: "blocked" };
  if (!input.freshDirectRequest) return { decision: "deny", reason: "not_current_owner_request" };
  if (input.ownedJob !== "idle")
    return { decision: "hold", reason: input.ownedJob === "active" ? "job_active" : "job_unknown" };
  if (input.policy === "verification_unavailable")
    return { decision: "hold", reason: "verification_unavailable" };
  if (!input.launcherQualified) return { decision: "hold", reason: "launcher_unavailable" };
  if (input.policy === "review_required")
    return { decision: "ask", reason: "policy_review_required" };

  const delegation = rosterRerunSettings.safeParse(input.delegation).data;
  if (!delegation) return { decision: "ask", reason: "delegation_required" };
  const seconds =
    input.duration.mode === "usual" ? delegation.preferredSeconds : input.duration.seconds;
  if (rosterRunSeconds.safeParse(seconds).success && seconds < MIN_OWNED_ROSTER_SECONDS)
    return { decision: "ask", reason: "below_minimum" };
  if (
    !rosterRunSeconds.safeParse(seconds).success ||
    !rosterRunSeconds.safeParse(input.deploymentSeconds).success ||
    seconds > Math.min(delegation.maximumSeconds, input.deploymentSeconds)
  )
    return { decision: "ask", reason: "outside_limit" };

  // A broad allow can skip generic tool review, but cannot grant discretionary compute.
  const review = planActionGate({
    resolved:
      input.resolved.source === "always_allow"
        ? { ...input.resolved, source: "default" }
        : input.resolved,
    mode: input.mode,
    checkerConfigured: input.checkerConfigured,
    consequential: true,
  });
  if (review !== "judge") return { decision: "ask", reason: "manual_run_required" };
  return { decision: "judge", seconds };
}
