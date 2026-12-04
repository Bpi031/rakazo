import { randomUUID } from "node:crypto";
import type { Prisma } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { NativeControl, NativeSessionBusyError } from "./native-control.js";
import { teamDigest } from "./teams/team-policy.js";

const url = process.env.ROST_USAGE_SMOKE_DATABASE_URL;
describe.skipIf(!url)("Native session contention with isolated PostgreSQL", () => {
  it("serializes concurrent reservations and lets the waiting run resume only after completion", async () => {
    const address = new URL(url!);
    expect(address.hostname).toBe("127.0.0.1");
    expect(address.pathname).toBe("/rost_usage_smoke");
    const { prisma, pool } = createDb(url!);
    const id = "native-smoke-" + randomUUID();
    const actor = { userId: id, spaceId: id };
    const states = new Map([
      [id + "-user", "running"],
      [id + "-routine", "running"],
    ]);
    const attempt = (runId: string) => ({ runId, leaseOwner: "fixture", leaseFence: 1 });
    let generation = 0;
    // Identity/run lookups are synthetic. Reservations and advisory locks use
    // real independent transactions, so concurrent callers cannot both win.
    const service = new NativeControl({
      $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
        prisma.$transaction((tx) =>
          fn({
            $executeRaw: tx.$executeRaw.bind(tx),
            agentWorkbenchRecord: tx.agentWorkbenchRecord,
            message: {
              findFirst: async ({ select }: { select: { seq?: boolean } }) =>
                select.seq ? { seq: 1 } : null,
            },
            thread: {
              findFirstOrThrow: async () => ({
                historyCompactionGeneration: generation,
                checkpointGeneration: generation,
                checkpointBlocked: false,
                activeBranchId: `branch-${generation}`,
              }),
            },
            run: {
              updateMany: async () => ({ count: 1 }),
              findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
                id: where.id,
                status: states.get(where.id),
              }),
            },
          } as unknown as Prisma.TransactionClient),
        ),
    } as unknown as typeof prisma);
    vi.spyOn(service, "actor").mockImplementation(
      async ({ runId }) =>
        ({
          actor,
          bot: { computer: { scope: "team" } },
          run: {
            id: runId,
            botId: id,
            threadId: id,
            leaseFence: 1,
            checkpointGeneration: generation,
          },
        }) as unknown as Awaited<ReturnType<NativeControl["actor"]>>,
    );
    vi.spyOn(service, "view").mockResolvedValue({
      enabled: true,
      records: [],
      policyApprovalGranted: false,
      solveStarted: false,
      preferences: { mode: "execute", persistence: true, action: "none", revision: 0 },
    });
    try {
      const runs = [...states.keys()];
      const outcomes = await Promise.allSettled(
        runs.map((run) => service.prepare(attempt(run), "same-runtime")),
      );
      expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      const loser = outcomes.findIndex((x) => x.status === "rejected");
      expect((outcomes[loser] as PromiseRejectedResult).reason).toBeInstanceOf(
        NativeSessionBusyError,
      );
      const row = await prisma.agentWorkbenchRecord.findFirstOrThrow({
        where: { botId: id, kind: "native_session" },
      });
      expect(row.runId).toBe(runs[1 - loser]);
      expect(row.status).toBe("running");
      states.set(row.runId!, "completed");
      const payload = {
        ...(row.payload as { fingerprint: string }),
        threadId: "native-thread",
        turnId: "native-turn",
        completed: true,
      };
      await prisma.agentWorkbenchRecord.update({
        where: { id: row.id },
        data: { status: "completed", payload, digest: teamDigest(payload) },
      });
      expect(
        (await service.prepare(attempt(runs[loser]!), "same-runtime")).previous?.threadId,
      ).toBe("native-thread");
      const continued = await prisma.agentWorkbenchRecord.findUniqueOrThrow({
        where: { id: row.id },
      });
      expect(continued.runId).toBe(runs[loser]);
      states.set(continued.runId!, "completed");
      const continuedPayload = {
        fingerprint: payload.fingerprint,
        threadId: "native-thread-continued",
        turnId: "native-turn-continued",
        completed: true,
      };
      await prisma.agentWorkbenchRecord.update({
        where: { id: row.id },
        data: {
          status: "completed",
          payload: continuedPayload,
          digest: teamDigest(continuedPayload),
        },
      });
      generation++;
      expect(await service.prepare(attempt(id + "-restored"), "same-runtime")).toMatchObject({
        previous: null,
        workspace: {
          cwd: `/home/rakazo/bots/${id}`,
          roots: [`/home/rakazo/bots/${id}`, "/home/rakazo/shared"],
        },
      });
    } finally {
      await prisma.agentWorkbenchRecord.deleteMany({ where: { botId: id } });
      vi.restoreAllMocks();
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
