import { randomUUID } from "node:crypto";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { PolicyWorkflow } from "./policy/policy-workflow.js";
import { teamDigest } from "./teams/team-policy.js";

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
    let applications = 0;
    let duplicate: unknown;
    const watch = {
      binding: teamDigest({ id }),
      deadlineUtc: Math.floor(Date.now() / 1000) + 3600,
    };
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    const snapshot = {
      baseline: { sourceSha256: "b".repeat(64) },
      candidate: { sourceSha256: "a".repeat(64) },
      inputs: [] as string[],
    };
    const root = asSystem(prisma);
    const owner = { userId: id, spaceId: id, botId: id };
    const sandbox: Pick<SandboxProvider, "execute"> = {
      async *execute(_computer, request, context) {
        if (context.traceId === "rost-job-observe") {
          yield {
            type: "stdout",
            data: JSON.stringify({ ...watch, status: "completed", outcome: "proven_infeasible" }),
          };
          yield { type: "exit", code: 0 };
          return;
        }
        calls++;
        const input = JSON.parse(Buffer.from(request.argv.at(-2)!, "base64").toString());
        if (input.operation === "apply_relaxation") {
          applications++;
          if (applications === 1)
            duplicate = await service.agent(id, "concurrent", {
              operation: "apply",
              id: input.receipt.reviewId,
            });
          yield {
            type: "stdout",
            data: JSON.stringify({
              status: "applied",
              policy: input.policy,
              workingDirectory: input.workingDirectory,
              decisionId: "decision_" + "a".repeat(24),
              ledgerSha256: "c".repeat(64),
              solveStarted: false,
              backgroundLedgerSupported: false,
            }),
          };
          yield { type: "exit", code: 0 };
          return;
        }
        yield {
          type: "stdout",
          data: JSON.stringify(
            input.operation === "diagnose"
              ? { status: "indeterminate", solveStarted: false }
              : { ...snapshot, expiresAt },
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
        const before = calls;
        const attempts = await Promise.all([
          service.agent(id, "diagnosis", request),
          service.agent(id, "diagnosis", request),
        ]);
        expect(calls).toBe(before + 1);
        expect(attempts).toContainEqual(expect.objectContaining({ status: "indeterminate" }));
        const count = calls;
        await service.agent(id, "diagnosis", request);
        expect(calls).toBe(count);
        expect(await prisma.agentWorkbenchRecord.count({ where: { runId: id } })).toBe(2);

        const flowId = teamDigest({ ...owner, binding: watch.binding, kind: "rost_conflict_loop" });
        const evidence = {
          ...watch,
          out: "case/job",
          diagnosisId: teamDigest({ id, kind: "diagnosis" }),
          diagnosis: {
            policy: request.policy,
            workingDirectory: request.workingDirectory,
            status: "infeasible",
            evidenceSha256: "e".repeat(64),
          },
        };
        await prisma.routine.create({
          data: {
            ...owner,
            threadId: id,
            name: "Synthetic completed watch",
            prompt: "",
            crons: [],
            jobWatch: {
              ...watch,
              schema: "rost/job-watch/v1",
              out: evidence.out,
              computerId: id,
              checkpointGeneration: 0,
            },
          },
        });
        await prisma.agentWorkbenchRecord.create({
          data: {
            ...owner,
            id: flowId,
            runId: id,
            kind: "rost_conflict_loop",
            status: "waiting_decision",
            payload: evidence,
            digest: teamDigest(evidence),
          },
        });
        const proposal = {
          ...request,
          operation: "relaxation_review",
          flowId,
          proposal: "workspace/change.rostrelax",
          reason: "Synthetic exception",
        };
        const pending = await service.agent(id, "exception", proposal);
        if (!("id" in pending) || typeof pending.id !== "string")
          throw new Error("Missing exception review");
        const card = await service.get(actor, pending.id);
        expect(await service.agent(id, "status", { operation: "conflict_status" })).toMatchObject({
          status: "reviewed",
          reviewId: card.id,
          reviewStatus: "pending",
          computeAllowanceGranted: false,
        });
        await service.decide(actor, card.id, card.digest, "reject");
        const afterDecision = calls;
        expect(await service.agent(id, "status", { operation: "conflict_status" })).toMatchObject({
          reviewId: card.id,
          reviewStatus: "rejected",
          relaxationAuthorityGranted: false,
          solveStarted: false,
        });
        expect(await service.agent(id, "again", proposal)).toMatchObject({
          status: "already_attempted",
        });
        const newer = { ...evidence, diagnosisId: teamDigest({ id, kind: "next" }) };
        const nextFlowId = teamDigest({ id, kind: "next-flow" });
        await prisma.agentWorkbenchRecord.create({
          data: {
            ...owner,
            id: nextFlowId,
            runId: id,
            kind: "rost_conflict_loop",
            status: "waiting_decision",
            payload: newer,
            digest: teamDigest(newer),
          },
        });
        const next = await service.agent(id, "new-review", { ...proposal, flowId: nextFlowId });
        expect(next).toMatchObject({ status: "pending" });
        if (!("id" in next) || typeof next.id !== "string")
          throw new Error("Missing new exception review");
        const superseded = await service.agent(id, "status", { operation: "conflict_status" });
        expect(superseded).toMatchObject({
          status: "needs_attention",
          reviewStatus: "superseded",
          solveStarted: false,
        });
        expect(superseded).not.toHaveProperty("reviewId");
        expect(calls).toBe(afterDecision + 1);
        const latest = await service.get(actor, next.id);
        await service.decide(actor, latest.id, latest.digest, "approve");
        const apply = { operation: "apply", id: latest.id };
        expect(await service.agent(id, "apply", apply)).toMatchObject({
          status: "applied",
          solveStarted: false,
        });
        expect(duplicate).toMatchObject({ status: "applying", solveStarted: false });
        expect(await service.agent(id, "retry", apply)).toMatchObject({
          status: "applied",
          solveStarted: false,
        });
        expect(applications).toBe(1);
        expect(await service.get(actor, latest.id)).toMatchObject({
          status: "applied",
          receipt: { relaxationAuthorityGranted: false },
        });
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
