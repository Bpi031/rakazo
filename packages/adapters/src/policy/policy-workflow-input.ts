import { rosterRerunSettings } from "@rakazo/contracts";
import { hasAsciiControl } from "@rakazo/contracts/managed-text";
import { isOwnedTimedRosterRun, isTimedRosterRun } from "@rakazo/core";
import { z } from "zod";
import { RostJobOut } from "../rost-job-watch.js";

export const relative = z
  .string()
  .max(1024)
  .refine(
    (v) =>
      v.startsWith("workspace/") &&
      !(v.includes("\\") || hasAsciiControl(v)) &&
      v.split("/").every((p) => p && p !== "." && p !== ".."),
    "Use an exact workspace-relative path",
  );
export const cwd = z.union([z.literal("workspace"), relative]);
export const hex = z.string().regex(/^[a-f0-9]{64}$/);
export function timedRosterRequestFor(run: {
  botId: string;
  trigger: string;
  clientNonce: string | null;
}) {
  if (!isTimedRosterRun(run)) return;
  const parts = (run.clientNonce ?? "").split(":");
  if (isOwnedTimedRosterRun(run)) {
    // Use an explicit placeholder for absent consent so this new mode cannot be read by an
    // older worker as an ordinary card that it would instruct the model to run.
    if (parts.length === 8) {
      if (!hex.safeParse(parts[5]).success || !hex.safeParse(parts[6]).success) return;
    } else if (parts.length !== 7 || (parts[5] !== "-" && !hex.safeParse(parts[5]).success)) return;
  } else if (parts.length !== 5 && (parts.length !== 6 || !hex.safeParse(parts[5]).success)) return;
  const [, id, digest, minutes, requestId] = parts;
  const parsed = rosterRunRequest.safeParse({
    id,
    digest,
    minutes: Number(minutes),
    requestId,
    botId: run.botId,
  }).data;
  if (parsed) return { ...parsed, anchorDigest: parts.length === 8 ? parts[6] : undefined };
}
export const name = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(200);
export const rosterMinutes = z.number().int().min(1).max(1440);
const amendment = z.discriminatedUnion("action", [
  z.object({ action: z.literal("exclude"), ruleId: name, personId: name }).strict(),
  z
    .object({
      action: z.literal("quota"),
      ruleId: name,
      personId: name,
      value: z.number().int().min(0).max(1_000_000),
    })
    .strict(),
]);
export const policyWorkflowInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("conflict_status") }).strict(),
  z
    .object({
      operation: z.literal("review"),
      baseline: relative,
      baselineWorkingDirectory: cwd,
      policy: relative,
      workingDirectory: cwd,
      reason: z.string().trim().min(1).max(2000),
      suggestedMinutes: rosterMinutes.optional(),
      purpose: z.enum(["new_policy", "model_correction", "rule_change"]),
      ruleIds: z.array(name).min(1).max(128).optional(),
      diagnosisId: hex.optional(),
    })
    .strict()
    .refine(
      (v) =>
        v.purpose !== "rule_change" ||
        (v.baseline.endsWith(".rost") && v.policy.endsWith(".rost") && v.policy !== v.baseline),
      { path: ["policy"] },
    )
    .refine(
      (v) =>
        v.purpose === "rule_change"
          ? !!v.ruleIds && new Set(v.ruleIds).size === v.ruleIds.length && !v.diagnosisId
          : !v.ruleIds,
      { path: ["ruleIds"] },
    ),
  z.object({ operation: z.literal("status"), id: hex, jobOut: RostJobOut.optional() }).strict(),
  z.object({ operation: z.literal("current"), policy: relative, workingDirectory: cwd }).strict(),
  z
    .object({
      operation: z.literal("amendment_review"),
      baseline: relative,
      baselineWorkingDirectory: cwd,
      policy: relative,
      workingDirectory: cwd,
      reason: z.string().trim().min(1).max(2000),
      suggestedMinutes: rosterMinutes.optional(),
      changes: z.array(amendment).min(1).max(20),
      diagnosisId: hex.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("diagnose"),
      policy: relative,
      workingDirectory: cwd,
      seconds: z.number().int().min(1).max(300),
    })
    .strict(),
  z
    .object({
      operation: z.literal("relaxation_review"),
      flowId: hex,
      policy: relative,
      workingDirectory: cwd,
      proposal: relative,
      seconds: z.number().int().min(1).max(300),
      reason: z.string().trim().min(1).max(2000),
    })
    .strict(),
  z.object({ operation: z.literal("apply"), id: hex }).strict(),
]);
export const policyOwnerDecision = z
  .object({
    id: hex,
    digest: hex,
    decision: z.enum(["approve", "reject"]),
    confirmed: z.literal(true),
    delegation: rosterRerunSettings.optional(),
  })
  .strict()
  .refine((value) => !value.delegation || value.decision === "approve");
export const rosterPreferenceRequest = z.strictObject({
  id: hex,
  digest: hex,
  botId: z.string().min(1).max(100),
  minutes: rosterMinutes.nullable(),
});
export const rosterDelegationRequest = z.strictObject({
  id: hex,
  digest: hex,
  botId: z.string().min(1).max(100),
  settings: rosterRerunSettings.nullable(),
  confirmed: z.literal(true),
});
export const rosterRunRequest = z.strictObject({
  id: hex,
  digest: hex,
  botId: z.string().min(1).max(100),
  minutes: rosterMinutes,
  requestId: z.uuid(),
  approve: z
    .strictObject({ confirmed: z.literal(true), delegation: rosterRerunSettings.optional() })
    .optional(),
});
