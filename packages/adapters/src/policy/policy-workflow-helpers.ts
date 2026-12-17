import { readManagedRuntimeAsset } from "../storage/managed-runtime-assets.js";
import { teamDigest } from "../teams/team-policy.js";

export const sourceReviewHelper = () => readManagedRuntimeAsset("policy-workflow.py");
export const priorityHelper = () => readManagedRuntimeAsset("policy-priority-helper.py");
export const relaxationHelper = () => readManagedRuntimeAsset("policy-relaxation.py");
export const amendmentHelper = () => readManagedRuntimeAsset("policy-amendment.py");
export const rosterCalendarHelper = () => readManagedRuntimeAsset("policy-roster-calendar.py");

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
