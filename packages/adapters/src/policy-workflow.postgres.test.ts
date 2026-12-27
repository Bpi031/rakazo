import { randomUUID } from "node:crypto";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { PolicyWorkflow } from "./policy/policy-workflow.js";

const url = process.env.ROST_USAGE_SMOKE_DATABASE_URL;
describe.skipIf(!url)("Policy receipts with isolated PostgreSQL", () => {
  it("persists an immutable decision, rejects drift, and claims diagnosis once", async () => {
    const address = new URL(url!);
    expect(address.hostname).toBe("127.0.0.1");
    expect(address.pathname).toBe("/rost_usage_smoke");
    const { prisma, pool } = createDb(url!);
    const id = "policy-smoke-" + randomUUID();
    const actor = {
      userId: id,
      spaceId: id,
      email: "synthetic@example.invalid",
      isDeploymentOwner: false,
    };
    let calls = 0;
    const snapshot = {
      baseline: { sourceSha256: "b".repeat(64) },
      candidate: { sourceSha256: "a".repeat(64) },
      inputs: [] as string[],
    };
    const root = asSystem(prisma);
    const owner = { userId: id, spaceId: id, botId: id };
    const sandbox: Pick<SandboxProvider, "execute"> = {
      async *execute(_computer, request) {
        calls++;
        const input = JSON.parse(Buffer.from(request.argv.at(-2)!, "base64").toString());
        yield {
          type: "stdout",
          data: JSON.stringify(
            input.operation === "diagnose"
              ? { status: "indeterminate", solveStarted: false }
              : snapshot,
          ),
        };
        yield { type: "exit", code: 0 };
      },
    };
    const service = new PolicyWorkflow({ prisma, sandbox });
    try {
      await root.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
      await root.space.create({ data: { id, organizationId: id, name: "Policy fixture" } });
      await root.user.create({ data: { id, name: "Fixture", email: id + "@example.invalid" } });
      await root.member.create({
        data: { id, organizationId: id, userId: id, role: "admin", createdAt: new Date() },
      });
      await root.spaceMember.create({
        data: { id, organizationId: id, userId: id, spaceId: id, createdAt: new Date() },
      });
      await runAsTenant(actor, async () => {
        await prisma.computer.create({
          data: {
            id,
            userId: id,
            spaceId: id,
            scope: "dedicated",
            scopeKey: id,
            homeKey: id,
            kind: "docker",
            state: "running",
            providerRef: id,
          },
        });
        await prisma.bot.create({
          data: {
            id,
            userId: id,
            spaceId: id,
            name: "Fixture",
            color: "blue",
            profile: "roster",
            computerId: id,
          },
        });
        await prisma.thread.create({ data: { id, ...owner } });
        const task = await prisma.task.create({
          data: { ...owner, threadId: id, prompt: "fixture", status: "running" },
        });
        await prisma.run.create({
          data: { id, ...owner, threadId: id, taskId: task.id, trigger: "user", status: "running" },
        });
        const review = await service.agent(id, "review", {
          operation: "review",
          baseline: "workspace/old.rost",
          baselineWorkingDirectory: "workspace",
          policy: "workspace/new.rost",
          workingDirectory: "workspace",
          purpose: "new_policy",
          reason: "Synthetic policy review",
        });
        if (!("id" in review) || typeof review.id !== "string")
          throw new Error("Missing review ID");
        const captured = await service.get(actor, review.id);
        const approved = await service.decide(actor, captured.id, captured.digest, "approve");
        expect(approved).toMatchObject({
          policyApprovalGranted: true,
          contractApprovalGranted: false,
          computeAllowanceGranted: false,
          solveStarted: false,
        });
        await service.decide(actor, captured.id, captured.digest, "approve");
        expect(await prisma.teamAudit.count({ where: { organizationId: id } })).toBe(1);
        expect(
          (await prisma.agentWorkbenchRecord.findUniqueOrThrow({ where: { id: captured.id } }))
            .expiresAt,
        ).toBeNull();
        expect(
          await service.agent(id, "current", {
            operation: "current",
            policy: "workspace/new.rost",
            workingDirectory: "workspace",
          }),
        ).toMatchObject({ id: captured.id, status: "approved", reusedApproval: true });
        await expect(service.get({ ...actor, userId: "other" }, captured.id)).rejects.toThrow();
        await expect(
          service.decide(actor, captured.id, captured.digest, "reject"),
        ).rejects.toThrow();
        snapshot.inputs.push("changed");
        expect(await service.status(actor, captured.id)).toMatchObject({
          status: "stale",
          policyApprovalGranted: false,
        });
        const request = {
          operation: "diagnose",
          policy: "workspace/new.rost",
          workingDirectory: "workspace",
          seconds: 1,
        };
        await service.agent(id, "diagnosis", request);
        const count = calls;
        await service.agent(id, "diagnosis", request);
        expect(calls).toBe(count);
        expect(await prisma.agentWorkbenchRecord.count({ where: { runId: id } })).toBe(2);
      });
    } finally {
      await root.agentWorkbenchRecord.deleteMany({ where: { runId: id } });
      await root.teamAudit.deleteMany({ where: { organizationId: id } });
      await root.organization.deleteMany({ where: { id } });
      await root.user.deleteMany({ where: { id } });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
