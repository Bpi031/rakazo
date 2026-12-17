import type { AutoReviewRequest } from "@rakazo/adapter-kit";
import { rosterActionToolName, rosterRerunReviewFacts } from "@rakazo/contracts";
import { hasInvalidJsonbText } from "@rakazo/contracts/managed-text";
import { approvalModeFromPreference, resolveActionApproval } from "@rakazo/core";
import { findAutoReviewPreference, listApprovalRules } from "@rakazo/db";

export const ROSTER_OWNER_REQUEST_MAX = 2000;

/** A cached pass never survives a switch to Ask or a more restrictive permission rule. */
export async function rosterAutoReviewAllowed(
  db: Parameters<typeof findAutoReviewPreference>[0],
  scope: { spaceId: string; userId: string },
) {
  const preference = await findAutoReviewPreference(db, scope);
  if (approvalModeFromPreference(preference ?? { enabled: true, skipApprovals: false }) !== "auto")
    return false;
  const rules = await listApprovalRules(db, scope);
  return (
    resolveActionApproval({
      toolName: rosterActionToolName,
      connectorKind: "builtin",
      rules: rules as Parameters<typeof resolveActionApproval>[0]["rules"],
    }) === "allow"
  );
}

export function isRosterAutoReview(request: AutoReviewRequest) {
  return request.toolName === rosterActionToolName || request.rosterRerun !== undefined;
}

/** Never fall back to generic tool approval for missing or ambiguous roster evidence. */
export function invalidRosterAutoReview(request: AutoReviewRequest) {
  if (!isRosterAutoReview(request)) return false;
  return (
    request.toolName !== rosterActionToolName ||
    request.connectorKind !== "builtin" ||
    !rosterRerunReviewFacts.safeParse(request.rosterRerun).success ||
    !request.userTask.trim() ||
    request.userTask.length > ROSTER_OWNER_REQUEST_MAX ||
    hasInvalidJsonbText(request.userTask) ||
    Object.keys(request.args).length !== 0 ||
    request.botDescription !== "" ||
    request.matchingRules.length !== 0 ||
    Boolean(
      request.ownerMessages?.length ||
        request.outsideOnlyTargets?.length ||
        request.newSite ||
        request.savedContextWrite ||
        request.ownComputerAction,
    )
  );
}
