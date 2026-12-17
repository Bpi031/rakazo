import type { JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, Run } from "@rakazo/db";
import { checkpointThreadLock, Prisma as DbPrisma, spaceTakesWork } from "@rakazo/db";
import { z } from "zod";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { teamDigest } from "../teams/team-policy.js";
import { hex } from "./policy-workflow-input.js";
import {
  latestApprovedRosterReview,
  latestRosterDeliveryMessage,
  ROSTER_DELIVERY_RESUME_PREFIX,
  readRosterDeliveryClaim,
  readRosterDeliveryTarget,
} from "./roster-delivery.js";
import type { RosterLaunchObserver } from "./roster-launch.js";
import {
  currentOwnedRosterScope,
  recordRosterDeliveryResume,
  recordRosterDeliveryRetirement,
} from "./roster-launch.js";
import { rosterLaunchKind } from "./roster-launch-slot.js";
import { checkedJobEvidence } from "./verified-job.js";

type ActorScope = { spaceId: string; userId: string };
const reviewKey = z.strictObject({ botId: z.string().min(1).max(200), reviewId: hex, digest: hex });
export const deliveryResumeInput = reviewKey.extend({
  offer: hex,
  requestId: z.uuid(),
  confirmed: z.literal(true),
});
type ReviewKey = z.infer<typeof reviewKey>;
type Confirmed = z.infer<typeof deliveryResumeInput>;
export type RosterDeliveryResumeDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  sandbox: Pick<SandboxProvider, "execute">;
  // The exact review needs a qualified, model-free worker profile, agreed across deployed workers.
  supportsDelivery: (
    scope: ActorScope & { botId: string; computerId: string; reviewDigest: string },
  ) => boolean;
};
export type RosterDeliveryRetirementDeps = {
  prisma: PrismaClient;
  observeTerminalFor: (
    scope: ActorScope & { botId: string; computerId: string },
  ) => RosterLaunchObserver | undefined;
};

function terminal(run: Run) {
  return ["completed", "failed", "cancelled"].includes(run.status);
}

async function target(
  tx: Prisma.TransactionClient,
  actor: ActorScope,
  key: ReviewKey,
  locked: boolean,
  request?: Confirmed,
) {
  const owner = { ...actor, botId: key.botId };
  if (!(await spaceTakesWork(tx, actor.spaceId))) return;
  const thread = await tx.thread.findFirst({
    where: { ...owner, groupId: null, externalConversationId: null, checkpointBlocked: false },
    select: { id: true, activeBranchId: true, checkpointGeneration: true },
  });
  if (!thread) return;
  if (locked) {
    await checkpointThreadLock(tx, thread.id);
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
    // Use the branch read under the lock; a restore cannot carry an offer to another branch.
  }
  return findTarget(tx, owner, key, thread.id, request);
}

async function findTarget(
  tx: Prisma.TransactionClient,
  owner: ActorScope & { botId: string },
  key: ReviewKey,
  threadId: string,
  request?: Confirmed,
) {
  const thread = await tx.thread.findFirst({
    where: {
      ...owner,
      id: threadId,
      groupId: null,
      externalConversationId: null,
      checkpointBlocked: false,
    },
    select: { activeBranchId: true, checkpointGeneration: true },
  });
  if (!thread) return;
  const scope = {
    ...owner,
    threadId,
    branchId: thread.activeBranchId,
    checkpointGeneration: thread.checkpointGeneration,
  };
  const rows = await tx.agentWorkbenchRecord.findMany({
    where: {
      ...owner,
      kind: rosterLaunchKind,
      status: {
        in: request ? ["terminal", "validating", "delivered"] : ["terminal", "validating"],
      },
      AND: [
        { payload: { path: ["reviewId"], equals: key.reviewId } },
        { payload: { path: ["reviewDigest"], equals: key.digest } },
        {
          payload: { path: ["scope", "checkpointGeneration"], equals: scope.checkpointGeneration },
        },
        { payload: { path: ["scope", "branchId"], equals: scope.branchId ?? DbPrisma.JsonNull } },
        ...(request
          ? [
              {
                OR: [
                  { status: { in: ["terminal", "validating"] } },
                  { payload: { path: ["deliveryResume", "requestId"], equals: request.requestId } },
                ],
              },
            ]
          : []),
      ],
    },
    select: { id: true, payload: true },
    take: 2,
  });
  if (rows.length !== 1) return;
  const row = rows[0]!;
  const watchId = z.object({ watchId: z.string().min(1).max(200) }).safeParse(row.payload)
    .data?.watchId;
  if (!watchId) return;
  const delivery = await readRosterDeliveryTarget(tx, scope, watchId, row.id);
  if (!delivery) return;
  const { saved } = delivery.claim;
  if (saved.completion?.outcome !== "candidate_needs_validation") return;
  const message = await latestRosterDeliveryMessage(tx, scope);
  if (!message) return;
  const previous = await tx.run.findFirst({
    where: {
      ...scope,
      id: saved.deliveryResume?.runId ?? saved.completion.runId,
      trigger: "routine",
      routineId: watchId,
    },
  });
  if (!previous || previous.retryOfRunId || previous.delegatedFromRunId) return;
  const missing = saved.intent.outputs.filter(
    (kind) => !saved.drafts?.some((draft) => draft.kind === kind),
  );
  const resumed = saved.deliveryResume;
  if (resumed?.requestId === request?.requestId && resumed && request) {
    if (
      resumed.offer !== request.offer ||
      resumed.messageId !== message.id ||
      resumed.messageDigest !== message.digest ||
      previous.clientNonce !== `${ROSTER_DELIVERY_RESUME_PREFIX}${request.requestId}`
    )
      return;
    return { mode: "replay" as const, delivery, previous };
  }
  if (!missing.length || !terminal(previous)) return;
  if (
    await tx.run.findFirst({
      where: { threadId, botId: owner.botId, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true },
    })
  )
    return;
  const offer = teamDigest({
    schema: "rakazo/roster-delivery-offer/v1",
    scope,
    launch: row.id,
    review: key.digest,
    previous: previous.id,
    binding: delivery.watch.binding,
    message: message.id,
    messageDigest: message.digest,
    missing,
  });
  return { mode: "confirm" as const, scope, delivery, previous, message, missing, offer };
}

function supported(
  deps: RosterDeliveryResumeDeps,
  pending: NonNullable<Awaited<ReturnType<typeof target>>>,
) {
  const { scope, reviewDigest } = pending.delivery.claim.saved.intent;
  return deps.supportsDelivery({
    spaceId: scope.spaceId,
    userId: scope.userId,
    botId: scope.botId,
    computerId: scope.computerId,
    reviewDigest,
  });
}

export async function getRosterDeliveryOffer(
  deps: RosterDeliveryResumeDeps,
  actor: ActorScope,
  key: ReviewKey,
) {
  if (!reviewKey.safeParse(key).success) return;
  const pending = await target(deps.prisma, actor, key, false);
  if (pending?.mode !== "confirm" || !supported(deps, pending)) return;
  return { offer: pending.offer, missing: pending.missing };
}

/** Queues a delivery-only turn. There is no launcher, model, or runtime allowance in this service. */
export async function resumeRosterDelivery(
  deps: RosterDeliveryResumeDeps,
  actor: ActorScope,
  input: unknown,
) {
  const request = deliveryResumeInput.safeParse(input).data;
  if (!request) return { status: "unavailable" } as const;
  const key = { botId: request.botId, reviewId: request.reviewId, digest: request.digest };
  const pending = await target(deps.prisma, actor, key, false, request);
  if (!pending || !supported(deps, pending)) return { status: "unavailable" } as const;
  let solutionSha256: string | undefined;
  if (pending.mode === "confirm") {
    if (pending.offer !== request.offer) return { status: "unavailable" } as const;
    const { watch, claim, candidate } = pending.delivery;
    const live = await checkedJobEvidence(
      deps,
      pending.previous,
      watch.out,
      watch.computerId,
      candidate,
    );
    if (
      live?.revisionEvidence !== "validated" ||
      !live.solutionSha256 ||
      claim.saved.drafts?.some((draft) => draft.solutionSha256 !== live.solutionSha256) ||
      (claim.saved.deliveryResume &&
        claim.saved.deliveryResume.solutionSha256 !== live.solutionSha256)
    )
      return { status: "unavailable" } as const;
    solutionSha256 = live.solutionSha256;
  }
  const queued = await deps.prisma.$transaction(async (tx) => {
    const current = await target(tx, actor, key, true, request);
    if (!current || !supported(deps, current)) return;
    if (current.mode === "replay") return current.previous;
    if (!solutionSha256 || current.offer !== request.offer) return;
    const { scope, delivery, message } = current;
    const clientNonce = `${ROSTER_DELIVERY_RESUME_PREFIX}${request.requestId}`;
    if (
      await tx.run.findUnique({
        where: { spaceId_clientNonce: { spaceId: scope.spaceId, clientNonce } },
        select: { id: true },
      })
    )
      return;
    const { spaceId, userId, threadId, botId, branchId, checkpointGeneration } = scope;
    const owner = { spaceId, userId, threadId, botId };
    const task = await tx.task.create({
      data: { ...owner, prompt: "Resume verified draft delivery.", status: "queued" },
    });
    const run = await tx.run.create({
      data: {
        ...owner,
        branchId,
        checkpointGeneration,
        taskId: task.id,
        status: "queued",
        trigger: "routine",
        routineId: delivery.claim.saved.watchId,
        clientNonce,
      },
    });
    await recordRosterDeliveryResume(tx, delivery.claim, {
      requestId: request.requestId,
      offer: request.offer,
      runId: run.id,
      messageId: message.id,
      messageDigest: message.digest,
      solutionSha256,
    });
    return run;
  });
  if (!queued) return { status: "unavailable" } as const;
  if (queued.status === "queued") {
    // The DB record remains authoritative if the queue acknowledgement is lost.
    await wakeRun(deps.jobs, queued.id, { keepExisting: true }).catch(() => undefined);
  }
  return { status: "recorded", runId: queued.id } as const;
}

async function retirementTarget(
  tx: Prisma.TransactionClient,
  actor: ActorScope,
  key: ReviewKey,
  locked: boolean,
  confirmation?: Confirmed,
) {
  const owner = { ...actor, botId: key.botId };
  if (!(await spaceTakesWork(tx, actor.spaceId))) return;
  const where = { ...owner, groupId: null, externalConversationId: null, checkpointBlocked: false };
  const select = { id: true, activeBranchId: true, checkpointGeneration: true };
  let thread = await tx.thread.findFirst({ where, select });
  if (!thread) return;
  if (locked) {
    await checkpointThreadLock(tx, thread.id);
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
    thread = await tx.thread.findFirst({ where: { ...where, id: thread.id }, select });
    if (!thread) return;
  }
  const scope = {
    ...owner,
    threadId: thread.id,
    branchId: thread.activeBranchId,
    checkpointGeneration: thread.checkpointGeneration,
  };
  const rows = await tx.agentWorkbenchRecord.findMany({
    where: {
      ...owner,
      kind: rosterLaunchKind,
      AND: [
        { payload: { path: ["reviewId"], equals: key.reviewId } },
        { payload: { path: ["reviewDigest"], equals: key.digest } },
        { payload: { path: ["threadId"], equals: scope.threadId } },
        {
          payload: { path: ["scope", "checkpointGeneration"], equals: scope.checkpointGeneration },
        },
        { payload: { path: ["scope", "branchId"], equals: scope.branchId ?? DbPrisma.JsonNull } },
      ],
      OR: [
        { status: { in: ["terminal", "validating"] } },
        ...(confirmation
          ? [
              {
                status: "delivery_retired",
                payload: {
                  path: ["deliveryRetirement", "requestId"],
                  equals: confirmation.requestId,
                },
              },
            ]
          : []),
      ],
    },
    select: { id: true, payload: true },
    take: 2,
  });
  if (rows.length !== 1) return;
  const row = rows[0]!;
  const watchId = z.object({ watchId: z.string().min(1).max(200) }).safeParse(row.payload)
    .data?.watchId;
  const delivery = watchId && (await readRosterDeliveryClaim(tx, scope, watchId, row.id));
  if (!delivery) return;
  const { claim, watch } = delivery;
  const { saved } = claim;
  if (
    saved.completion?.outcome !== "candidate_needs_validation" ||
    !(await currentOwnedRosterScope(tx, saved.intent.scope))
  )
    return;
  if (claim.compare.status === "delivery_retired")
    return confirmation &&
      saved.deliveryRetirement?.requestId === confirmation.requestId &&
      saved.deliveryRetirement.offer === confirmation.offer
      ? { replay: true as const }
      : undefined;
  const [review, latest] = await Promise.all([
    tx.agentWorkbenchRecord.findFirst({
      where: {
        ...owner,
        id: key.reviewId,
        digest: key.digest,
        kind: "policy_owner_review",
        status: "approved",
      },
      select: { expiresAt: true },
    }),
    latestApprovedRosterReview(tx, owner),
  ]);
  if (!review || !latest) return;
  const reason =
    latest.id !== key.reviewId
      ? ("superseded" as const)
      : review.expiresAt && review.expiresAt <= new Date()
        ? ("expired" as const)
        : undefined;
  if (!reason) return;
  const previous = await tx.run.findFirst({
    where: {
      ...scope,
      id: saved.deliveryResume?.runId ?? saved.completion.runId,
      trigger: "routine",
      routineId: watchId,
    },
  });
  if (
    !previous ||
    !terminal(previous) ||
    previous.retryOfRunId ||
    previous.delegatedFromRunId ||
    (await tx.run.findFirst({
      where: { threadId: thread.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true },
    }))
  )
    return;
  const missingCount = saved.intent.outputs.length - (saved.drafts?.length ?? 0);
  if (!missingCount) return;
  const offer = teamDigest({
    schema: "rakazo/roster-delivery-retirement/v1",
    scope,
    launch: row.id,
    binding: watch.binding,
    updatedAt: claim.compare.updatedAt.toISOString(),
    reason,
    review: key.digest,
    latest: [latest.id, latest.digest],
    previous: previous.id,
    missingCount,
  });
  return { replay: false as const, reason, offer, claim, watch, missingCount };
}

export async function getRosterDeliveryRetirement(
  deps: RosterDeliveryRetirementDeps,
  actor: ActorScope,
  key: ReviewKey,
) {
  if (!reviewKey.safeParse(key).success) return;
  const current = await retirementTarget(deps.prisma, actor, key, false);
  if (!current || current.replay || !deps.observeTerminalFor(current.claim.saved.intent.scope))
    return;
  return { offer: current.offer, reason: current.reason, missingCount: current.missingCount };
}

/** Abandon only an ineligible delivery whose physical job is independently terminal. */
export async function retireRosterDelivery(
  deps: RosterDeliveryRetirementDeps,
  actor: ActorScope,
  input: unknown,
) {
  const request = deliveryResumeInput.safeParse(input).data;
  if (!request) return { status: "unavailable" } as const;
  const current = await retirementTarget(deps.prisma, actor, request, false, request);
  if (!current) return { status: "unavailable" } as const;
  if (current.replay) return { status: "recorded" } as const;
  if (current.offer !== request.offer) return { status: "unavailable" } as const;
  const { intent } = current.claim.saved;
  const observe = deps.observeTerminalFor(intent.scope);
  const proof = await observe?.(intent).catch(() => undefined);
  if (
    proof?.status !== "terminal" ||
    proof.out !== intent.out ||
    proof.binding !== current.watch.binding ||
    proof.reviewDigest !== intent.reviewDigest ||
    proof.reservedSeconds !== intent.seconds
  )
    return { status: "unavailable" } as const;
  const recorded = await deps.prisma.$transaction(async (tx) => {
    const latest = await retirementTarget(tx, actor, request, true, request);
    if (!latest) return false;
    if (latest.replay) return true;
    if (latest.offer !== request.offer || !deps.observeTerminalFor(latest.claim.saved.intent.scope))
      return false;
    return recordRosterDeliveryRetirement(tx, latest.claim, {
      requestId: request.requestId,
      offer: request.offer,
      reason: latest.reason,
      recordedAt: new Date().toISOString(),
    });
  });
  return { status: recorded ? "recorded" : "unavailable" } as const;
}
