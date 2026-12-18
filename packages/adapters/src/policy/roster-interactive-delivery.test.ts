import type { Prisma, Run, RunLease } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import * as delivery from "./roster-delivery.js";
import { currentDirectDeliverySource } from "./roster-interactive-delivery.js";

const run = {
  id: "current-run",
  trigger: "user",
  sourceMessageId: "manager-message",
  spaceId: "space",
  userId: "manager",
  botId: "bot",
  threadId: "thread",
  branchId: "branch",
  checkpointGeneration: 7,
} as Run;
const lease = { owner: "worker", fence: 2 } satisfies RunLease;

it("fences direct delivery by owner, branch, checkpoint, live lease and current manager request", async () => {
  const findFirst = vi.fn().mockResolvedValue({ id: run.id });
  const tx = { run: { findFirst } } as unknown as Prisma.TransactionClient;
  const source = vi
    .spyOn(delivery, "latestRosterDeliveryMessage")
    .mockResolvedValue({ id: run.sourceMessageId } as never);
  try {
    await expect(currentDirectDeliverySource(tx, run, lease)).resolves.toHaveProperty(
      "source.id",
      run.sourceMessageId,
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        spaceId: "space",
        userId: "manager",
        botId: "bot",
        branchId: "branch",
        checkpointGeneration: 7,
        status: "running",
        sourceMessageId: "manager-message",
        leaseOwner: "worker",
        leaseFence: 2,
        thread: expect.objectContaining({
          activeBranchId: "branch",
          checkpointGeneration: 7,
          checkpointBlocked: false,
          groupId: null,
          externalConversationId: null,
        }),
      }),
      select: { id: true },
    });
    findFirst.mockResolvedValueOnce(null);
    await expect(currentDirectDeliverySource(tx, run, lease)).resolves.toBeUndefined();
    source.mockResolvedValueOnce({ id: "newer-request" } as never);
    await expect(currentDirectDeliverySource(tx, run, lease)).resolves.toBeUndefined();
  } finally {
    source.mockRestore();
  }
});

it.each([
  { trigger: "routine" },
  { trigger: "bot_message" },
  { retryOfRunId: "earlier-run" },
  { delegatedFromRunId: "other-run" },
  { sourceMessageId: null },
] satisfies Array<Partial<Run>>)(
  "does not reinterpret %j as a direct delivery",
  async (changes) => {
    const findFirst = vi.fn();
    const tx = { run: { findFirst } } as unknown as Prisma.TransactionClient;
    await expect(
      currentDirectDeliverySource(tx, { ...run, ...changes }, lease),
    ).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  },
);
