import type { AdapterContext } from "@rakazo/adapter-kit";
import { rosterDraftKind } from "@rakazo/contracts";
import type { Prisma, Run, RunLease } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { RostJobOut, RostWatchIdentity } from "../rost-job-watch.js";
import { teamDigest } from "../teams/team-policy.js";
import { hex } from "./policy-workflow-input.js";
import { ownedRosterOutputId, readOwnedRosterWatch } from "./roster-launch.js";
import { rosterLaunchKind } from "./roster-launch-slot.js";
import { ruleTasksBlockRun } from "./rule-task-records.js";
import { eligibleManager } from "./solve-memory.js";

const ownedWatchTag = z.object({ ownedLaunchId: hex });
const reviewPayload = z.object({
  review: z.looseObject({
    computerId: z.string(),
    snapshot: z.looseObject({ candidate: z.unknown() }),
  }),
  receipt: z.object({ decision: z.literal("approve") }),
});
export const ROSTER_DELIVERY_RESUME_PREFIX = "roster-delivery:";
export function isRosterDeliveryResume(run: Pick<Run, "trigger" | "clientNonce">) {
  return run.trigger === "routine" && run.clientNonce?.startsWith(ROSTER_DELIVERY_RESUME_PREFIX);
}

/** Only whole, unquoted, plain status questions are advisory for an already-owned delivery.
 * This is not an intent classifier and never supplies launch or resume authority.
 */
export function isPlainRosterStatusQuestion(text: string) {
  return /^(?:(?:please )?(?:(?:check|show)(?: (?:me|the))? (?:roster |job |solve )?(?:status|progress)|is the (?:roster|job|solve) still running)|(?:status|progress|狀態|進度)|(?:請)?(?:查(?:看|詢)?|睇下)(?:更表|排班|工作)?(?:狀態|進度))[.?!。？！]?$/iu.test(
    text.trim(),
  );
}

export async function latestRosterDeliveryMessage(
  tx: Prisma.TransactionClient,
  scope: { threadId: string; branchId: string | null; userId: string },
  originalSourceId?: string,
) {
  const sources = await tx.message.findMany({
    where: { threadId: scope.threadId, branchId: scope.branchId, role: "user" },
    orderBy: { seq: "desc" },
    take: originalSourceId ? 12 : 1,
    select: {
      id: true,
      authorUserId: true,
      replyToMessageId: true,
      blocks: true,
      externalTranscriptFor: { select: { id: true } },
    },
  });
  for (const source of sources) {
    if (source.authorUserId !== scope.userId || source.externalTranscriptFor) return;
    const read = readMessageBlocks(source);
    if (!read.intact) return;
    const block = read.blocks[0];
    if (
      originalSourceId &&
      source.id !== originalSourceId &&
      !source.replyToMessageId &&
      read.blocks.length === 1 &&
      block?.kind === "text" &&
      isPlainRosterStatusQuestion(block.text)
    )
      continue;
    return { id: source.id, source, blocks: read.blocks, digest: teamDigest(source.blocks) };
  }
}

export async function readRosterDeliveryClaim(
  tx: Prisma.TransactionClient,
  scope: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    branchId: string | null;
    checkpointGeneration: number;
  },
  routineId: string,
  id: string,
) {
  const owner = { spaceId: scope.spaceId, userId: scope.userId, botId: scope.botId };
  const routine = await tx.routine.findFirst({
    where: { ...owner, id: routineId, threadId: scope.threadId, active: false },
    select: { jobWatch: true },
  });
  const watch = RostWatchIdentity.safeParse(routine?.jobWatch).data;
  if (
    !watch ||
    watch.checkpointGeneration !== scope.checkpointGeneration ||
    ownedWatchTag.safeParse(routine?.jobWatch).data?.ownedLaunchId !== id
  )
    return;
  const claim = await readOwnedRosterWatch(tx, scope, { ...watch, ownedLaunchId: id }, true);
  if (
    !claim ||
    !["terminal", "validating", "delivered", "delivery_retired"].includes(claim.compare.status) ||
    claim.saved.watchId !== routineId ||
    claim.saved.completion?.wakeReason !== "completion"
  )
    return;
  return { claim, watch };
}

export function latestApprovedRosterReview(
  tx: Prisma.TransactionClient,
  owner: { spaceId: string; userId: string; botId: string },
) {
  return tx.agentWorkbenchRecord.findFirst({
    // A draft or rejected review does not replace the already-approved policy. Delivery still
    // independently fences newer manager instructions and lets a newer approved revision win.
    where: { ...owner, kind: "policy_owner_review", status: "approved" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, digest: true, status: true, expiresAt: true, payload: true },
  });
}

export async function readRosterDeliveryTarget(
  tx: Prisma.TransactionClient,
  scope: Parameters<typeof readRosterDeliveryClaim>[1],
  routineId: string,
  id: string,
) {
  const delivery = await readRosterDeliveryClaim(tx, scope, routineId, id);
  if (!delivery || delivery.claim.compare.status === "delivery_retired") return;
  const { claim, watch } = delivery;
  const { spaceId, userId, botId } = scope;
  const review = await latestApprovedRosterReview(tx, { spaceId, userId, botId });
  const approved = reviewPayload.safeParse(review?.payload).data;
  const { intent } = claim.saved;
  if (
    !review ||
    review.id !== intent.reviewId ||
    review.digest !== intent.reviewDigest ||
    review.status !== "approved" ||
    (review.expiresAt && review.expiresAt <= new Date()) ||
    approved?.review.computerId !== watch.computerId ||
    teamDigest(approved.review) !== review.digest
  )
    return;
  return { claim, watch, candidate: approved.review.snapshot.candidate };
}
export const rosterReadbackReceipt = z.strictObject({
  schema: z.literal("rakazo/roster-draft-readback/v1"),
  kind: rosterDraftKind,
  binding: hex,
  reviewDigest: hex,
  solutionSha256: hex,
  sha256: hex,
});
type ReadbackReceipt = z.infer<typeof rosterReadbackReceipt>;

/** Installed host verifier, never a tool verdict. It runs the reviewed decoder against the
 * saved file and exact candidate. For documents it checks decoded content, not just the file
 * type or a checksum. Contract checks must run if applicable; unsupported profiles fail closed.
 */
export type RosterDraftVerifier = (
  draft: Omit<ReadbackReceipt, "schema" | "sha256"> & {
    computerId: string;
    caseMonth: string;
    out: string;
    filePath: string;
  },
  context: AdapterContext,
) => Promise<ReadbackReceipt | undefined>;

export type RosterDraftReview = {
  spaceId: string;
  userId: string;
  botId: string;
  computerId: string;
  reviewDigest: string;
};

export type QualifiedRosterDraftVerifier = RosterDraftVerifier & {
  supportsReview(review: RosterDraftReview): boolean;
};

/** Host-only exporter. Installed profiles may locate an existing draft or rebuild it from the
 * pinned solution. This capability does not accept tool calls, commands, or a solve allowance.
 */
export type QualifiedRosterDraftPreparation = ((
  input: RosterDraftReview & {
    out: string;
    binding: string;
    caseMonth: string;
    solutionSha256: string;
    kind: z.infer<typeof rosterDraftKind>;
  },
  context: AdapterContext,
) => Promise<string | undefined>) & { supportsReview(review: RosterDraftReview): boolean };

export function isOwnedDraftPath(out: string, filePath: string, kind: ReadbackReceipt["kind"]) {
  return (
    RostJobOut.safeParse(filePath).success &&
    filePath.startsWith(`${out}/exports/`) &&
    filePath.endsWith(kind === "roster_document" ? ".docx" : ".xlsx")
  );
}

export function ownedDraftOutput(path: string) {
  const output = path.split("/exports/", 1)[0];
  return ownedRosterOutputId(output) ? output : undefined;
}

/** A direct follow-up can format a delivered candidate, but cannot substitute one. */
export async function readInteractiveRosterDraft(
  tx: Prisma.TransactionClient,
  run: Run,
  lease: RunLease,
  out: string,
) {
  const id = ownedRosterOutputId(out);
  if (
    !id ||
    run.trigger !== "user" ||
    !run.sourceMessageId ||
    run.retryOfRunId ||
    run.delegatedFromRunId ||
    run.routineId
  )
    return;
  const scope = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    threadId: run.threadId,
    branchId: run.branchId,
    checkpointGeneration: run.checkpointGeneration,
  };
  const live = await tx.run.findFirst({
    where: {
      ...scope,
      id: run.id,
      sourceMessageId: run.sourceMessageId,
      status: "running",
      leaseOwner: lease.owner,
      leaseFence: lease.fence,
      leaseExpiresAt: { gt: new Date() },
      thread: {
        spaceId: run.spaceId,
        botId: run.botId,
        userId: run.userId,
        activeBranchId: run.branchId,
        checkpointGeneration: run.checkpointGeneration,
        checkpointBlocked: false,
        groupId: null,
        externalConversationId: null,
      },
    },
    select: { id: true },
  });
  if (!live || !(await eligibleManager(tx, scope))) return;
  const latest = await latestRosterDeliveryMessage(tx, scope);
  if (latest?.id !== run.sourceMessageId) return;
  const launch = await tx.agentWorkbenchRecord.findFirst({
    where: {
      id,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      kind: rosterLaunchKind,
      status: "delivered",
    },
    select: { payload: true },
  });
  const watchId = z.object({ watchId: z.string().min(1) }).safeParse(launch?.payload).data?.watchId;
  if (!watchId) return;
  const target = await readRosterDeliveryTarget(tx, scope, watchId, id);
  if (target?.claim.compare.status !== "delivered" || target.watch.out !== out) return;
  const { drafts, intent } = target.claim.saved;
  const baseline = drafts?.[0]?.solutionSha256;
  if (
    !baseline ||
    drafts?.some((draft) => draft.solutionSha256 !== baseline) ||
    (await ruleTasksBlockRun(tx, scope, intent.caseMonth, intent.reviewId, target.candidate))
  )
    return;
  return {
    ...target,
    baseline,
    sourceDigest: latest.digest,
  };
}

/** An owned completion never falls back to a regular attachment, even if its watch was lost. */
export async function ownedRosterDeliveryId(tx: Prisma.TransactionClient, run: Run) {
  if (run.trigger !== "routine") return;
  const owner = { spaceId: run.spaceId, userId: run.userId, botId: run.botId };
  const launch = await tx.agentWorkbenchRecord.findFirst({
    where: {
      ...owner,
      kind: rosterLaunchKind,
      OR: [
        { payload: { path: ["completion", "runId"], equals: run.id } },
        { payload: { path: ["deliveryResume", "runId"], equals: run.id } },
      ],
    },
    select: { id: true },
  });
  if (launch) return launch.id;
  if (!run.routineId) return;
  const routine = await tx.routine.findFirst({
    where: { ...owner, id: run.routineId, threadId: run.threadId },
    select: { jobWatch: true },
  });
  return ownedWatchTag.safeParse(routine?.jobWatch).data?.ownedLaunchId;
}

/** Re-read inside the attachment transaction too. Its thread row is already locked. */
export async function readRosterDelivery(
  tx: Prisma.TransactionClient,
  run: Run,
  lease: RunLease,
  id: string,
) {
  if (!run.routineId || run.trigger !== "routine" || run.retryOfRunId || run.delegatedFromRunId)
    return;
  const owner = { spaceId: run.spaceId, userId: run.userId, botId: run.botId };
  const scope = {
    ...owner,
    threadId: run.threadId,
    branchId: run.branchId,
    checkpointGeneration: run.checkpointGeneration,
  };
  const live = await tx.run.findFirst({
    where: {
      ...scope,
      id: run.id,
      trigger: "routine",
      routineId: run.routineId,
      status: "running",
      leaseOwner: lease.owner,
      leaseFence: lease.fence,
      leaseExpiresAt: { gt: new Date() },
      thread: {
        ...owner,
        activeBranchId: scope.branchId,
        checkpointGeneration: scope.checkpointGeneration,
        checkpointBlocked: false,
        groupId: null,
        externalConversationId: null,
      },
    },
    select: { id: true },
  });
  if (!live || !(await eligibleManager(tx, scope))) return;
  const target = await readRosterDeliveryTarget(tx, scope, run.routineId, id);
  if (!target) return;
  const { claim } = target;
  const resume = claim.saved.deliveryResume;
  if (
    resume
      ? run.id !== resume.runId ||
        run.clientNonce !== `${ROSTER_DELIVERY_RESUME_PREFIX}${resume.requestId}` ||
        !isRosterDeliveryResume(run)
      : claim.saved.completion?.runId !== run.id || isRosterDeliveryResume(run)
  )
    return;
  const { intent } = claim.saved;
  const latest = await latestRosterDeliveryMessage(
    tx,
    scope,
    resume ? undefined : intent.sourceMessageId,
  );
  if (!latest) return;
  if (resume) {
    if (latest.id !== resume.messageId || latest.digest !== resume.messageDigest) return;
    return target;
  }
  if (intent.cardAnchorDigest) {
    const digest = teamDigest(latest.blocks);
    if (
      latest.id !== intent.sourceMessageId ||
      digest !== intent.cardAnchorDigest ||
      teamDigest(digest) !== claim.saved.sourceTextDigest
    )
      return;
    return target;
  }
  if (
    latest.id !== intent.sourceMessageId ||
    latest.source.replyToMessageId ||
    !latest.blocks.every((block) => block.kind === "text") ||
    teamDigest(
      latest.blocks.map((block) => (block.kind === "text" ? block.text : "")).join("\n"),
    ) !== claim.saved.sourceTextDigest
  )
    return;
  return target;
}

export async function existingRosterDraft(
  tx: Prisma.TransactionClient,
  run: Run,
  delivery: NonNullable<Awaited<ReturnType<typeof readRosterDelivery>>>,
  kind: ReadbackReceipt["kind"],
) {
  const draft = delivery.claim.saved.drafts?.find((item) => item.kind === kind);
  if (!draft) return;
  const artifact = await tx.artifact.findFirst({
    where: {
      id: draft.artifactId,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      branchId: run.branchId,
      checkpointHidden: false,
      groupId: null,
      hash: draft.sha256,
    },
    select: { id: true, runId: true },
  });
  const message = await tx.message.findFirst({
    where: { id: draft.messageId, threadId: run.threadId, branchId: run.branchId, role: "bot" },
    select: { id: true, runId: true, blocks: true },
  });
  // A missing saved message or file needs attention, not a second publication.
  const blocks = message && readMessageBlocks(message);
  if (
    !artifact?.runId ||
    !message ||
    message.runId !== artifact.runId ||
    !blocks?.intact ||
    !blocks.blocks.some((block) => block.kind === "file" && block.artifactId === artifact.id)
  )
    throw new Error("The previous roster attachment is unavailable.");
  return draft;
}
