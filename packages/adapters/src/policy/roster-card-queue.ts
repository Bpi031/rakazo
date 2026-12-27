import type { Actor } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  OWNED_ROSTER_RUN_SUFFIX,
  ROSTER_RUN_NONCE_PREFIX,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { checkpointThreadLock, readMessageBlocks, spaceTakesWork } from "@rakazo/db";
import { teamDigest } from "../teams/team-policy.js";
import type { PolicyWorkflow } from "./policy-workflow.js";
import { rosterLaunchSlotOccupied } from "./roster-launch-slot.js";

import { ruleTasksBlockRun } from "./rule-task-records.js";
import { latestApproval } from "./solve-memory.js";

export class RosterBusyError extends Error {}
export class RosterRulesPendingError extends Error {}

type Prepare = PolicyWorkflow["prepareRosterRun"];

// A click is a manager action, not a chat message. Bind it to the last real
// instruction, including its attachments, without copying it into another prompt.
export async function queueRosterCard(
  prisma: PrismaClient,
  actor: Actor,
  input: Parameters<Prepare>[1],
  approval: Awaited<ReturnType<Prepare>>,
) {
  const { threadId, branchId, checkpointGeneration } = approval.reviewBranch;
  const owner = { spaceId: actor.spaceId, userId: actor.userId, botId: input.botId };
  const scope = { ...owner, threadId, branchId, checkpointGeneration };
  const prefix =
    ROSTER_RUN_NONCE_PREFIX +
    [
      input.id,
      input.digest,
      input.minutes,
      input.requestId,
      teamDigest(input.approve ?? null),
    ].join(":") +
    ":";
  return prisma.$transaction(async (tx) => {
    if (!(await spaceTakesWork(tx, owner.spaceId))) throw new Error("Space unavailable");
    await checkpointThreadLock(tx, threadId);
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    const current = await tx.thread.findFirst({
      where: {
        ...owner,
        id: threadId,
        activeBranchId: branchId,
        checkpointGeneration,
        checkpointBlocked: false,
        groupId: null,
        externalConversationId: null,
        bot: {
          id: input.botId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          profile: "roster",
          computerId: approval.computerId,
          archivedAt: null,
          computerSwitching: false,
        },
      },
      select: { id: true },
    });
    if (!current) throw new Error("Review chat changed");
    const prior = await tx.run.findFirst({
      where: {
        ...owner,
        threadId,
        trigger: "follow_up",
        clientNonce: { startsWith: ROSTER_RUN_NONCE_PREFIX, contains: ":" + input.requestId + ":" },
      },
      select: {
        id: true,
        status: true,
        clientNonce: true,
        branchId: true,
        checkpointGeneration: true,
      },
    });
    if (prior) {
      if (
        prior.branchId !== branchId ||
        prior.checkpointGeneration !== checkpointGeneration ||
        !prior.clientNonce?.startsWith(prefix) ||
        !prior.clientNonce.endsWith(OWNED_ROSTER_RUN_SUFFIX)
      )
        throw new Error("The request was already used");
      return { run: prior, replay: true, waiting: false };
    }
    const oldNonce = {
      threadId_clientNonce: { threadId, clientNonce: "roster-run:" + input.requestId },
    };
    if (
      (await tx.message.findUnique({ where: oldNonce, select: { id: true } })) ||
      (await tx.prunedMessageNonce.findUnique({ where: oldNonce, select: { messageId: true } }))
    )
      throw new Error("The request was already used");
    const source = await tx.message.findFirst({
      where: { threadId, branchId, role: "user" },
      orderBy: { seq: "desc" },
      select: {
        id: true,
        blocks: true,
        authorUserId: true,
        externalTranscriptFor: { select: { id: true } },
      },
    });
    if (!source || source.authorUserId !== actor.userId || source.externalTranscriptFor)
      throw new Error("Manager instruction unavailable");
    const read = readMessageBlocks(source);
    if (!read.intact || !read.blocks.length) throw new Error("Manager instruction unavailable");
    const active = await tx.run.findMany({
      where: { threadId, status: { in: [...ACTIVE_RUN_STATUSES] } },
      take: 2,
      select: {
        id: true,
        userId: true,
        botId: true,
        trigger: true,
        status: true,
        clientNonce: true,
      },
    });
    const author = active[0];
    if (
      active.length > 1 ||
      (author &&
        (author.id !== approval.reviewRunId ||
          author.userId !== actor.userId ||
          author.botId !== input.botId ||
          author.status !== "running" ||
          !["user", "follow_up"].includes(author.trigger) ||
          author.clientNonce?.startsWith(ROSTER_RUN_NONCE_PREFIX))) ||
      (await rosterLaunchSlotOccupied(tx, scope)) ||
      (await tx.routine.findFirst({
        where: {
          threadId,
          botId: owner.botId,
          active: true,
          jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" },
        },
        select: { id: true },
      }))
    )
      throw new RosterBusyError();
    if (
      await ruleTasksBlockRun(
        tx,
        scope,
        approval.ruleCheck?.month,
        input.id,
        approval.ruleCheck?.candidate,
      )
    )
      throw new RosterRulesPendingError();
    if (input.approve && !approval.recordApproval) throw new Error("Approval changed");
    await approval.recordApproval?.(tx);
    // Match the worker's latest-review check before committing either the decision or the run.
    if (!(await latestApproval(tx, owner, input.id, input.digest))) {
      throw new Error("Roster review changed");
    }
    const task = await tx.task.create({
      data: { ...owner, threadId, prompt: "Approved roster run", status: "queued" },
    });
    const run = await tx.run.create({
      data: {
        ...scope,
        taskId: task.id,
        trigger: "follow_up",
        status: "queued",
        sourceMessageId: source.id,
        clientNonce: prefix + teamDigest(read.blocks) + OWNED_ROSTER_RUN_SUFFIX,
      },
      select: { id: true, status: true },
    });
    return { run, replay: false, waiting: !!author };
  });
}
