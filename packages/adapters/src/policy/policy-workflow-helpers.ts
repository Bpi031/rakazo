import type { PrismaClient } from "@rakazo/db";
import { readManagedRuntimeAsset } from "../storage/managed-runtime-assets.js";
import { teamDigest } from "../teams/team-policy.js";

export const sourceReviewHelper = () => readManagedRuntimeAsset("policy-workflow.py");
export const priorityHelper = () => readManagedRuntimeAsset("policy-priority-helper.py");
export const relaxationHelper = () => readManagedRuntimeAsset("policy-relaxation.py");
export const amendmentHelper = () => readManagedRuntimeAsset("policy-amendment.py");
export const rosterCalendarHelper = () => readManagedRuntimeAsset("policy-roster-calendar.py");

// Only the diagnosis command and its result handling changed between these
// exact builds. Source capture and amendment verification are unchanged.
const diagnosisOnlyUpgrade = new Map([
  [
    "c6e0d3db3681d5137604b5a5cc42471a6428966b9315b37b9a5b472f46202bf7",
    "5b1f301643a1be47c37cdf6239640cbedfe3185566359f2b39a19873924d5de6",
  ],
  [
    "233ec3a610c64eacbc2637665213e31d12ae5e3f89caaba6f7bb483f522625c5",
    "712ba9598c61effb3537a376ed19aa59369169ad12fac89de13a5474e33012e7",
  ],
]);
export function reviewHelperMatches(saved: string, installed: string) {
  return saved === installed || diagnosisOnlyUpgrade.get(saved) === installed;
}

export const applicationId = (reviewId: string) =>
  teamDigest({ reviewId, kind: "protected_apply" });

export async function reviewStatus(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  review: { id: string; status: string; expiresAt: Date | null },
  exception: boolean,
) {
  const { id, status, expiresAt } = review;
  // Older workers recorded the claim separately. An interrupted application
  // must not look like an unused approval, even after its deadline passes.
  if (exception && status === "approved") {
    const claim = await db.agentWorkbenchRecord.findUnique({
      where: { id: applicationId(id) },
      select: { status: true },
    });
    if (claim) return claim.status === "applying" ? "applying" : "needs_attention";
  }
  return (status === "approved" || status === "pending" || status === "checked") &&
    expiresAt &&
    expiresAt.getTime() <= Date.now()
    ? "expired"
    : status;
}

export const helperDigest = () =>
  teamDigest({ helper: sourceReviewHelper(), library: priorityHelper() });
export const relaxationDigest = () =>
  teamDigest({ helper: relaxationHelper(), library: priorityHelper() });
export const amendmentDigest = () =>
  teamDigest({
    helper: amendmentHelper(),
    sourceReview: sourceReviewHelper(),
    library: priorityHelper(),
  });

// A negative decision is part of the review history too. Do not skip it
// when looking up the current draft, or mix exceptions with source edits.
export function latestReview(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  actor: { userId: string; spaceId: string },
  botId: string,
  capture: { policy: string; workingDirectory: string },
  relaxation = false,
) {
  const exception = { payload: { path: ["review", "purpose"], equals: "bounded_exception" } };
  return db.agentWorkbenchRecord.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      botId,
      kind: "policy_owner_review",
      AND: [
        { payload: { path: ["review", "capture", "policy"], equals: capture.policy } },
        {
          payload: {
            path: ["review", "capture", "workingDirectory"],
            equals: capture.workingDirectory,
          },
        },
        relaxation ? exception : { NOT: exception },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, digest: true, status: true, expiresAt: true },
  });
}
