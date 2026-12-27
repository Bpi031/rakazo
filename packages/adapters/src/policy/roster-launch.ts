import type { AutoReviewRequest, AutoReviewResult } from "@rakazo/adapter-kit";
import {
  MIN_OWNED_ROSTER_SECONDS,
  rosterActionToolName,
  rosterCaseMonth,
  rosterDraftKind,
  rosterRerunRequest,
  rosterRerunReviewFacts,
  rosterRerunReviewVersion,
  rosterRunSeconds,
} from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, isOwnedTimedRosterRun } from "@rakazo/core";
import type { Prisma, PrismaClient, Run, RunLease } from "@rakazo/db";
import { checkpointThreadLock, readMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import {
  invalidRosterAutoReview,
  ROSTER_OWNER_REQUEST_MAX,
  rosterAutoReviewAllowed,
} from "../approvals/roster-auto-review.js";
import type { pollRostJobWatch } from "../rost-job-watch.js";
import { RostWatchIdentity, rostJobOutcome } from "../rost-job-watch.js";
import { teamDigest } from "../teams/team-policy.js";
import { hex, timedRosterRequestFor } from "./policy-workflow-input.js";
import {
  rosterLaunchHoldingStates,
  rosterLaunchKind,
  rosterLaunchSlotOccupied,
} from "./roster-launch-slot.js";
import { ruleTasksBlockRun } from "./rule-task-records.js";
import {
  eligibleManager,
  latestApproval,
  maximumMinutes,
  readRosterRerunDelegation,
  reviewScope,
} from "./solve-memory.js";

const scopeSchema = z.strictObject({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  computerId: z.string().min(1),
  branchId: z.string().min(1).nullable(),
  checkpointGeneration: z.number().int().nonnegative(),
});

const admission = z.strictObject({
  scope: scopeSchema,
  runId: z.string().min(1),
  sourceMessageId: z.string().min(1),
  workerId: z.string().min(1),
  leaseFence: z.number().int().positive(),
  reviewId: hex,
  reviewDigest: hex,
  grantVersion: z.uuid().optional(),
  cardRequestId: z.uuid().optional(),
  cardAnchorDigest: hex.optional(),
  caseMonth: rosterCaseMonth,
  durationSource: rosterRerunReviewFacts.shape.durationSource,
  seconds: rosterRunSeconds,
  outputs: rosterRerunRequest.shape.outputs,
});

type Admission = z.infer<typeof admission>;
const cardApprovalVersion = "rakazo/roster-card-approval/v1";
function hasOneAuthority(
  action: Pick<Admission, "grantVersion" | "cardRequestId" | "cardAnchorDigest" | "durationSource">,
) {
  return action.cardRequestId
    ? !action.grantVersion && action.durationSource === "explicit_request"
    : !!action.grantVersion && !action.cardAnchorDigest;
}
export type BoundLaunch = Admission & { id: string; out: string };
const receiptSchema = z.strictObject({
  binding: hex,
  out: z.string(),
  reviewDigest: hex,
  reservedSeconds: rosterRunSeconds,
});
type Receipt = z.infer<typeof receiptSchema>;
const deliveredDraft = z.strictObject({
  kind: rosterDraftKind,
  artifactId: z.string().min(1),
  messageId: z.string().min(1),
  solutionSha256: hex,
  sha256: hex,
});
type WatchedJob = Awaited<ReturnType<typeof pollRostJobWatch>>;
export type OwnedRosterWatch = Pick<WatchedJob, "binding" | "computerId"> & {
  id: string;
  branchId: string | null;
};
const launchIntentSchema = admission.omit({ workerId: true, leaseFence: true }).extend({
  id: hex,
  out: z.string(),
  threadId: z.string(),
});
const launchRecordSchema = launchIntentSchema.extend({
  lease: admission.pick({ workerId: true, leaseFence: true }),
  sourceTextDigest: hex,
  reviewPass: z
    .discriminatedUnion("schema", [
      z.strictObject({
        schema: z.literal(rosterRerunReviewVersion),
        digest: hex,
        model: z.string().regex(/^[A-Za-z0-9.@:_/-]{1,200}$/u),
      }),
      z.strictObject({ schema: z.literal(cardApprovalVersion), digest: hex }),
    ])
    .optional(),
  receipt: receiptSchema.optional(),
  watchId: z.string().min(1).max(200).optional(),
  completion: z
    .strictObject({
      runId: z.string().min(1),
      wakeReason: z.enum(["completion", "failure", "required_decision"]),
      outcome: rostJobOutcome.optional(),
    })
    .optional(),
  drafts: z.array(deliveredDraft).max(rosterDraftKind.options.length).optional(),
  deliveryResume: z
    .strictObject({
      runId: z.string().min(1),
      requestId: z.uuid(),
      offer: hex,
      messageId: z.string().min(1),
      messageDigest: hex,
      solutionSha256: hex,
    })
    .optional(),
  deliveryRetirement: z
    .strictObject({
      requestId: z.uuid(),
      offer: hex,
      reason: z.enum(["superseded", "expired"]),
      recordedAt: z.iso.datetime(),
    })
    .optional(),
});
const statusSchema = z.enum([
  "reserved",
  "dispatching",
  "running",
  "watching",
  "watch_unconfirmed",
  "outcome_unknown",
  "superseded",
  "needs_decision",
  "runtime_unavailable",
  "terminal",
  "failed",
  "no_candidate",
  "validating",
  "delivered",
  "delivery_retired",
]);
const observationSchema = receiptSchema.extend({ status: z.enum(["running", "terminal"]) });
const progressWatchSchema = z.object({
  ...RostWatchIdentity.shape,
  ownedLaunchId: hex,
  lastCheckedAt: z.iso.datetime().optional(),
});
export type LaunchIntent = z.infer<typeof launchIntentSchema>;
export type RosterLaunchObserver = (
  launch: LaunchIntent,
) => Promise<z.infer<typeof observationSchema> | undefined>;
export const rosterWatchRecoveryStates = [
  "reserved",
  "dispatching",
  "outcome_unknown",
  "running",
  "watch_unconfirmed",
  "terminal",
] as const;
type Result =
  | { status: "occupied" | "not_current" | "request_already_used" }
  | { status: "below_minimum"; minimumSeconds: number }
  | { status: z.infer<typeof statusSchema>; out: string };

async function lockThread(tx: Prisma.TransactionClient, scope: Admission["scope"]) {
  await checkpointThreadLock(tx, scope.threadId);
  // Regular message sends serialize on this row, including sends without checkpoints enabled.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${scope.threadId} FOR UPDATE`;
}

async function currentSourceText(tx: Prisma.TransactionClient, action: Admission) {
  const {
    scope,
    runId,
    sourceMessageId,
    reviewId,
    reviewDigest,
    grantVersion,
    seconds,
    cardRequestId,
  } = action;
  if (seconds > maximumMinutes() * 60 || !hasOneAuthority(action)) return;
  const { threadId, branchId, checkpointGeneration, botId, userId, spaceId, computerId } = scope;
  const owner = { spaceId, botId, userId };
  const current = await tx.run.findFirst({
    where: {
      ...owner,
      id: runId,
      threadId,
      branchId,
      checkpointGeneration,
      sourceMessageId,
      sourceMessage: { externalTranscriptFor: null },
      externalMessage: null,
      status: "running",
      trigger: cardRequestId ? "follow_up" : "user",
      retryOfRunId: null,
      routineId: null,
      delegatedFromRunId: null,
      leaseOwner: action.workerId,
      leaseFence: action.leaseFence,
      leaseExpiresAt: { gt: new Date() },
      bot: {
        spaceId,
        userId,
        computerId,
        profile: "roster",
        archivedAt: null,
        computerSwitching: false,
        computer: {
          scope: "dedicated",
          state: "running",
          providerRef: { not: null },
          maintenanceId: null,
        },
      },
      thread: {
        ...owner,
        groupId: null,
        externalConversationId: null,
        activeBranchId: branchId,
        checkpointGeneration,
        checkpointBlocked: false,
      },
    },
    select: { id: true, createdAt: true, trigger: true, clientNonce: true, botId: true },
  });
  if (!current) return;

  const latest = await tx.message.findFirst({
    where: { threadId, branchId, role: "user" },
    orderBy: { seq: "desc" },
    select: {
      id: true,
      authorUserId: true,
      replyToMessageId: true,
      createdAt: true,
      blocks: true,
      clientNonce: true,
    },
  });
  if (
    latest?.id !== sourceMessageId ||
    latest.authorUserId !== userId ||
    (!action.cardAnchorDigest && latest.replyToMessageId)
  )
    return;
  const read = readMessageBlocks(latest);
  if (!read.intact || !read.blocks.length) return;
  if (!action.cardAnchorDigest && !read.blocks.every((block) => block.kind === "text")) return;
  const text = action.cardAnchorDigest
    ? teamDigest(read.blocks)
    : read.blocks.map((block) => (block.kind === "text" ? block.text : "")).join("\n");
  if (!text.trim() || text.length > ROSTER_OWNER_REQUEST_MAX) return;

  const review = await tx.agentWorkbenchRecord.findFirst({
    where: {
      ...owner,
      kind: "policy_owner_review",
      id: reviewId,
      digest: reviewDigest,
      status: "approved",
    },
    select: {
      id: true,
      digest: true,
      runId: true,
      status: true,
      spaceId: true,
      botId: true,
      userId: true,
    },
  });
  if (!review) return;
  if (cardRequestId) {
    const card = timedRosterRequestFor(current);
    const approvedScope = await reviewScope(tx, review, computerId);
    if (
      !isOwnedTimedRosterRun(current) ||
      card?.requestId !== cardRequestId ||
      card.id !== reviewId ||
      card.digest !== reviewDigest ||
      card.minutes * 60 !== seconds ||
      card.anchorDigest !== action.cardAnchorDigest ||
      (action.cardAnchorDigest
        ? text !== action.cardAnchorDigest
        : latest.clientNonce !== `roster-run:${cardRequestId}`) ||
      !approvedScope ||
      teamDigest(approvedScope.scope) !== teamDigest(scope) ||
      !(await eligibleManager(tx, scope)) ||
      !(await latestApproval(tx, scope, reviewId, reviewDigest))
    )
      return;
    return text;
  }
  const grant = await readRosterRerunDelegation(tx, scope, review);
  if (
    !grant ||
    grant.version !== grantVersion ||
    grant.caseMonth !== action.caseMonth ||
    grant.consentAt > latest.createdAt ||
    grant.consentAt > current.createdAt ||
    seconds > grant.maximumSeconds ||
    (action.durationSource === "agent_choice" && seconds > grant.preferredSeconds) ||
    (action.durationSource === "manager_default" && seconds !== grant.preferredSeconds)
  )
    return;
  if (!(await rosterAutoReviewAllowed(tx, scope))) return;
  return text;
}

async function competingWork(tx: Prisma.TransactionClient, { scope, runId }: Admission) {
  const { threadId, botId } = scope;
  if (
    await tx.run.findFirst({
      where: { threadId, botId, id: { not: runId }, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true },
    })
  )
    return true;
  if (
    await tx.routine.findFirst({
      where: {
        threadId,
        botId,
        active: true,
        jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" },
      },
      select: { id: true },
    })
  )
    return true;
  // The legacy chat shortcut may already have delegated the same turn to shell.
  return !!(await tx.agentWorkbenchRecord.findFirst({
    where: {
      spaceId: scope.spaceId,
      userId: scope.userId,
      botId,
      kind: "roster_run_claim",
      runId,
      status: "reserved",
    },
    select: { id: true },
  }));
}

export type RosterRerunLauncher = {
  /** Fresh read-only verification of the reviewed snapshot and of the absence of owned work. */
  attest(request: BoundLaunch): Promise<boolean>;
  /** Qualified launcher must check the frozen snapshot, ownership, job directory and limit at start. */
  start(request: BoundLaunch): Promise<Receipt>;
  /** Registers the fixed completion watch idempotently for this exact observed job. */
  registerWatch?(request: BoundLaunch, receipt: Receipt): Promise<string>;
};
type RosterReviewer = {
  redactUserTask(text: string): string;
  judge(request: AutoReviewRequest, proposalDigest: string): Promise<AutoReviewResult>;
};

function ownedOutput(id: string) {
  return `rost-reviewed-jobs/${id}`;
}

export function ownedRosterOutputId(out: string | undefined) {
  return hex.safeParse(/^rost-reviewed-jobs\/([^/]+)$/u.exec(out ?? "")?.[1]).data;
}

export async function isOwnedRosterJobOutput(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  scope: { spaceId: string; botId: string },
  out: string | null | undefined,
) {
  const id = ownedRosterOutputId(out ?? undefined);
  return id
    ? Boolean(
        await db.agentWorkbenchRecord.findFirst({
          where: { id, kind: rosterLaunchKind, spaceId: scope.spaceId, botId: scope.botId },
          select: { id: true },
        }),
      )
    : false;
}

/** Get the admitted review, not a workspace path or snapshot proposed by the model. */
export async function readNativeRosterRequest(
  db: PrismaClient,
  request: BoundLaunch | LaunchIntent,
  phase: "attest" | "start" | "observe" | "observe_terminal",
) {
  const { id, scope } = request;
  const owner = { spaceId: scope.spaceId, userId: scope.userId, botId: scope.botId };
  return db.$transaction(async (tx) => {
    await lockThread(tx, scope);
    const row = await tx.agentWorkbenchRecord.findFirst({
      where: { id, ...owner, kind: rosterLaunchKind },
      select: { digest: true, status: true, payload: true },
    });
    const saved = row && recoverIntent(row, id);
    const intent = launchIntentSchema
      .strip()
      .safeParse({ ...request, threadId: scope.threadId }).data;
    if (!row || !saved || !intent || teamDigest(intent) !== teamDigest(saved.intent)) return;
    if (phase === "observe" || phase === "observe_terminal") {
      if (
        !saved.reviewPass ||
        ![
          "dispatching",
          "outcome_unknown",
          "running",
          "watch_unconfirmed",
          "watching",
          "terminal",
          "validating",
        ].includes(row.status)
      )
        return;
      const current = await tx.thread.findFirst({
        where: {
          ...owner,
          id: scope.threadId,
          groupId: null,
          externalConversationId: null,
          activeBranchId: scope.branchId,
          checkpointGeneration: scope.checkpointGeneration,
          checkpointBlocked: false,
          bot: {
            computerId: scope.computerId,
            archivedAt: null,
            profile: "roster",
            computer: { scope: "dedicated", state: "running", providerRef: { not: null } },
          },
        },
        select: { id: true },
      });
      if (!current) return;
      if (phase === "observe_terminal") {
        if (!saved.receipt || !["terminal", "validating"].includes(row.status)) return;
        return true;
      }
    } else {
      if (
        row.status !== (phase === "attest" ? "reserved" : "dispatching") ||
        (phase === "start" && !saved.reviewPass)
      )
        return;
      const admission =
        "workerId" in request && "leaseFence" in request
          ? { ...intent, workerId: request.workerId, leaseFence: request.leaseFence }
          : undefined;
      if (
        !admission ||
        admission.workerId !== saved.lease.workerId ||
        admission.leaseFence !== saved.lease.leaseFence
      )
        return;
      const text = await currentSourceText(tx, admission);
      if (
        !text ||
        teamDigest(text) !== saved.sourceTextDigest ||
        (await competingWork(tx, admission))
      )
        return;
    }
    const rowReview = await tx.agentWorkbenchRecord.findFirst({
      where: {
        ...owner,
        id: intent.reviewId,
        digest: intent.reviewDigest,
        kind: "policy_owner_review",
        status: "approved",
      },
      select: { payload: true, expiresAt: true },
    });
    const review = z
      .object({
        review: z.looseObject({
          computerId: z.string(),
          kind: z.string().optional(),
          snapshot: z.object({ candidate: z.unknown() }).passthrough(),
        }),
        receipt: z.object({ decision: z.literal("approve") }),
      })
      .safeParse(rowReview?.payload).data?.review;
    if (
      !review ||
      !rowReview ||
      review.computerId !== scope.computerId ||
      review.kind === "relaxation" ||
      (rowReview.expiresAt && rowReview.expiresAt <= new Date()) ||
      teamDigest(review) !== intent.reviewDigest
    )
      return;
    if (
      (phase === "attest" || phase === "start") &&
      (await ruleTasksBlockRun(
        tx,
        scope,
        intent.caseMonth,
        intent.reviewId,
        review.snapshot.candidate,
      ))
    )
      return;
    return review.snapshot.candidate;
  });
}

function recoverIntent(row: { payload: unknown; digest: string }, id: string) {
  const value = launchRecordSchema.safeParse(row.payload).data;
  if (!value) return;
  const {
    receipt,
    lease,
    sourceTextDigest,
    reviewPass,
    watchId,
    completion,
    drafts,
    deliveryResume,
    deliveryRetirement,
    ...intent
  } = value;
  if (
    intent.id !== id ||
    !hasOneAuthority(intent) ||
    intent.out !== ownedOutput(id) ||
    intent.threadId !== intent.scope.threadId ||
    teamDigest({ ...intent, lease, sourceTextDigest }) !== row.digest ||
    (reviewPass &&
      (reviewPass.digest !== row.digest ||
        (reviewPass.schema === cardApprovalVersion) !== Boolean(intent.cardRequestId))) ||
    (receipt && !receiptMatches(receipt, intent)) ||
    (deliveryResume &&
      (!watchId ||
        completion?.wakeReason !== "completion" ||
        completion.outcome !== "candidate_needs_validation" ||
        completion.runId === deliveryResume.runId ||
        drafts?.some((draft) => draft.solutionSha256 !== deliveryResume.solutionSha256))) ||
    (drafts &&
      (!completion ||
        completion.wakeReason !== "completion" ||
        new Set(drafts.map((draft) => draft.kind)).size !== drafts.length ||
        drafts.some(
          (draft) =>
            !intent.outputs.includes(draft.kind) ||
            draft.solutionSha256 !== drafts[0]?.solutionSha256,
        )))
  )
    return;
  return {
    intent,
    lease,
    sourceTextDigest,
    reviewPass,
    receipt,
    watchId,
    completion,
    drafts,
    deliveryResume,
    deliveryRetirement,
    value,
  };
}

async function activeRosterWatch(
  db: Pick<PrismaClient, "routine">,
  saved: NonNullable<ReturnType<typeof recoverIntent>>,
) {
  if (!saved.watchId || !saved.receipt) return;
  const { spaceId, userId, botId, threadId, computerId, checkpointGeneration } = saved.intent.scope;
  const routine = await db.routine.findFirst({
    where: {
      id: saved.watchId,
      spaceId,
      userId,
      botId,
      threadId,
      checkpointGeneration,
      active: true,
      nextRunAt: { not: null },
    },
    select: { jobWatch: true },
  });
  const watch = routine && progressWatchSchema.safeParse(routine.jobWatch).data;
  if (
    watch?.ownedLaunchId === saved.intent.id &&
    watch.binding === saved.receipt.binding &&
    watch.out === saved.intent.out &&
    watch.computerId === computerId &&
    watch.checkpointGeneration === checkpointGeneration
  )
    return watch;
}

/** Only the receipt for this review on the current branch can update its card. */
export async function rosterCardProgress(
  db: PrismaClient,
  scope: Admission["scope"],
  reviewDigest: string,
) {
  const { spaceId, botId, userId, threadId, checkpointGeneration } = scope;
  const row = await db.agentWorkbenchRecord.findFirst({
    where: {
      spaceId,
      botId,
      userId,
      kind: rosterLaunchKind,
      AND: [
        { payload: { path: ["threadId"], equals: threadId } },
        { payload: { path: ["scope", "checkpointGeneration"], equals: checkpointGeneration } },
        { payload: { path: ["reviewDigest"], equals: reviewDigest } },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, digest: true, status: true, payload: true, runId: true },
  });
  if (!row) return;
  const saved = recoverIntent(row, row.id);
  if (
    !saved ||
    teamDigest(saved.intent.scope) !== teamDigest(scope) ||
    saved.intent.reviewDigest !== reviewDigest ||
    saved.intent.runId !== row.runId
  )
    return;
  if (row.status === "delivered" && saved.drafts?.length === saved.intent.outputs.length)
    return "delivered";
  if (row.status === "no_candidate")
    return saved.completion?.outcome === "proven_infeasible" ? "infeasible" : "stopped";
  if (row.status === "terminal" || row.status === "validating") {
    if (saved.completion?.outcome !== "candidate_needs_validation") return "attention";
    const delivery = await db.run.findFirst({
      where: {
        id: saved.deliveryResume?.runId ?? saved.completion.runId,
        spaceId,
        botId,
        userId,
        threadId,
        checkpointGeneration,
        branchId: scope.branchId,
        trigger: "routine",
        routineId: saved.watchId,
      },
      select: { status: true },
    });
    return delivery && ["queued", "leased", "running"].includes(delivery.status)
      ? "checking"
      : "attention";
  }
  if (row.status === "watching")
    return (await activeRosterWatch(db, saved)) ? "monitoring" : "attention";
  if (row.status === "reserved" || row.status === "dispatching") return "starting";
  if (row.status === "delivery_retired") return;
  return "attention";
}

/** Read only the chat owner's recorded lifecycle state; active records are not live solver proof. */
export async function readOwnedRosterProgress(
  db: PrismaClient,
  run: Run,
  lease: RunLease,
  computerId: string,
  options: { caseMonth?: string; competingOnly?: boolean } = {},
) {
  if (
    run.trigger !== "user" ||
    !run.sourceMessageId ||
    run.routineId ||
    run.retryOfRunId ||
    run.delegatedFromRunId
  )
    return;
  const { spaceId, userId, botId, threadId, branchId, checkpointGeneration } = run;
  const scope = { spaceId, userId, botId, threadId, branchId, checkpointGeneration, computerId };
  return db.$transaction(async (tx) => {
    await lockThread(tx, scope);
    if (!(await currentOwnedRosterScope(tx, scope))) return;
    if (
      !(await tx.run.findFirst({
        where: {
          spaceId,
          userId,
          botId,
          threadId,
          branchId,
          checkpointGeneration,
          id: run.id,
          trigger: "user",
          sourceMessageId: run.sourceMessageId,
          status: "running",
          externalMessage: null,
          delegatedFromRunId: null,
          retryOfRunId: null,
          routineId: null,
          sourceMessage: { authorUserId: userId, externalTranscriptFor: null },
          leaseOwner: lease.owner,
          leaseFence: lease.fence,
          leaseExpiresAt: { gt: new Date() },
        },
        select: { id: true },
      }))
    )
      return;

    const owner = { spaceId, userId, botId, kind: rosterLaunchKind };
    const select = { id: true, status: true, digest: true, payload: true } as const;
    const thread = { payload: { path: ["threadId"], equals: threadId } };
    const pending = await tx.agentWorkbenchRecord.findMany({
      where: { ...owner, ...thread, status: { in: [...rosterLaunchHoldingStates] } },
      select,
      take: 2,
    });
    if (pending.length > 1) return { phase: "ownership_needs_check" } as const;
    if (options.competingOnly && pending.length === 0) return;
    const row =
      pending[0] ??
      (await tx.agentWorkbenchRecord.findFirst({
        where: {
          ...owner,
          status: { in: ["failed", "no_candidate", "delivered", "delivery_retired"] },
          AND: [
            thread,
            { payload: { path: ["scope", "checkpointGeneration"], equals: checkpointGeneration } },
            ...(options.caseMonth
              ? [{ payload: { path: ["caseMonth"], equals: options.caseMonth } }]
              : []),
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select,
      }));
    if (!row) return { phase: "none_recorded" } as const;
    const saved = recoverIntent(row, row.id);
    if (!saved || teamDigest(saved.intent.scope) !== teamDigest(scope))
      return { phase: "ownership_needs_check" } as const;
    if (options.competingOnly && saved.intent.sourceMessageId === run.sourceMessageId) return;
    if (options.caseMonth && options.caseMonth !== saved.intent.caseMonth)
      return { phase: "another_case_pending" } as const;
    const month = { caseMonth: saved.intent.caseMonth };
    switch (row.status) {
      case "reserved":
        return { ...month, phase: "preparing" } as const;
      case "running":
      case "watching":
      case "watch_unconfirmed": {
        if (!saved.receipt) return { ...month, phase: "ownership_needs_check" } as const;
        const watched = await activeRosterWatch(tx, saved);
        return {
          ...month,
          phase: "solve_recorded",
          completionWatch: !!watched,
          ...(watched?.lastCheckedAt ? { lastCheckedAt: watched.lastCheckedAt } : {}),
        } as const;
      }
      case "terminal":
      case "validating": {
        if (saved.completion?.outcome !== "candidate_needs_validation" || !saved.watchId)
          return { ...month, phase: "ownership_needs_check" } as const;
        const delivery = await tx.run.findFirst({
          where: {
            id: saved.deliveryResume?.runId ?? saved.completion.runId,
            spaceId,
            userId,
            botId,
            threadId,
            branchId,
            checkpointGeneration,
            trigger: "routine",
            routineId: saved.watchId,
          },
          select: { status: true },
        });
        return {
          ...month,
          phase: "drafts_pending",
          deliveryState:
            delivery?.status === "queued" || delivery?.status === "leased"
              ? "queued"
              : delivery?.status === "running"
                ? "working"
                : "held",
          deliveredCount: saved.drafts?.length ?? 0,
          requestedCount: saved.intent.outputs.length,
        } as const;
      }
      case "delivered":
        return {
          ...month,
          phase:
            saved.drafts?.length === saved.intent.outputs.length
              ? "verified_drafts_delivered"
              : "ownership_needs_check",
        } as const;
      case "delivery_retired":
        return {
          ...month,
          phase: "draft_delivery_retired",
          deliveredCount: saved.drafts?.length ?? 0,
          requestedCount: saved.intent.outputs.length,
        } as const;
      case "no_candidate":
        return {
          ...month,
          phase:
            saved.completion?.outcome === "proven_infeasible"
              ? "proven_infeasible"
              : "stopped_without_candidate",
        } as const;
      case "failed":
        return { ...month, phase: "technical_failure" } as const;
      default:
        return { ...month, phase: "ownership_needs_check" } as const;
    }
  });
}

/** Match the durable wake, including failures and stops with no candidate. */
export async function ownedRosterCandidateWake(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  run: Pick<
    Run,
    | "id"
    | "trigger"
    | "routineId"
    | "spaceId"
    | "userId"
    | "botId"
    | "threadId"
    | "branchId"
    | "checkpointGeneration"
  >,
) {
  if (run.trigger !== "routine" || !run.routineId) return;
  const row = await db.agentWorkbenchRecord.findFirst({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      kind: rosterLaunchKind,
      status: {
        in: [
          "terminal",
          "validating",
          "delivered",
          "no_candidate",
          "failed",
          "watch_unconfirmed",
          "delivery_retired",
        ],
      },
      payload: { path: ["completion", "runId"], equals: run.id },
    },
    select: { id: true, payload: true, digest: true },
  });
  const saved = row && recoverIntent(row, row.id);
  if (!row || !saved || saved.watchId !== run.routineId || saved.completion?.runId !== run.id)
    return;
  const scope = saved.intent.scope;
  if (
    scope.threadId !== run.threadId ||
    scope.branchId !== run.branchId ||
    scope.checkpointGeneration !== run.checkpointGeneration ||
    scope.spaceId !== run.spaceId ||
    scope.userId !== run.userId ||
    scope.botId !== run.botId
  )
    return;
  return { id: row.id, scope, completion: saved.completion };
}

export async function recordRosterDeliveryResume(
  tx: Prisma.TransactionClient,
  claim: NonNullable<Awaited<ReturnType<typeof readOwnedRosterWatch>>>,
  input: NonNullable<z.infer<typeof launchRecordSchema>["deliveryResume"]>,
) {
  const { saved, compare } = claim;
  if (
    !["terminal", "validating"].includes(compare.status) ||
    saved.completion?.wakeReason !== "completion" ||
    saved.completion.outcome !== "candidate_needs_validation" ||
    (saved.deliveryResume && saved.deliveryResume.solutionSha256 !== input.solutionSha256) ||
    saved.drafts?.some((draft) => draft.solutionSha256 !== input.solutionSha256)
  )
    throw new Error("The saved candidate is not available for delivery.");
  const payload = {
    ...saved.value,
    deliveryResume: launchRecordSchema.shape.deliveryResume.parse(input),
  };
  if (!recoverIntent({ digest: compare.digest, payload }, compare.id))
    throw new Error("Invalid roster delivery binding.");
  const updated = await tx.agentWorkbenchRecord.updateMany({ where: compare, data: { payload } });
  if (updated.count !== 1) throw new Error("The roster delivery changed concurrently.");
}

type RecoveryRow = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  status: string;
  digest: string;
  payload: unknown;
};

export function pendingRosterWatch(row: RecoveryRow) {
  const status = z.enum(rosterWatchRecoveryStates).safeParse(row.status).data;
  const saved = status && recoverIntent(row, row.id);
  if (!status || !saved || saved.watchId || saved.completion) return;
  const { spaceId, userId, botId } = saved.intent.scope;
  if (row.spaceId !== spaceId || row.userId !== userId || row.botId !== botId) return;
  return { intent: saved.intent, receipt: saved.receipt, status };
}

export async function currentOwnedRosterScope(
  tx: Prisma.TransactionClient,
  scope: Admission["scope"],
) {
  if (!(await eligibleManager(tx, scope))) return false;
  return Boolean(
    await tx.thread.findFirst({
      where: {
        id: scope.threadId,
        spaceId: scope.spaceId,
        userId: scope.userId,
        botId: scope.botId,
        groupId: null,
        externalConversationId: null,
        checkpointBlocked: false,
        activeBranchId: scope.branchId,
        checkpointGeneration: scope.checkpointGeneration,
        bot: {
          profile: "roster",
          computerId: scope.computerId,
          archivedAt: null,
          computer: { scope: "dedicated", state: "running", providerRef: { not: null } },
        },
      },
      select: { id: true },
    }),
  );
}

export async function readOwnedRosterWatch(
  tx: Prisma.TransactionClient,
  scope: Omit<Admission["scope"], "computerId">,
  watch: Pick<WatchedJob, "out" | "binding" | "computerId" | "ownedLaunchId">,
  includeRetired = false,
) {
  const id = ownedRosterOutputId(watch.out);
  if (!id || watch.ownedLaunchId !== id) return;
  const where = {
    id,
    spaceId: scope.spaceId,
    userId: scope.userId,
    botId: scope.botId,
    kind: rosterLaunchKind,
  };
  const row = await tx.agentWorkbenchRecord.findFirst({
    where,
    select: { digest: true, status: true, payload: true, updatedAt: true },
  });
  const saved = row && recoverIntent(row, id);
  if (
    !row ||
    !saved?.reviewPass ||
    saved.receipt?.binding !== watch.binding ||
    (!["running", "watching", "watch_unconfirmed", "terminal", "validating", "delivered"].includes(
      row.status,
    ) &&
      !(includeRetired && row.status === "delivery_retired")) ||
    teamDigest(saved.intent.scope) !== teamDigest({ ...scope, computerId: watch.computerId })
  )
    return;
  const bot = await tx.bot.findFirst({
    where: {
      id: scope.botId,
      spaceId: scope.spaceId,
      userId: scope.userId,
      profile: "roster",
      archivedAt: null,
      computerSwitching: false,
      computerId: watch.computerId,
      computer: {
        scope: "dedicated",
        state: "running",
        providerRef: { not: null },
        maintenanceId: null,
      },
      thread: { id: scope.threadId, groupId: null, externalConversationId: null },
    },
    select: { id: true },
  });
  if (!bot || !(await eligibleManager(tx, scope))) return;
  return {
    saved,
    compare: { ...where, digest: row.digest, updatedAt: row.updatedAt, status: row.status },
  };
}

export async function recordRosterDeliveryRetirement(
  tx: Prisma.TransactionClient,
  claim: NonNullable<Awaited<ReturnType<typeof readOwnedRosterWatch>>>,
  decision: NonNullable<z.infer<typeof launchRecordSchema>["deliveryRetirement"]>,
) {
  const { compare, saved } = claim;
  if (
    !["terminal", "validating"].includes(compare.status) ||
    saved.completion?.wakeReason !== "completion" ||
    saved.completion.outcome !== "candidate_needs_validation" ||
    saved.deliveryRetirement ||
    saved.drafts?.length === saved.intent.outputs.length
  )
    return false;
  const updated = await tx.agentWorkbenchRecord.updateMany({
    where: compare,
    data: {
      status: "delivery_retired",
      payload: {
        ...saved.value,
        deliveryRetirement: launchRecordSchema.shape.deliveryRetirement.parse(decision),
      },
    },
  });
  return updated.count === 1;
}

export async function recordOwnedRosterWatch(
  tx: Prisma.TransactionClient,
  claim: NonNullable<Awaited<ReturnType<typeof readOwnedRosterWatch>>>,
  watchId: string,
  completion?: z.infer<typeof launchRecordSchema.shape.completion>,
) {
  const { saved, compare } = claim;
  if (saved.completion || (saved.watchId && saved.watchId !== watchId))
    throw new Error("The owned roster watch has already been recorded.");
  let status = compare.status === "terminal" ? "terminal" : "watching";
  if (completion?.wakeReason === "required_decision") status = "watch_unconfirmed";
  else if (completion?.wakeReason === "failure")
    status = completion.outcome === "technical_failure" ? "failed" : "terminal";
  else if (completion?.wakeReason === "completion")
    status =
      completion.outcome === "proven_infeasible" || completion.outcome === "no_candidate_unknown"
        ? "no_candidate"
        : "terminal";
  const change = await tx.agentWorkbenchRecord.updateMany({
    where: compare,
    data: { status, payload: { ...saved.value, watchId, ...(completion ? { completion } : {}) } },
  });
  if (change.count !== 1) throw new Error("The owned roster watch changed concurrently.");
}

export async function recordDeliveredRosterDraft(
  tx: Prisma.TransactionClient,
  claim: NonNullable<Awaited<ReturnType<typeof readOwnedRosterWatch>>>,
  input: z.infer<typeof deliveredDraft>,
) {
  const draft = deliveredDraft.parse(input);
  const { saved, compare } = claim;
  const drafts = [...(saved.drafts ?? []), draft];
  if (
    saved.completion?.wakeReason !== "completion" ||
    !["terminal", "validating"].includes(compare.status) ||
    !saved.intent.outputs.includes(draft.kind) ||
    (saved.deliveryResume && saved.deliveryResume.solutionSha256 !== draft.solutionSha256) ||
    saved.drafts?.some(
      (other) =>
        other.kind === draft.kind ||
        other.sha256 === draft.sha256 ||
        other.solutionSha256 !== draft.solutionSha256,
    )
  )
    throw new Error("The draft does not match the pending roster delivery.");
  const change = await tx.agentWorkbenchRecord.updateMany({
    where: compare,
    data: {
      status: drafts.length === saved.intent.outputs.length ? "delivered" : "validating",
      payload: { ...saved.value, drafts },
    },
  });
  if (change.count !== 1) throw new Error("The roster delivery changed concurrently.");
}

function receiptMatches(receipt: Receipt, request: LaunchIntent) {
  return (
    receipt.out === request.out &&
    receipt.reviewDigest === request.reviewDigest &&
    receipt.reservedSeconds === request.seconds
  );
}

/**
 * Host-only path. It obtains an independent pass on the frozen proposal. Nothing here
 * is a tool or HTTP endpoint. Do not inject a live launcher until qualified.
 */
export async function launchReviewedRerun(
  db: PrismaClient,
  reviewed: Admission,
  launcher: RosterRerunLauncher,
  reviewer?: RosterReviewer,
): Promise<Result> {
  const action = admission.parse(reviewed);
  if (!hasOneAuthority(action) || (!action.cardRequestId && !reviewer))
    return { status: "not_current" };
  if (action.seconds < MIN_OWNED_ROSTER_SECONDS)
    return { status: "below_minimum", minimumSeconds: MIN_OWNED_ROSTER_SECONDS };
  action.outputs.sort();
  const { scope, runId, sourceMessageId } = action;
  const owner = { userId: scope.userId, spaceId: scope.spaceId, botId: scope.botId };
  const id = teamDigest({
    kind: rosterLaunchKind,
    ...owner,
    threadId: scope.threadId,
    sourceMessageId,
    ...(action.cardAnchorDigest ? { cardRequestId: action.cardRequestId } : {}),
  });
  const out = ownedOutput(id);
  const bound = { ...action, id, out };
  // Retried invocations may get a new lease, but may not get a second dispatch.
  const { workerId, leaseFence, ...fields } = bound;
  const intent = { ...fields, threadId: scope.threadId };
  const reservation = await db.$transaction(async (tx) => {
    await lockThread(tx, scope);
    const existing = await tx.agentWorkbenchRecord.findFirst({
      where: { id, ...owner, kind: rosterLaunchKind },
      select: { digest: true, status: true, payload: true },
    });
    if (existing) {
      const status = statusSchema.safeParse(existing.status).data;
      const saved = recoverIntent(existing, id);
      if (!status || !saved || teamDigest(saved.intent) !== teamDigest(intent))
        return { status: "request_already_used" } as const;
      if (
        saved.receipt &&
        !saved.completion &&
        (status === "running" || status === "watch_unconfirmed")
      )
        return { status, out, resume: saved.receipt } as const;
      return { status, out } as const;
    }
    const text = await currentSourceText(tx, action);
    if (!text) return { status: "not_current" } as const;
    if ((await rosterLaunchSlotOccupied(tx, scope)) || (await competingWork(tx, action)))
      return { status: "occupied" } as const;
    const payload = {
      ...intent,
      lease: { workerId, leaseFence },
      sourceTextDigest: teamDigest(text),
    };
    const digest = teamDigest(payload);
    await tx.agentWorkbenchRecord.create({
      data: { id, ...owner, kind: rosterLaunchKind, digest, runId, payload, status: "reserved" },
    });
    return { text, digest, payload };
  });
  async function register(receipt: Receipt, status: "running" | "watch_unconfirmed") {
    if (!launcher.registerWatch) return { status, out } as const;
    const watchId = launchRecordSchema.shape.watchId.safeParse(
      await launcher
        .registerWatch(structuredClone(bound), structuredClone(receipt))
        .catch(() => undefined),
    ).data;
    return db.$transaction(async (tx): Promise<Result> => {
      await lockThread(tx, scope);
      const row = await tx.agentWorkbenchRecord.findFirst({
        where: { id, ...owner, kind: rosterLaunchKind },
        select: { digest: true, status: true, payload: true, updatedAt: true },
      });
      const saved = row && recoverIntent(row, id);
      if (!row || !saved || saved.receipt?.binding !== receipt.binding)
        return { status: "watch_unconfirmed", out };
      const recorded = statusSchema.safeParse(row.status).data;
      if (!recorded) return { status: "watch_unconfirmed", out };
      // The watcher can consume its wake while acknowledgement of registration is still in
      // flight. Report the persisted outcome instead of making a terminal run look unmonitored.
      if (recorded !== "running" && recorded !== "watch_unconfirmed")
        return { status: recorded, out };
      if (saved.completion || saved.watchId) return { status: recorded, out };
      const watched = watchId ? "watching" : "watch_unconfirmed";
      const monitored = await tx.agentWorkbenchRecord.updateMany({
        where: { id, digest: row.digest, status: row.status, updatedAt: row.updatedAt },
        data: { status: watched, payload: { ...saved.value, ...(watchId ? { watchId } : {}) } },
      });
      return { status: monitored.count === 1 ? watched : "watch_unconfirmed", out };
    });
  }
  if (reservation.status !== undefined)
    return reservation.resume ? register(reservation.resume, reservation.status) : reservation;
  const { text, digest, payload } = reservation;
  const where = { id, ...owner, kind: rosterLaunchKind, digest };

  const attested = await launcher.attest(structuredClone(bound)).catch(() => false);
  const reviewable =
    attested &&
    (await db.$transaction(async (tx) => {
      await lockThread(tx, scope);
      return (
        text === (await currentSourceText(tx, action)) &&
        !(await competingWork(tx, action)) &&
        Boolean(
          await tx.agentWorkbenchRecord.findFirst({
            where: { ...where, status: "reserved" },
            select: { id: true },
          }),
        )
      );
    }));
  const request: AutoReviewRequest = {
    toolName: rosterActionToolName,
    connectorKind: "builtin",
    args: {},
    userTask: reviewable && reviewer ? reviewer.redactUserTask(text) : "",
    botDescription: "",
    matchingRules: [],
    rosterRerun: {
      schema: rosterRerunReviewVersion,
      caseMonth: action.caseMonth,
      action: "rerun",
      policy: "approved_current",
      inputs: "unchanged",
      requestedSeconds: action.seconds,
      withinDelegation: true,
      durationSource: action.durationSource,
      otherJob: "none",
      destination: "same_private_chat",
      outputKinds: [...action.outputs],
    },
  };
  // Do not approve a partial request if redaction removed evidence such as a limit or condition.
  const judged =
    !action.cardRequestId &&
    reviewer &&
    reviewable &&
    request.userTask === text &&
    !invalidRosterAutoReview(request)
      ? await reviewer.judge(request, digest).catch(() => undefined)
      : undefined;
  const reviewPass =
    reviewable && action.cardRequestId
      ? ({ schema: cardApprovalVersion, digest } as const)
      : judged?.decision === "pass"
        ? launchRecordSchema.shape.reviewPass.safeParse({
            schema: rosterRerunReviewVersion,
            digest,
            model: judged.model,
          }).data
        : undefined;
  const dispatch = await db.$transaction(async (tx) => {
    await lockThread(tx, scope);
    const current =
      text === (await currentSourceText(tx, action)) && !(await competingWork(tx, action));
    const status = !current
      ? "superseded"
      : !attested
        ? "runtime_unavailable"
        : !reviewPass
          ? "needs_decision"
          : "dispatching";
    const change = await tx.agentWorkbenchRecord.updateMany({
      where: { ...where, status: "reserved" },
      data:
        status === "dispatching" && reviewPass
          ? { status, payload: { ...payload, reviewPass } }
          : { status },
    });
    return change.count === 1 ? status : "outcome_unknown";
  });
  if (dispatch !== "dispatching" || !reviewPass)
    return { status: dispatch === "dispatching" ? "outcome_unknown" : dispatch, out };

  let receipt: Receipt | undefined;
  try {
    const observed = receiptSchema.parse(await launcher.start(structuredClone(bound)));
    if (receiptMatches(observed, payload)) receipt = observed;
  } catch {
    // A transport error after dispatch is not evidence of an unstarted job.
  }
  const status = receipt ? "running" : "outcome_unknown";
  const saved = await db.agentWorkbenchRecord.updateMany({
    where: { ...where, status: "dispatching" },
    data: receipt ? { status, payload: { ...payload, reviewPass, receipt } } : { status },
  });
  if (saved.count !== 1) return { status: "outcome_unknown", out };
  return receipt ? register(receipt, "running") : { status, out };
}

/** Reconcile only a saved owned attempt. A missing job or failed probe cannot clear uncertainty. */
export async function reconcileRosterLaunch(
  db: PrismaClient,
  scope: Admission["scope"],
  id: string,
  observe: RosterLaunchObserver,
): Promise<Result> {
  hex.parse(id);
  const where = {
    id,
    spaceId: scope.spaceId,
    userId: scope.userId,
    botId: scope.botId,
    kind: rosterLaunchKind,
  };
  const row = await db.agentWorkbenchRecord.findFirst({
    where,
    select: { digest: true, status: true, payload: true, updatedAt: true },
  });
  const saved = row && recoverIntent(row, id);
  const state = statusSchema.safeParse(row?.status).data;
  if (!row || !saved || !state || teamDigest(saved.intent.scope) !== teamDigest(scope))
    return { status: "not_current" };
  const { intent, lease, reviewPass, receipt } = saved;
  if (
    [
      "superseded",
      "terminal",
      "failed",
      "no_candidate",
      "needs_decision",
      "runtime_unavailable",
      "validating",
      "delivered",
    ].includes(state)
  )
    return { status: state, out: intent.out };
  const compare = { ...where, digest: row.digest, updatedAt: row.updatedAt, status: row.status };
  if (state === "reserved") {
    return db.$transaction(async (tx) => {
      await lockThread(tx, scope);
      // Only a reservation can be retired without job evidence. The old worker
      // must commit dispatching before invoking the launcher, under the same lock.
      const original = await tx.run.findFirst({
        where: {
          id: intent.runId,
          spaceId: scope.spaceId,
          botId: scope.botId,
          userId: scope.userId,
          threadId: scope.threadId,
          leaseOwner: lease.workerId,
          leaseFence: lease.leaseFence,
          leaseExpiresAt: { gt: new Date() },
          status: "running",
        },
        select: { id: true },
      });
      if (original) return { status: "reserved", out: intent.out };
      const retired = await tx.agentWorkbenchRecord.updateMany({
        where: compare,
        data: { status: "superseded" },
      });
      return { status: retired.count === 1 ? "superseded" : "outcome_unknown", out: intent.out };
    });
  }
  if (!reviewPass) return { status: "outcome_unknown", out: intent.out };
  const observed = observationSchema.safeParse(
    await observe(structuredClone(intent)).catch(() => undefined),
  ).data;
  if (
    !observed ||
    !receiptMatches(observed, intent) ||
    (receipt && receipt.binding !== observed.binding)
  )
    return { status: "outcome_unknown", out: intent.out };

  const { status: observedStatus, ...proof } = observed;
  const status =
    observedStatus === "running" && (state === "watching" || state === "watch_unconfirmed")
      ? state
      : observedStatus;
  return db.$transaction(async (tx): Promise<Result> => {
    await lockThread(tx, scope);
    if (!(await currentOwnedRosterScope(tx, scope))) return { status: "not_current" };
    const savedProof = await tx.agentWorkbenchRecord.updateMany({
      where: compare,
      data: {
        status,
        payload: { ...saved.value, receipt: proof },
      },
    });
    return { status: savedProof.count === 1 ? status : "outcome_unknown", out: intent.out };
  });
}
