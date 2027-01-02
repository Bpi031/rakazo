import { createHash } from "node:crypto";
import type { LeaveEntry } from "@rakazo/contracts";
import { hospitalActions, latestLeave, leaveDateRange } from "@rakazo/contracts";
import { z } from "zod";
import { hospitalGuard as guard, hospitalAccessFor } from "../contact-list/hospital-access.js";
import type { HospitalState, HospitalStore } from "../contact-list/hospital-store.js";
import { doctorsForMonth, HospitalError } from "../contact-list/hospital-store.js";
import {
  leaveReviewState,
  proxyLeaveDoctor,
  saveLeaveReasons,
  stageLeaveApplication,
  stageLeaveReview,
  usesLeaveSystem,
} from "./leave-domain.js";

export const leaveBatchInputSchema = z.strictObject({
  operationId: z.uuid(),
  rows: z
    .array(
      z.strictObject({
        doctorId: z.string().min(1).max(160),
        corpId: hospitalActions.proxy.shape.corpId,
        application: hospitalActions.proxy.shape.entry,
      }),
    )
    .min(1)
    .max(200),
});
export type LeaveBatchInput = z.infer<typeof leaveBatchInputSchema>;
export type LeaveBatchDecision = "approved" | "pending";
export type LeaveBatchPreviewRow = {
  doctorId: string;
  corpId: string;
  name: string;
  application: LeaveEntry;
  warnings: string[];
};
export type PreparedLeaveBatch = {
  status: "prepared";
  actorId: string;
  spaceId: string;
  revision: number;
  input: LeaveBatchInput;
  payloadHash: string;
  basis: string;
  rulesVersion: string;
  rows: LeaveBatchPreviewRow[];
  legacyMonths: string[];
  canApprove: boolean;
  directIssues: { row: number; message: string }[];
};

const batchReceiptSchema = z.object({
  operationId: z.uuid(),
  payloadHash: z.string(),
  decision: z.enum(["approved", "pending"]),
  reviewReason: z.string(),
  requests: z.array(
    z.object({ requestId: z.string(), doctorId: z.string(), version: z.number().int().positive() }),
  ),
});
type SavedReceipt = z.infer<typeof batchReceiptSchema>;
export type LeaveBatchReceipt = Omit<SavedReceipt, "payloadHash" | "reviewReason"> & {
  replayed: boolean;
};
export type LeaveBatchPreview =
  | PreparedLeaveBatch
  | { status: "completed"; receipt: LeaveBatchReceipt };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const receiptKey = (actorId: string, operationId: string) =>
  `leave-batch-operation:${digest([actorId, operationId])}`;
function stateBasis(state: HospitalState) {
  return digest({
    revision: state.revision,
    doctors: state.doctors,
    pastGuests: state.pastGuests,
    guestStarts: [...(state.guestStarts ?? [])],
    requests: state.requests,
    settings: state.settings,
    months: state.months,
  });
}
function result(receipt: SavedReceipt, replayed: boolean): LeaveBatchReceipt {
  const { operationId, decision, requests } = receipt;
  return { operationId, decision, requests, replayed };
}
async function priorReceipt(store: HospitalStore, actorId: string, input: LeaveBatchInput) {
  const saved = await store.get(receiptKey(actorId, input.operationId), batchReceiptSchema);
  guard(
    !saved || saved.payloadHash === digest(input),
    "This batch was already used. Start a new batch for different leave.",
    409,
  );
  return saved;
}
function monthsFor(entry: LeaveEntry) {
  // Ward cutover follows the whole stored interval, including excluded days.
  return [...new Set(leaveDateRange(entry.start, entry.end).map((date) => date.slice(0, 7)))];
}
function batchDoctor(state: HospitalState, row: LeaveBatchInput["rows"][number]) {
  const doctor = proxyLeaveDoctor(state, { ...row, entry: row.application });
  for (const month of monthsFor(row.application))
    guard(
      doctorsForMonth(state, month).some((person) => person.id === doctor.id),
      "This registration is not active for every selected month.",
      409,
    );
  return doctor;
}

function planBatch(state: HospitalState, input: LeaveBatchInput) {
  const pending = structuredClone(state);
  const rows = input.rows.map((row) => {
    const doctor = batchDoctor(pending, row);
    const submission = stageLeaveApplication(pending, "proxy", { entry: row.application }, doctor);
    return {
      ...submission,
      doctorId: doctor.id,
      corpId: doctor.corpId,
      name: doctor.name,
      application: row.application,
      warnings: [] as string[],
    };
  });
  const approval = structuredClone(pending);
  const directIssues: PreparedLeaveBatch["directIssues"] = [];
  for (const [index, row] of rows.entries()) {
    const review = leaveReviewState(approval, new Set([row.requestId]));
    row.warnings = review.checks[row.requestId] ?? [];
    try {
      // Only this discarded copy receives the placeholder. A write requires the person's reason.
      stageLeaveReview(approval, {
        id: row.requestId,
        version: row.version,
        decision: "approved",
        reason: "Preview only",
        reviewToken: review.reviewTokens[row.requestId],
      });
    } catch (error) {
      if (!(error instanceof HospitalError)) throw error;
      directIssues.push({ row: index + 1, message: error.message });
    }
  }
  const months = new Set(input.rows.flatMap((row) => monthsFor(row.application)));
  const legacyMonths = [...months]
    .filter((month) => !usesLeaveSystem(state, month) && usesLeaveSystem(pending, month))
    .sort();
  return {
    rows: rows.map(({ requestId: _id, version: _version, ...row }) => row),
    legacyMonths,
    directIssues,
  };
}

/** Call under the Space's hospital transaction lock; this never writes leave or receipts. */
export async function previewLeaveBatch(
  store: HospitalStore,
  state: HospitalState,
  actorId: string,
  value: unknown,
): Promise<LeaveBatchPreview> {
  const input = leaveBatchInputSchema.parse(value);
  const rights = await hospitalAccessFor(store, state, { userId: actorId, spaceId: store.spaceId });
  guard(rights.canProxy);
  const prior = await priorReceipt(store, actorId, input);
  if (prior) return { status: "completed", receipt: result(prior, true) };
  const plan = planBatch(state, input);
  return {
    status: "prepared",
    actorId,
    spaceId: store.spaceId,
    revision: state.revision,
    input,
    payloadHash: digest(input),
    basis: stateBasis(state),
    rulesVersion: digest(state.settings),
    ...plan,
    canApprove: rights.canReview && plan.directIssues.length === 0,
  };
}

/** The caller rechecks the run and owns one transaction/lock for the complete batch. */
export async function applyLeaveBatch(
  store: HospitalStore,
  state: HospitalState,
  actorId: string,
  prepared: PreparedLeaveBatch,
  decision: LeaveBatchDecision,
  reviewReason = "",
): Promise<LeaveBatchReceipt> {
  guard(prepared.actorId === actorId && prepared.spaceId === store.spaceId);
  const input = leaveBatchInputSchema.parse(prepared.input);
  const choice = z.enum(["approved", "pending"]).parse(decision);
  const reason = hospitalActions.review.shape.reason.parse(reviewReason).trim();
  const rights = await hospitalAccessFor(store, state, { userId: actorId, spaceId: store.spaceId });
  guard(rights.canProxy && (choice === "pending" || rights.canReview));
  guard(prepared.payloadHash === digest(input), "The batch changed. Review it again.", 409);
  const prior = await priorReceipt(store, actorId, input);
  if (prior) {
    guard(
      prior.decision === choice && prior.reviewReason === (choice === "approved" ? reason : ""),
      "This batch already has a different decision.",
      409,
    );
    return result(prior, true);
  }
  guard(
    prepared.revision === state.revision && prepared.basis === stateBasis(state),
    "The records or rules changed. Review this batch again.",
    409,
  );
  const plan = planBatch(state, input);
  guard(
    digest([prepared.rows, prepared.legacyMonths, prepared.directIssues]) ===
      digest([plan.rows, plan.legacyMonths, plan.directIssues]),
    "The batch review changed. Review it again.",
    409,
  );
  if (choice === "approved") {
    guard(!plan.directIssues.length, plan.directIssues[0]?.message, 409);
    guard(
      !plan.rows.some((row) => row.warnings.length) || !!reason,
      "Give a reason when approving despite warnings.",
      400,
    );
  }
  const working = structuredClone(state);
  const requests: SavedReceipt["requests"] = [];
  const audit = [];
  for (const [index, row] of input.rows.entries()) {
    const doctor = batchDoctor(working, row);
    const { requestId, version } = stageLeaveApplication(
      working,
      "proxy",
      { entry: row.application },
      doctor,
    );
    if (choice === "approved") {
      const review = leaveReviewState(working, new Set([requestId]));
      stageLeaveReview(working, {
        id: requestId,
        version,
        decision: "approved",
        reason,
        reviewToken: review.reviewTokens[requestId],
      });
    }
    const entry = latestLeave(working.requests.find((request) => request.id === requestId)!)!;
    requests.push({ requestId, doctorId: doctor.id, version });
    audit.push({
      id: requestId,
      doctorId: doctor.id,
      version,
      decision: choice,
      reason: choice === "approved" ? reason : "",
      warnings: entry.decisionWarnings ?? plan.rows[index]!.warnings,
      rulesVersion: entry.decisionRulesVersion ?? prepared.rulesVersion,
    });
  }
  await store.save(
    working,
    actorId,
    "leaveBatch",
    JSON.stringify({
      operationId: input.operationId,
      requests: audit,
      legacyMonths: plan.legacyMonths,
    }),
  );
  await saveLeaveReasons(
    store,
    requests.map((request, index) => ({
      ...request,
      additionalReasons: input.rows[index]!.application.additionalReasons,
    })),
  );
  const receipt: SavedReceipt = {
    operationId: input.operationId,
    payloadHash: prepared.payloadHash,
    decision: choice,
    reviewReason: choice === "approved" ? reason : "",
    requests,
  };
  await store.put(receiptKey(actorId, input.operationId), receipt);
  return result(receipt, false);
}
