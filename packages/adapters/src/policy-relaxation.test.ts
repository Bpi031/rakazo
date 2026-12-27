import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { PolicyWorkflow } from "./policy/policy-workflow.js";
import { teamDigest } from "./teams/team-policy.js";

const actor = {
  userId: "u",
  spaceId: "s",
  email: "synthetic@example.invalid",
  isDeploymentOwner: false,
};
const flowId = "f".repeat(64);
const request = {
  operation: "relaxation_review",
  flowId,
  policy: "workspace/case/policy.rost",
  workingDirectory: "workspace/case",
  proposal: "workspace/case/change.rostrelax",
  seconds: 15,
  reason: "Selected bounded exception",
};
type Row = {
  id: string;
  userId: string;
  spaceId: string;
  botId: string;
  runId?: string;
  kind: string;
  status: string;
  payload: Record<string, unknown>;
  digest: string;
  expiresAt?: Date;
};
type Lookup = {
  id: string;
  userId?: string;
  spaceId?: string;
  kind?: string;
  status?: string | { in: string[] };
};
const reviewed = z.object({ id: z.string() });
const applied = {
  status: "applied",
  policy: request.policy,
  workingDirectory: request.workingDirectory,
  decisionId: "decision_" + "a".repeat(24),
  ledgerSha256: "c".repeat(64),
  solveStarted: false,
  backgroundLedgerSupported: false,
};
let onApply: () => Promise<unknown>;
let records: Map<string, Row>,
  service: PolicyWorkflow,
  snapshot: {
    candidate: { sourceSha256: string };
    baseline: { sourceSha256: string };
    expiresAt: string;
  },
  execute: ReturnType<typeof vi.fn<SandboxProvider["execute"]>>,
  generation: number,
  calls: string[];
beforeEach(() => {
  calls = [];
  onApply = async () => applied;
  generation = 0;
  records = new Map();
  const payload = {
    deadlineUtc: Date.now() / 1000 + 3600,
    diagnosisId: "d".repeat(64),
    diagnosis: {
      status: "infeasible",
      policy: request.policy,
      workingDirectory: request.workingDirectory,
      evidenceSha256: "e".repeat(64),
    },
  };
  records.set(flowId, {
    id: flowId,
    userId: "u",
    spaceId: "s",
    botId: "b",
    kind: "rost_conflict_loop",
    runId: "diagnosed",
    status: "waiting_decision",
    payload,
    digest: teamDigest(payload),
  });
  snapshot = {
    candidate: { sourceSha256: "a".repeat(64) },
    baseline: { sourceSha256: "a".repeat(64) },
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const db = {
    spaceMember: { findUnique: async () => ({ organizationId: "org", member: { role: "admin" } }) },
    teamMemberControl: { findUnique: async () => null },
    bot: {
      findFirstOrThrow: async () => ({
        computerId: "c",
        computer: {
          id: "c",
          state: "running",
          scope: "dedicated",
          kind: "docker",
          providerRef: "private",
        },
      }),
    },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [{ id: "t" }]),
    run: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === "diagnosed" && generation !== 0
          ? null
          : {
              threadId: "t",
              branchId: "main",
              checkpointGeneration: 0,
              thread: {
                activeBranchId: "main",
                checkpointGeneration: generation,
                checkpointBlocked: false,
              },
            },
      findUniqueOrThrow: async () => ({
        status: "running",
        trigger: "follow_up",
        threadId: "t",
        branchId: "main",
        checkpointGeneration: generation,
        ...actor,
        botId: "b",
      }),
    },
    agentWorkbenchRecord: {
      findFirst: async ({ where }: { where: Lookup }) =>
        [...records.values()].find((row) => row.kind === where.kind),
      findUnique: async ({ where }: { where: Lookup }) => records.get(where.id),
      findFirstOrThrow: async ({ where }: { where: Lookup }) => {
        const row = records.get(where.id);
        if (
          !row ||
          row.userId !== where.userId ||
          row.spaceId !== where.spaceId ||
          row.kind !== where.kind
        )
          throw Error("private");
        return structuredClone(row);
      },
      create: async ({ data }: { data: Row }) => {
        if (records.has(data.id)) throw Error("duplicate");
        records.set(data.id, structuredClone(data));
        return data;
      },
      updateMany: async ({ where, data }: { where: Lookup; data: Partial<Row> }) => {
        const row = records.get(where.id);
        if (
          !row ||
          (typeof where.status === "string" && row.status !== where.status) ||
          (typeof where.status === "object" && !where.status.in.includes(row.status))
        )
          return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    teamAudit: { create: vi.fn(async () => ({})) },
  };
  const prisma = Object.assign(db, {
    $transaction: <T>(fn: (tx: typeof db) => Promise<T>) => fn(db),
  });
  execute = vi.fn<SandboxProvider["execute"]>(async function* (_ref, req) {
    const input = JSON.parse(Buffer.from(req.argv.at(-2)!, "base64").toString());
    calls.push(input.operation);
    if (input.operation === "apply_relaxation")
      expect(input.receipt).toMatchObject({
        subject: "u",
        decision: "approve",
        scope: "exact_native_relaxation",
      });
    yield {
      type: "stdout",
      data: JSON.stringify(input.operation === "apply_relaxation" ? await onApply() : snapshot),
    };
    yield { type: "exit", code: 0 };
  });
  service = new PolicyWorkflow({ prisma: prisma as unknown as PrismaClient, sandbox: { execute } });
});
it("requires an exact manager review before applying, with no password or solve", async () => {
  const review = reviewed.parse(await service.agent("r", "review", request));
  await expect(service.agent("r", "apply", { operation: "apply", id: review.id })).rejects.toThrow(
    "decision",
  );
  const visible = await service.get(actor, review.id!);
  expect(await service.decide(actor, visible.id, visible.digest, "approve")).toMatchObject({
    relaxationAuthorityGranted: true,
    computeAllowanceGranted: false,
  });
  expect(await service.agent("r", "apply", { operation: "apply", id: visible.id })).toMatchObject({
    status: "applied",
    solveStarted: false,
  });
  const count = calls.length;
  await service.agent("r", "retry", { operation: "apply", id: visible.id });
  expect(calls).toHaveLength(count);
  expect(calls.filter((c) => c === "apply_relaxation")).toHaveLength(1);
});
async function approveException() {
  const { id } = reviewed.parse(await service.agent("r", "review", request));
  const { digest } = await service.get(actor, id);
  await service.decide(actor, id, digest, "approve");
  return id;
}

it.each(["missing ledger", "wrong policy", "failed", "lost reply", "lost claim"] as const)(
  "does not confirm or retry an uncertain exception: %s",
  async (fault) => {
    const id = await approveException();
    const applyId = teamDigest({ reviewId: id, kind: "protected_apply" });
    onApply = async () => {
      if (fault === "lost reply") throw Error("interrupted");
      if (fault === "failed") return { ...applied, status: "failed" };
      if (fault === "wrong policy") return { ...applied, policy: "workspace/case/other.rost" };
      if (fault === "missing ledger") return { ...applied, ledgerSha256: undefined };
      records.get(applyId)!.status = "needs_attention";
      return applied;
    };
    const apply = { operation: "apply", id };
    expect(await service.agent("r", "apply", apply)).toMatchObject({
      status: "needs_attention",
      solveStarted: false,
    });
    expect(await service.status(actor, id)).toMatchObject({
      status: "needs_attention",
      policyApprovalGranted: false,
      relaxationAuthorityGranted: false,
    });
    expect(await service.get(actor, id)).toMatchObject({
      status: "needs_attention",
      receipt: { decision: "approve", relaxationAuthorityGranted: false },
    });
    expect(await service.agent("r", "retry", apply)).toMatchObject({
      status: "needs_attention",
      solveStarted: false,
    });
    expect(calls.filter((c) => c === "apply_relaxation")).toHaveLength(1);
  },
);
it("does not advertise an in-flight exception as unused or expire an applied decision", async () => {
  const id = await approveException();
  let during: unknown;
  onApply = async () => {
    during = await service.status(actor, id);
    return applied;
  };
  await service.agent("r", "apply", { operation: "apply", id });
  expect(during).toMatchObject({ status: "applying", relaxationAuthorityGranted: false });
  records.get(id)!.expiresAt = new Date(0);
  expect(await service.status(actor, id)).toMatchObject({
    status: "applied",
    relaxationAuthorityGranted: false,
  });
  expect(await service.get(actor, id)).toMatchObject({
    status: "applied",
    receipt: { relaxationAuthorityGranted: false },
  });
});
it("shows an expired unused exception consistently without changing the approval receipt", async () => {
  const id = await approveException();
  records.get(id)!.expiresAt = new Date(0);
  expect(await service.get(actor, id)).toMatchObject({
    status: "expired",
    receipt: { decision: "approve", relaxationAuthorityGranted: false },
  });
  expect(records.get(id)!.payload.receipt).toMatchObject({ relaxationAuthorityGranted: true });
});
it("does not pass an old branch's apply result to a restored checkpoint", async () => {
  const id = await approveException();
  onApply = async () => {
    generation++;
    return applied;
  };
  const result = await service.agent("r", "apply", { operation: "apply", id });
  expect(result).toMatchObject({
    status: "stale",
    solveStarted: false,
    computeAllowanceGranted: false,
  });
  expect(result).not.toHaveProperty("ledgerSha256");
  expect(await service.get(actor, id)).toMatchObject({ historical: true });
});
it("does not offer a legacy approved review after a separate interrupted claim", async () => {
  const id = await approveException();
  const applyId = teamDigest({ reviewId: id, kind: "protected_apply" });
  records.set(applyId, {
    ...records.get(id)!,
    id: applyId,
    kind: "policy_relaxation_apply",
    status: "needs_attention",
  });
  expect(await service.get(actor, id)).toMatchObject({ status: "needs_attention" });
  expect(await service.agent("r", "repeat", { operation: "apply", id })).toMatchObject({
    status: "needs_attention",
    solveStarted: false,
  });
  expect(calls).not.toContain("apply_relaxation");
});
it("records no exception authority on a rejected review, including its stored receipt", async () => {
  const { id } = reviewed.parse(await service.agent("r", "review", request));
  const before = await service.get(actor, id);
  await service.decide(actor, id, before.digest, "reject");
  const stored = records.get(id)!.payload.receipt;
  expect(stored).toMatchObject({ decision: "reject", relaxationAuthorityGranted: false });
  // Old deployments stamped the flag from the review kind, even for rejections.
  const legacy = { ...(stored as object), relaxationAuthorityGranted: true };
  records.get(id)!.payload.receipt = legacy;
  expect(await service.get(actor, id)).toMatchObject({
    status: "rejected",
    receipt: {
      decision: "reject",
      relaxationAuthorityGranted: false,
      computeAllowanceGranted: false,
    },
  });
  expect(records.get(id)!.payload.receipt).toMatchObject({ relaxationAuthorityGranted: true });
  expect(calls).not.toContain("apply_relaxation");
});
it("reports failed exception capture without leaving a conflict reviewing forever", async () => {
  execute.mockImplementation(async function* () {
    yield { type: "exit", code: 1 };
  });
  expect(await service.agent("r", "capture", request)).toMatchObject({ status: "needs_attention" });
  expect(records.get(flowId)?.status).toBe("needs_attention");
  expect(await service.agent("r", "repeat", request)).toMatchObject({
    status: "already_attempted",
  });
  expect(execute).toHaveBeenCalledTimes(1);
});
it("does not spend review time on a conflict from the previous checkpoint", async () => {
  generation++;
  await expect(service.agent("r", "restore", request)).rejects.toThrow("checkpoint branch");
  expect(calls).toHaveLength(0);
  expect(records.get(flowId)?.status).toBe("waiting_decision");
});
it("keeps a pre-restore exception as history, not authority to modify the restored policy", async () => {
  const { id } = reviewed.parse(await service.agent("r", "review", request));
  const review = await service.get(actor, id);
  await service.decide(actor, id, review.digest, "approve");
  generation++;
  expect(await service.get(actor, id)).toMatchObject({
    historical: true,
    policyApprovalGranted: false,
  });
  await expect(service.agent("r", "apply", { operation: "apply", id })).rejects.toThrow();
  expect(calls).not.toContain("apply_relaxation");
});
it.each(["source", "expiry", "rejection"])(
  "refuses %s change before exact application",
  async (mode) => {
    const proposed = reviewed.parse(await service.agent("r", "review", request));
    const review = await service.get(actor, proposed.id!);
    await service.decide(
      actor,
      review.id,
      review.digest,
      mode === "rejection" ? "reject" : "approve",
    );
    if (mode === "source") snapshot.baseline.sourceSha256 = "b".repeat(64);
    if (mode === "expiry") records.get(review.id)!.expiresAt = new Date(0);
    expect(await service.agent("r", "apply", { operation: "apply", id: review.id })).toMatchObject({
      status: mode === "source" ? "stale" : mode === "expiry" ? "expired" : "rejected",
      relaxationAuthorityGranted: false,
      computeAllowanceGranted: false,
      solveStarted: false,
    });
    expect(calls).not.toContain("apply_relaxation");
  },
);
it("claims finite review once, including different proposal names on the same conflict", async () => {
  await service.agent("r", "review", request);
  const count = calls.length;
  await service.agent("r", "again", request);
  expect(calls).toHaveLength(count);
  await expect(
    service.agent("r", "changed", { ...request, proposal: "workspace/case/other.rostrelax" }),
  ).rejects.toThrow("reservation");
});
it("refuses expired budget before running numerical review", async () => {
  const row = records.get(flowId)!;
  row.payload.deadlineUtc = Date.now() / 1000;
  row.digest = teamDigest(row.payload);
  await expect(service.agent("r", "review", request)).rejects.toThrow("allowance");
  expect(execute).not.toHaveBeenCalled();
});
