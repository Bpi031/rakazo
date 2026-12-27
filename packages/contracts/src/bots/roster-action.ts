import { z } from "zod";

export const rosterRunSeconds = z.number().int().min(1).max(86400);
export const MIN_OWNED_ROSTER_SECONDS = 10;
export const rosterOwnedRunSeconds = rosterRunSeconds.min(MIN_OWNED_ROSTER_SECONDS);
export const rosterRequestedDuration = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("usual") }),
  z.strictObject({ mode: z.literal("explicit"), seconds: rosterRunSeconds }),
  z.strictObject({ mode: z.literal("adaptive"), seconds: rosterOwnedRunSeconds }),
]);

export const rosterDraftKind = z.enum(["assignment_draft", "call_list_draft", "roster_document"]);
export const rosterActionToolName = "roster_action";
export const rosterRerunReviewVersion = "roster-review/v1";
export const rosterCaseMonth = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/u);

// Choose the exact month from the server's case list, never a path or permission record.
export const rosterRerunRequest = z.strictObject({
  operation: z.literal("request_rerun"),
  case: rosterCaseMonth,
  duration: rosterRequestedDuration,
  outputs: z
    .array(rosterDraftKind)
    .min(1)
    .max(rosterDraftKind.options.length)
    .refine(
      (outputs) => new Set(outputs).size === outputs.length,
      "Choose each draft at most once",
    ),
});
export const rosterActionRequest = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list_reruns") }),
  rosterRerunRequest,
  z.strictObject({ operation: z.literal("status"), case: rosterCaseMonth.optional() }),
]);

// These settings are authenticated inputs, not part of the agent's proposal.
export const rosterRerunSettings = z
  .strictObject({
    preferredSeconds: rosterOwnedRunSeconds,
    maximumSeconds: rosterOwnedRunSeconds,
  })
  .refine(({ preferredSeconds, maximumSeconds }) => preferredSeconds <= maximumSeconds);

export type RosterRequestedDuration = z.infer<typeof rosterRequestedDuration>;
export type RosterRerunSettings = z.infer<typeof rosterRerunSettings>;

export const rosterRerunConsentView = z.strictObject({
  grant: z
    .strictObject({
      caseMonth: rosterCaseMonth,
      preferredSeconds: rosterRunSeconds,
      maximumSeconds: rosterRunSeconds,
      expiresAt: z.iso.datetime(),
    })
    .refine((grant) => grant.preferredSeconds <= grant.maximumSeconds)
    .nullable(),
});
export type RosterRerunConsentView = z.infer<typeof rosterRerunConsentView>;

/** Only server-verified, non-content data for the approval model. */
export const rosterRerunReviewFacts = z.strictObject({
  schema: z.literal(rosterRerunReviewVersion),
  caseMonth: rosterCaseMonth,
  action: z.literal("rerun"),
  policy: z.literal("approved_current"),
  inputs: z.literal("unchanged"),
  requestedSeconds: rosterOwnedRunSeconds,
  withinDelegation: z.literal(true),
  durationSource: z.enum(["manager_default", "explicit_request", "agent_choice"]),
  otherJob: z.literal("none"),
  destination: z.literal("same_private_chat"),
  outputKinds: rosterRerunRequest.shape.outputs,
});
export type RosterRerunReviewFacts = z.infer<typeof rosterRerunReviewFacts>;
