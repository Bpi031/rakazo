import { randomUUID } from "node:crypto";
import { PolicyWorkflow } from "@rakazo/adapters";
import {
  asSystem,
  createDb,
  createThreadEvents,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { rosterRunDispatch } from "./policy-workflow-http.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "commits one roster follow-up behind the card author without steering or leaving partial sends",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const prisma = asSystem(db.prisma);
    const address = `roster-queue-${randomUUID()}@rakazo.test`;
    const { botId, threadId, userId, spaceId } = await runAsSystem("roster fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    try {
      const actor = { userId, spaceId, email: address, isDeploymentOwner: false };
      const bot = await prisma.bot.findUniqueOrThrow({ where: { id: botId } });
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
      const recordApproval = vi.fn(async () => {}).mockRejectedValueOnce(new Error("stale review"));
      const reviewBranch = {
        threadId,
        branchId: author.branchId,
        checkpointGeneration: author.checkpointGeneration,
      };
      const enqueue = vi.fn(async () => {});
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
          events: createThreadEvents(prisma),
          jobs: { enqueue } as unknown as Parameters<typeof rosterRunDispatch>[1]["jobs"],
        },
      );
      const input = {
        botId,
        id: "a".repeat(64),
        digest: "b".repeat(64),
        requestId: randomUUID(),
        minutes: 60,
        approve: { confirmed: true as const },
      };
      const before = await prisma.message.count({ where: { threadId } });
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
      expect(await prisma.message.count({ where: { threadId } })).toBe(before + 1);
      expect(await prisma.run.count({ where: { threadId } })).toBe(2);
      const queued = await prisma.run.findFirstOrThrow({
        where: { threadId, status: "queued" },
        include: { task: true },
      });
      expect(queued.clientNonce).toMatch(/^roster-timed:/);
      expect(queued.task.prompt).toContain("3600 seconds total");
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
      await prisma.message.create({
        data: {
          threadId,
          branchId: queued.branchId,
          role: "user",
          authorUserId: userId,
          seq:
            (await prisma.message.aggregate({ where: { threadId }, _max: { seq: true } }))._max
              .seq! + 1,
          blocks: [{ kind: "text", text: "Wait" }],
        },
      });
      expect(await verify()).toBe(false);
      await prisma.run.update({ where: { id: queued.id }, data: { status: "failed" } });
      await expect(submit(actor, input)).resolves.toMatchObject({
        queued: false,
        alreadyEnded: true,
      });
      expect(await prisma.run.count({ where: { threadId } })).toBe(2);
      expect(recordApproval).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenCalledOnce();
    } finally {
      await prisma.messagingIdentity.deleteMany({ where: { address } });
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);
