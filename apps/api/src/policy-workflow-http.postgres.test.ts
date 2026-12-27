import { randomUUID } from "node:crypto";
import { PolicyWorkflow } from "@rakazo/adapters";
import type { Prisma } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadMessage,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { rosterRunDispatch } from "./policy-workflow-http.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL).each([false, true])(
  "queues one managed run without a chat message or steering (qualified: %s)",
  async (owned) => {
    const db = createDb(process.env.DATABASE_URL!);
    const prisma = asSystem(db.prisma);
    const address = `roster-queue-${randomUUID()}@rakazo.test`;
    const { botId, threadId, userId, spaceId } = await runAsSystem("roster fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    try {
      const actor = { userId, spaceId, email: address, isDeploymentOwner: false };
      const bot = await prisma.bot.update({ where: { id: botId }, data: { profile: "roster" } });
      const anchor = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Prepare January." }],
      });
      const scope = { userId, spaceId, botId, threadId };
      const task = await prisma.task.create({
        data: { ...scope, prompt: "draft", status: "running" },
      });
      const author = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          trigger: "user",
          status: "running",
          startedAt: new Date(),
        },
      });
      const reviewId = randomUUID().replaceAll("-", "").repeat(2);
      const digest = "b".repeat(64);
      const recordApproval = vi
        .fn(async (tx: Prisma.TransactionClient) => {
          await tx.agentWorkbenchRecord.create({
            data: {
              id: reviewId,
              digest,
              spaceId,
              userId,
              botId,
              runId: author.id,
              kind: "policy_owner_review",
              status: "approved",
              payload: {},
            },
          });
        })
        .mockRejectedValueOnce(new Error("stale review"));
      const reviewBranch = {
        threadId,
        branchId: author.branchId,
        checkpointGeneration: author.checkpointGeneration,
      };
      const enqueue = vi.fn(async () => {});
      let qualified = owned;
      const submit = rosterRunDispatch(
        {
          prepareRosterRun: async () => ({
            policy: "policy.rost",
            workingDirectory: "workspace",
            computerId: bot.computerId!,
            reviewRunId: author.id,
            reviewBranch,
            recordApproval,
          }),
        },
        {
          prisma,
          jobs: { enqueue } as unknown as Parameters<typeof rosterRunDispatch>[1]["jobs"],
          ownedRerunReady: () => qualified,
        },
      );
      const input = {
        botId,
        id: reviewId,
        digest,
        requestId: randomUUID(),
        minutes: 60,
        approve: {
          confirmed: true as const,
          delegation: { preferredSeconds: 3600, maximumSeconds: 3600 },
        },
      };
      const before = await prisma.message.count({ where: { threadId } });
      if (!owned) {
        await expect(submit(actor, input)).rejects.toThrow("not accepting new runs");
        expect(recordApproval).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(await prisma.message.count({ where: { threadId } })).toBe(before);
        return;
      }
      reviewBranch.checkpointGeneration++;
      await expect(submit(actor, input)).rejects.toThrow();
      expect(recordApproval).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(await prisma.message.count({ where: { threadId } })).toBe(before);
      reviewBranch.checkpointGeneration--;
      await expect(submit(actor, input)).rejects.toThrow("stale review");
      expect(await prisma.message.count({ where: { threadId } })).toBe(before);
      expect(await prisma.run.count({ where: { threadId } })).toBe(1);
      const responses = await Promise.all([submit(actor, input), submit(actor, input)]);
      expect(responses.every((r) => r.queued)).toBe(true);
      expect(responses.some((r) => r.waiting)).toBe(true);
      await expect(submit(actor, { ...input, requestId: randomUUID() })).rejects.toThrow();
      await expect(submit(actor, { ...input, minutes: 5 })).rejects.toThrow();
      await expect(submit(actor, { ...input, approve: { confirmed: true } })).rejects.toThrow();
      await expect(
        submit(actor, {
          ...input,
          approve: { confirmed: true, delegation: { preferredSeconds: 600, maximumSeconds: 3600 } },
        }),
      ).rejects.toThrow();
      expect(await prisma.message.count({ where: { threadId } })).toBe(before);
      expect(await prisma.run.count({ where: { threadId } })).toBe(2);
      const queued = await prisma.run.findFirstOrThrow({
        where: { threadId, status: "queued" },
        include: { task: true },
      });
      expect(queued.clientNonce).toMatch(/^roster-timed:/);
      expect(queued.clientNonce).toMatch(/:owned-v1$/u);
      expect(queued.sourceMessageId).toBe(anchor.id);
      expect(await prisma.steeringMessage.count({ where: { runId: author.id } })).toBe(0);
      const worker = new PolicyWorkflow({ prisma: db.prisma, sandbox: { execute: vi.fn() } });
      vi.spyOn(worker, "prepareRosterRun").mockResolvedValue({
        policy: "policy.rost",
        workingDirectory: "workspace",
        computerId: bot.computerId,
        reviewRunId: author.id,
        reviewBranch,
        recordApproval: undefined,
      });
      const verify = () => runAsTenant(actor, () => worker.verifyQueuedRun(queued));
      await prisma.run.update({ where: { id: author.id }, data: { status: "completed" } });
      await prisma.run.update({ where: { id: queued.id }, data: { status: "running" } });
      expect(await verify()).toBe(true);
      await createThreadMessage(prisma, {
        threadId,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Wait" }],
      });
      expect(await verify()).toBe(false);
      await prisma.run.update({ where: { id: queued.id }, data: { status: "failed" } });
      await expect(submit(actor, input)).resolves.toMatchObject({
        queued: false,
        alreadyEnded: true,
      });
      if (owned) {
        qualified = false;
        const messageCount = await prisma.message.count({ where: { threadId } });
        await expect(submit(actor, { ...input, requestId: randomUUID() })).rejects.toThrow(
          "This roster host is not accepting new runs",
        );
        expect(await prisma.message.count({ where: { threadId } })).toBe(messageCount);
        await expect(submit(actor, input)).rejects.toThrow("not accepting new runs");
        qualified = true;
      }
      const held = await prisma.agentWorkbenchRecord.create({
        data: {
          ...{ spaceId, userId, botId },
          id: randomUUID(),
          kind: "roster_owned_launch",
          status: "outcome_unknown",
          digest: "c".repeat(64),
          payload: { threadId },
        },
      });
      try {
        await expect(submit(actor, { ...input, requestId: randomUUID() })).rejects.toThrow();
        expect(await prisma.message.count({ where: { threadId } })).toBe(before + 1);
      } finally {
        await prisma.agentWorkbenchRecord.delete({ where: { id: held.id } });
      }
      expect(await prisma.run.count({ where: { threadId } })).toBe(2);
      expect(recordApproval).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenCalledOnce();
    } finally {
      await prisma.agentWorkbenchRecord.deleteMany({ where: { spaceId, userId, botId } });
      await prisma.messagingIdentity.deleteMany({ where: { address } });
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);
