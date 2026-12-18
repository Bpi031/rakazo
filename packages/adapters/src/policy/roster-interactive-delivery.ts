import type { Prisma, Run, RunLease } from "@rakazo/db";
import { z } from "zod";
import { teamDigest } from "../teams/team-policy.js";
import { latestRosterDeliveryMessage, readRosterDeliveryTarget } from "./roster-delivery.js";
import { ownedRosterOutputId } from "./roster-launch.js";
import { rosterLaunchKind } from "./roster-launch-slot.js";
import { eligibleManager } from "./solve-memory.js";

export async function currentDirectDeliverySource(
  tx: Prisma.TransactionClient,
  run: Run,
  lease: RunLease,
) {
  if (
    !run.sourceMessageId ||
    run.trigger !== "user" ||
    run.routineId ||
    run.retryOfRunId ||
    run.delegatedFromRunId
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
      trigger: "user",
      routineId: null,
      retryOfRunId: null,
      delegatedFromRunId: null,
      sourceMessageId: run.sourceMessageId,
      status: "running",
      leaseOwner: lease.owner,
      leaseFence: lease.fence,
      leaseExpiresAt: { gt: new Date() },
      thread: {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        groupId: null,
        externalConversationId: null,
        activeBranchId: scope.branchId,
        checkpointGeneration: scope.checkpointGeneration,
        checkpointBlocked: false,
      },
    },
    select: { id: true },
  });
  if (!live) return;
  const source = await latestRosterDeliveryMessage(tx, scope);
  if (source?.id === run.sourceMessageId) return { scope, source };
}

export async function readInteractiveRosterDelivery(
  tx: Prisma.TransactionClient,
  run: Run,
  lease: RunLease,
  out: string,
) {
  const id = ownedRosterOutputId(out);
  if (!id) return;
  const direct = await currentDirectDeliverySource(tx, run, lease);
  if (!direct || !(await eligibleManager(tx, direct.scope))) return;
  const { source, scope } = direct;
  const launch = await tx.agentWorkbenchRecord.findFirst({
    where: {
      id,
      spaceId: scope.spaceId,
      userId: scope.userId,
      botId: scope.botId,
      kind: rosterLaunchKind,
      status: "delivered",
    },
    select: { payload: true },
  });
  const watchId = z.object({ watchId: z.string().min(1).max(200) }).safeParse(launch?.payload)
    .data?.watchId;
  if (!watchId) return;
  const target = await readRosterDeliveryTarget(tx, scope, watchId, id);
  if (target?.claim.compare.status !== "delivered" || target.watch.out !== out) return;
  const { drafts, intent } = target.claim.saved;
  const baseline = drafts?.[0]?.solutionSha256;
  if (!baseline || drafts?.some((draft) => draft.solutionSha256 !== baseline)) return;

  return {
    ...target,
    baseline,
    digest: teamDigest({
      id,
      runId: run.id,
      sourceId: source.id,
      sourceDigest: source.digest,
      scope,
      binding: target.watch.binding,
      reviewDigest: intent.reviewDigest,
      baseline,
    }),
  };
}
