import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  PolicyWorkflow,
  policyWorkflowInput,
  policyWorkflowInstruction,
} from "./policy/policy-workflow.js";
import { teamDigest } from "./teams/team-policy.js";

const actor = {
  userId: "u",
  spaceId: "s",
  email: "manager@example.invalid",
  isDeploymentOwner: false,
};
const input = {
  operation: "review",
  baseline: "workspace/case/old.rost",
  baselineWorkingDirectory: "workspace/case",
  policy: "workspace/case/new.rost",
  workingDirectory: "workspace/case",
  reason: "Review the new policy.",
  purpose: "new_policy",
};
const revision = z.looseObject({ id: z.string(), digest: z.string() });
type Hash = { sourceSha256: string };
type Row = {
  id: string;
  userId: string;
  spaceId: string;
  kind: string;
  status: string;
  digest: string;
  expiresAt: Date | null;
  payload: {
    receipt?: unknown;
    review?: { helperDigest?: string; managerRequest?: unknown; reason?: string };
  };
};
type Lookup = {
  id?: string;
  kind?: string;
  userId?: string;
  spaceId?: string;
  status?: string;
  digest?: string;
  expiresAt?: unknown;
};
let db: ReturnType<typeof database>,
  service: PolicyWorkflow,
  snapshot: { candidate: Hash; baseline: Hash; inputs: { sha256: string }[] },
  row: Row | null,
  execute: ReturnType<typeof vi.fn<SandboxProvider["execute"]>>,
  role: string,
  computerId: string,
  diagnosis: { status: string; snapshot: Hash };
function database() {
  return {
    spaceMember: { findUnique: async () => ({ organizationId: "org", member: { role } }) },
    teamMemberControl: { findUnique: async () => null },
    bot: {
      findFirstOrThrow: async ({ where }: { where: Lookup }) => {
        if (where.userId !== "u" || where.spaceId !== "s") throw Error("private");
        return {
          computerId,
          computer: {
            id: computerId,
            kind: "docker",
            state: "running",
            scope: "dedicated",
            providerRef: "container",
            homeKey: "b",
          },
        };
      },
    },
    run: {
      findFirst: vi.fn(
        async ({ where }: { where: { id?: unknown } }): Promise<unknown> =>
          typeof where.id === "string"
            ? {
                threadId: "t",
                branchId: "main",
                checkpointGeneration: 0,
                thread: {
                  activeBranchId: "main",
                  checkpointGeneration: 0,
                  checkpointBlocked: false,
                },
              }
            : null,
      ),
      findUniqueOrThrow: async () => ({
        status: "running",
        trigger: "user",
        userId: "u",
        spaceId: "s",
        botId: "b",
        branchId: "main",
        checkpointGeneration: 0,
        ...sourceMessage,
      }),
    },
    message: {
      findFirst: vi.fn(async () => ({
        id: "approved-message",
        authorUserId: "u",
        clientNonce: "roster-run:c15af216-c1f7-4900-a319-3409daa07891",
      })),
      findFirstOrThrow: vi.fn(async () => ({ id: "m" })),
    },
    routine: { findFirst: async (): Promise<unknown> => null, findMany: async () => [] },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [{ id: "t" }]),
    agentWorkbenchRecord: {
      findFirst: async ({ where }: { where: Lookup }) => (row?.kind === where.kind ? row : null),
      findMany: async ({ where }: { where: Lookup }) =>
        row && row.kind === where.kind && row.kind === "policy_owner_review" ? [row] : [],
      findUnique: async ({ where }: { where: Lookup }) => (row?.id === where.id ? row : null),
      findFirstOrThrow: async ({
        where,
      }: {
        where: Lookup;
      }): Promise<
        Row | { runId?: string; payload: { status: string; snapshot: unknown }; digest: string }
      > => {
        if (
          where.kind === "policy_diagnosis" &&
          where.id === "d".repeat(64) &&
          where.userId === "u" &&
          where.spaceId === "s"
        )
          return {
            runId: "diagnosed",
            payload: structuredClone(diagnosis),
            digest: teamDigest(diagnosis),
          };
        if (!row || where.userId !== row.userId || where.spaceId !== row.spaceId)
          throw Error("private");
        return structuredClone(row);
      },
      create: async ({ data }: { data: Row }) => {
        row = data;
        return row;
      },
      updateMany: async ({ where, data }: { where: Lookup; data: Partial<Row> }) => {
        if (
          !row ||
          row.status !== where.status ||
          (where.digest && row.digest !== where.digest) ||
          (where.expiresAt && row.expiresAt && row.expiresAt <= new Date())
        )
          return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    teamAudit: { create: vi.fn(async () => ({})) },
  };
}
const sourceMessage: { threadId?: string; sourceMessageId?: string } = {
  threadId: "t",
  sourceMessageId: "m",
};
it("authorizes a timed run only against the live exact source receipt for that bot", async () => {
  const { id, digest } = await proposed();
  const request = {
    id,
    digest,
    botId: "b",
    minutes: 10,
    requestId: "c15af216-c1f7-4900-a319-3409daa07891",
  };
  await expect(service.prepareRosterRun(actor, request)).rejects.toThrow(/review/i);
  const pending = await service.prepareRosterRun(actor, {
    ...request,
    approve: { confirmed: true },
  });
  expect(pending.recordApproval).toBeTypeOf("function");
  expect(row?.status).toBe("pending");
  await service.decide(actor, id, digest, "approve");
  db.routine.findFirst = async () => null;
  const queued = {
    ...actor,
    id: "queued-run",
    trigger: "follow_up",
    sourceMessageId: "approved-message",
    botId: "b",
    threadId: "t",
    branchId: "main",
    checkpointGeneration: 0,
    clientNonce: `roster-timed:${id}:${digest}:10:${request.requestId}`,
  } as unknown as Parameters<PolicyWorkflow["verifyQueuedRun"]>[0];
  await expect(service.verifyQueuedRun(queued)).resolves.toBe(true);
  db.message.findFirst.mockResolvedValueOnce({
    id: "correction",
    authorUserId: "u",
    clientNonce: "another",
  });
  await expect(service.verifyQueuedRun(queued)).resolves.toBe(false);
  await expect(service.verifyQueuedRun({ ...queued, sourceMessageId: null })).resolves.toBe(false);
  await expect(
    service.verifyQueuedRun({ ...queued, clientNonce: queued.clientNonce + ":extra" }),
  ).resolves.toBe(false);
  await expect(service.verifyQueuedRun({ ...queued, checkpointGeneration: 1 })).resolves.toBe(
    false,
  );
  db.routine.findFirst = async () => ({ id: "new-watch" });
  await expect(service.verifyQueuedRun(queued)).resolves.toBe(false);
  db.routine.findFirst = async () => null;
  await expect(service.prepareRosterRun(actor, request)).resolves.toMatchObject({
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    computerId,
  });
  await expect(service.prepareRosterRun(actor, { ...request, botId: "other" })).rejects.toThrow();
  await expect(
    service.prepareRosterRun(actor, { ...request, digest: "0".repeat(64) }),
  ).rejects.toThrow();
  snapshot.inputs.push({ sha256: "2".repeat(64) });
  await expect(service.verifyQueuedRun(queued)).resolves.toBe(false);
  await expect(service.prepareRosterRun(actor, request)).rejects.toThrow(/review/i);
});
it("disables the old timer and refuses a timed request after restoring the chat", async () => {
  const { id, digest } = await proposed();
  await service.decide(actor, id, digest, "approve");
  db.run.findFirst.mockResolvedValue({
    threadId: "t",
    branchId: "main",
    checkpointGeneration: 0,
    thread: { activeBranchId: "restored", checkpointGeneration: 1, checkpointBlocked: false },
  });
  expect(await service.get(actor, id)).toMatchObject({ historical: true });
  await expect(
    service.prepareRosterRun(actor, {
      id,
      digest,
      botId: "b",
      minutes: 10,
      requestId: "c15af216-c1f7-4900-a319-3409daa07891",
    }),
  ).rejects.toThrow();
  expect(await service.current(actor, "b", input.policy, input.workingDirectory)).toMatchObject({
    status: "review_required",
  });
});
beforeEach(() => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "owner_review");
  role = "admin";
  computerId = "c";
  row = null;
  snapshot = {
    candidate: { sourceSha256: "a".repeat(64) },
    baseline: { sourceSha256: "b".repeat(64) },
    inputs: [],
  };
  diagnosis = { status: "infeasible", snapshot: structuredClone(snapshot.baseline) };
  db = database();
  const prisma = Object.assign(db, {
    $transaction: <T>(fn: (tx: typeof db) => Promise<T>) => fn(db),
  });
  execute = vi.fn<SandboxProvider["execute"]>(async function* (_ref, request) {
    const payload = JSON.parse(Buffer.from(request.argv[4]!, "base64").toString());
    yield {
      type: "stdout",
      data: JSON.stringify(
        payload.operation === "diagnose"
          ? { status: "indeterminate", solveStarted: false }
          : snapshot,
      ),
    };
    yield { type: "exit", code: 0 };
  });
  service = new PolicyWorkflow({ prisma: prisma as unknown as PrismaClient, sandbox: { execute } });
});
afterEach(() => vi.unstubAllEnvs());

function rejectHelper(message: string, code = 1) {
  execute.mockImplementation(async function* () {
    yield { type: "stdout", data: JSON.stringify({ error: message }) };
    yield { type: "exit", code };
  });
}

it.each([
  [
    "Policy workflow failed; inspect private evidence. No retry was made.",
    "ROST_POLICY_FILE_UNAVAILABLE",
  ],
  ["Rost could not complete the policy check or review.", "ROST_POLICY_CHECK_FAILED"],
  ["Review dependency changed", "ROST_POLICY_FILES_CHANGED"],
])("returns a recoverable source review result for %s", async (message, code) => {
  rejectHelper(message);
  expect(await service.agent("run", "failed-file-review", input)).toMatchObject({
    code,
    error: expect.any(String),
    policyApprovalGranted: false,
    computeAllowanceGranted: false,
    solveStarted: false,
  });
  expect(row).toBeNull();
  expect(execute).toHaveBeenCalledOnce();
});

it("does not classify unknown or interrupted helper failures as a correctable file error", async () => {
  rejectHelper("Rost could not complete the policy check or review.", 124);
  await expect(service.agent("run", "interrupted-review", input)).rejects.toThrow();
  rejectHelper("Unrecognized capture failure");
  await expect(service.agent("run", "unknown-review", input)).rejects.toThrow();
  expect(row).toBeNull();
});

it("reports an approved review with a missing file as unavailable and prevents adoption", async () => {
  const review = await proposed();
  await service.decide(actor, review.id, review.digest, "approve");
  rejectHelper("Policy workflow failed; inspect private evidence. No retry was made.");
  expect(
    await service.agent("run", "status", { operation: "status", id: review.id }),
  ).toMatchObject({
    status: "verification_unavailable",
    receipt: null,
    policyApprovalGranted: false,
    solveStarted: false,
  });
  expect(await service.agent("run", "apply", { operation: "apply", id: review.id })).toMatchObject({
    status: "verification_unavailable",
    adopted: false,
    receipt: null,
    policyApprovalGranted: false,
    solveStarted: false,
  });
  expect(row!.status).toBe("approved");
});

it("does not replace a matching review when its files become unavailable during recheck", async () => {
  const review = await proposed();
  const saved = structuredClone(row);
  const captureOnce = execute.getMockImplementation()!;
  rejectHelper("Working directory is unavailable");
  execute.mockImplementationOnce(captureOnce);
  expect(await service.agent("run", "second-review", input)).toMatchObject({
    id: review.id,
    status: "verification_unavailable",
    policyApprovalGranted: false,
    solveStarted: false,
  });
  expect(row).toEqual(saved);
});

it.each(["review", "amendment_review"])(
  "returns a recoverable result when %s uses the baseline as its candidate",
  async (operation) => {
    execute.mockImplementation(async function* () {
      yield {
        type: "stdout",
        data: JSON.stringify({
          error: "Keep the baseline unchanged; prepare a separate candidate file",
        }),
      };
      yield { type: "exit", code: 1 };
    });
    const { purpose, ...paths } = input;
    const request = {
      ...paths,
      operation,
      policy: input.baseline,
      ...(operation === "review"
        ? { purpose }
        : { changes: [{ ruleId: "quota", personId: "staff", action: "exclude" }] }),
    };
    const result = await service.agent("run", "bad-review", request);
    expect(result).toMatchObject({
      status: "candidate_required",
      error: expect.stringContaining("separate"),
      action: expect.stringContaining("policy_workflow current"),
      policyApprovalGranted: false,
      computeAllowanceGranted: false,
      solveStarted: false,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(row).toBeNull();
  },
);

it("manager chat starts no approval workflow for an ordinary unchanged-policy run", async () => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  expect(
    await service.agent("run", "current", {
      operation: "current",
      policy: input.policy,
      workingDirectory: input.workingDirectory,
    }),
  ).toMatchObject({
    status: "not_required",
    separateApprovalRequired: false,
    policyApprovalGranted: false,
    computeAllowanceGranted: false,
    solveStarted: false,
  });
  expect(execute).not.toHaveBeenCalled();
  expect(row).toBeNull();
  expect(policyWorkflowInstruction()).toContain("Do not create approval cards");
});
it("records manager-message-bound source checks without inventing approval and adopts exact revisions", async () => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  const result = revision.parse(await service.agent("run", "check", input));
  expect(result).toMatchObject({
    status: "checked",
    separateApprovalRequired: false,
    policyApprovalGranted: false,
    backgroundSupported: true,
  });
  expect(row!.payload.receipt).toBeUndefined();
  expect(row!.payload.review?.managerRequest).toMatchObject({
    subject: "u",
    messageId: "m",
    runId: "run",
  });
  expect(db.message.findFirstOrThrow).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: "m",
        threadId: "t",
        role: "user",
        thread: { userId: "u", spaceId: "s", botId: "b" },
      },
    }),
  );
  expect(await service.agent("later", "reuse", input)).toMatchObject({
    id: result.id,
    status: "checked",
    reusedReview: true,
    reusedApproval: false,
  });
  expect(
    await service.agent("later", "apply", { operation: "apply", id: result.id }),
  ).toMatchObject({ adopted: true, policyApprovalGranted: false, solveStarted: false });
  await expect(service.decide(actor, result.id!, result.digest!, "approve")).rejects.toThrow(
    "disabled",
  );
  snapshot.candidate.sourceSha256 = "c".repeat(64);
  expect(
    await service.agent("later", "changed", { operation: "apply", id: result.id }),
  ).toMatchObject({
    status: "stale",
    adopted: false,
    policyApprovalGranted: false,
    solveStarted: false,
  });
});
it("supports selected person changes in chat without an extra approval or diagnosis gate", async () => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  const { purpose, ...paths } = input;
  const response = await service.agent("run", "change", {
    ...paths,
    operation: "amendment_review",
    changes: [{ ruleId: "quota", personId: "Scott", action: "exclude" }],
  });
  const result = revision.parse(response);
  expect(result).toMatchObject({
    status: "checked",
    policyApprovalGranted: false,
    backgroundSupported: true,
  });
  expect(
    JSON.parse(Buffer.from(execute.mock.calls[0]![1].argv[4]!, "base64").toString()).operation,
  ).toBe("capture_amendment");
  expect((await service.get(actor, result.id!)).approvalMode).toBe("manager_chat");
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "owner_review");
  expect(await service.status(actor, result.id!)).toMatchObject({
    status: "review_required",
    policyApprovalGranted: false,
  });
  await expect(
    service.agent("run", "apply", { operation: "apply", id: result.id }),
  ).rejects.toThrow();
});
it("manager chat still requires a private manager and a direct owned message for revisions", async () => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  role = "member";
  await expect(service.agent("run", "blocked", input)).rejects.toThrow("manager");
  role = "admin";
  db.run.findUniqueOrThrow = async () => ({
    status: "running",
    trigger: "routine",
    userId: "u",
    spaceId: "s",
    botId: "b",
    branchId: "main",
    checkpointGeneration: 0,
  });
  await expect(service.agent("run", "routine", input)).rejects.toThrow("direct");
  db.run.findUniqueOrThrow = async () => ({
    status: "running",
    trigger: "user",
    userId: "u",
    spaceId: "s",
    botId: "b",
    branchId: "main",
    checkpointGeneration: 0,
  });
  await expect(service.agent("run", "no-message", input)).rejects.toThrow("message");
  expect(row).toBeNull();
});
it.each(["rules", "job"] as const)(
  "discards an approval when a restore interrupts the %s check",
  async (read) => {
    ruleSnapshots();
    Object.assign(snapshot.candidate, {
      policy: input.policy,
      workingDirectory: input.workingDirectory,
    });
    const { id, digest } = await proposed();
    await service.decide(actor, id, digest, "approve");
    const restore = () => db.run.findFirst.mockResolvedValue(null);
    db.agentWorkbenchRecord.findMany = async () => {
      restore();
      return [];
    };
    db.routine.findFirst = async () => {
      restore();
      return null;
    };
    const result = await service.agent(
      "run",
      "after-restore",
      read === "rules"
        ? { operation: "apply", id }
        : { operation: "status", id, jobOut: "case/job" },
    );
    expect(result).toMatchObject({
      status: "stale",
      policyApprovalGranted: false,
      backgroundSupported: false,
      solveStarted: false,
    });
    expect(result).not.toHaveProperty("receipt");
    expect(result).not.toHaveProperty("revisionEvidence");
  },
);
it("returns a rejected decision to a late tool call without another approval request", async () => {
  const { id, digest } = await proposed();
  await service.decide(actor, id, digest, "reject");
  execute.mockClear();
  expect(await service.agent("run", "after-rejection", { operation: "apply", id })).toMatchObject({
    status: "rejected",
    adopted: false,
    policyApprovalGranted: false,
    solveStarted: false,
  });
  expect(execute).not.toHaveBeenCalled();
});
it("reuses a source approval across turns without another card or password", async () => {
  const review = await proposed();
  await service.decide(actor, review.id, review.digest, "approve");
  expect(row!.expiresAt).toBeNull();
  const later = await service.agent("later-run", "new-review", input);
  expect(later).toMatchObject({
    id: review.id,
    status: "approved",
    reusedApproval: true,
    backgroundSupported: true,
  });
  expect(
    await service.agent("later-run", "current", {
      operation: "current",
      policy: input.policy,
      workingDirectory: input.workingDirectory,
    }),
  ).toMatchObject({ id: review.id, status: "approved", reusedApproval: true });
  expect(
    await service.agent("later-run", "apply", { operation: "apply", id: review.id }),
  ).toMatchObject({
    adopted: true,
    backgroundSupported: true,
    solveStarted: false,
    computeAllowanceGranted: false,
  });
  expect(db.teamAudit.create).toHaveBeenCalledTimes(1);
});
it("does not reuse another thread's current policy or supersede it from a stale turn", async () => {
  const review = await proposed();
  await service.decide(actor, review.id, review.digest, "approve");
  const original = db.run.findUniqueOrThrow;
  db.run.findUniqueOrThrow = async () => ({ ...(await original()), threadId: "elsewhere" });
  for (const args of [
    { operation: "current", policy: input.policy, workingDirectory: input.workingDirectory },
    input,
  ]) {
    expect(await service.agent("another", "same", args)).toMatchObject({
      status: "stale",
      policyApprovalGranted: false,
      solveStarted: false,
    });
    expect(row!.id).toBe(review.id);
  }
});
it("uses explicit person-amendment review, never disguises it as correction", async () => {
  const { purpose, ...paths } = input;
  const request = {
    ...paths,
    operation: "amendment_review",
    diagnosisId: "d".repeat(64),
    changes: [{ ruleId: "quota", personId: "Scott", action: "exclude" }],
  };
  expect(policyWorkflowInput.safeParse(request).success).toBe(true);
  const review = revision
    .pick({ id: true })
    .parse(await service.agent("run", "amendment", request));
  expect(row!.payload.review).toMatchObject({ kind: "amendment", purpose: "person_amendment" });
  expect(
    JSON.parse(Buffer.from(execute.mock.calls[0]![1].argv[4]!, "base64").toString()).operation,
  ).toBe("capture_amendment");
  await expect(
    service.agent("run", "before-approval", { operation: "apply", id: review.id }),
  ).rejects.toThrow("decision");
  const visible = await service.get(actor, review.id!);
  await service.decide(actor, visible.id, visible.digest, "approve");
  expect(await service.agent("r2", "reuse", request)).toMatchObject({
    id: review.id,
    reusedApproval: true,
  });
  snapshot.candidate.sourceSha256 = "e".repeat(64);
  expect(
    await service.agent("r2", "changed", {
      operation: "current",
      policy: input.policy,
      workingDirectory: input.workingDirectory,
    }),
  ).toMatchObject({ status: "stale", policyApprovalGranted: false });
});
it("does not turn a technical approval-check failure into another approval demand", async () => {
  const review = await proposed();
  await service.decide(actor, review.id, review.digest, "approve");
  execute.mockImplementation(async function* () {
    yield await Promise.reject(new Error("runtime unavailable"));
  });
  expect(
    await service.agent("later", "current", {
      operation: "current",
      policy: input.policy,
      workingDirectory: input.workingDirectory,
    }),
  ).toMatchObject({
    status: "verification_unavailable",
    policyApprovalGranted: false,
    solveStarted: false,
  });
});
it.each([false, true])(
  "reuses an identical pending amendment (prior helper: %s)",
  async (prior) => {
    const { purpose, ...paths } = input;
    const request = {
      ...paths,
      operation: "amendment_review",
      diagnosisId: "d".repeat(64),
      changes: [{ ruleId: "quota", personId: "Scott", action: "quota", value: 3 }],
    };
    const first = revision.pick({ id: true }).parse(await service.agent("r", "first", request));
    if (prior) usePriorHelper("amendment");
    expect(await service.agent("r2", "second", request)).toMatchObject({
      id: first.id,
      status: "pending",
      reusedReview: true,
      policyApprovalGranted: false,
    });
  },
);
it("rejects an unbound or substituted amendment baseline", async () => {
  const { purpose, ...paths } = input;
  const request = {
    ...paths,
    operation: "amendment_review",
    changes: [{ ruleId: "quota", personId: "Scott", action: "exclude" }],
  };
  await expect(service.agent("r", "unbound", request)).rejects.toThrow("baseline");
  diagnosis.snapshot.sourceSha256 = "e".repeat(64);
  await expect(
    service.agent("r", "substituted", { ...request, diagnosisId: "d".repeat(64) }),
  ).rejects.toThrow("baseline");
});
it("accepts the exact approved baseline without demanding a new diagnosis", async () => {
  const initial = await proposed();
  await service.decide(actor, initial.id, initial.digest, "approve");
  const sourceSnapshot = structuredClone(snapshot);
  const next = {
    baseline: sourceSnapshot.candidate,
    candidate: { sourceSha256: "c".repeat(64) },
    inputs: [],
  };
  execute.mockImplementation(async function* (_ref, request) {
    const capture = JSON.parse(Buffer.from(request.argv[4]!, "base64").toString());
    yield {
      type: "stdout",
      data: JSON.stringify(capture.operation === "capture_amendment" ? next : sourceSnapshot),
    };
    yield { type: "exit", code: 0 };
  });
  expect(
    await service.agent("r2", "amend", {
      operation: "amendment_review",
      baseline: input.policy,
      baselineWorkingDirectory: input.workingDirectory,
      policy: "workspace/case/revised.rost",
      workingDirectory: input.workingDirectory,
      reason: "Selected person change",
      changes: [{ ruleId: "quota", personId: "Scott", action: "exclude" }],
    }),
  ).toMatchObject({ status: "pending", policyApprovalGranted: false });
});
async function proposed() {
  await service.agent("run", "effect", input);
  return service.get(actor, row!.id);
}
it("requires exact review fields and refuses model-supplied approval", () => {
  expect(policyWorkflowInput.safeParse({ operation: "approve" }).success).toBe(false);
  expect(policyWorkflowInput.safeParse({ ...input, password: "secret" }).success).toBe(false);
  for (const value of [
    "../policy.rost",
    "/home/rakazo/workspace/a.rost",
    "workspace/a/../b",
    "workspace//a",
  ])
    expect(policyWorkflowInput.safeParse({ ...input, policy: value }).success).toBe(false);
});
it("pins a review and records independent manager identity without changing policy or solving", async () => {
  const review = await proposed();
  expect(review.status).toBe("pending");
  const receipt = await service.decide(actor, review.id, review.digest, "approve");
  expect(receipt).toMatchObject({
    status: "approved",
    policyApprovalGranted: true,
    contractApprovalGranted: false,
    relaxationAuthorityGranted: false,
    computeAllowanceGranted: false,
    solveStarted: false,
  });
  expect(receipt.receipt).toMatchObject({ subject: "u", author: "agent:b:run" });
  expect(db.teamAudit.create).toHaveBeenCalledTimes(1);
  await service.decide(actor, review.id, review.digest, "approve");
  expect(db.teamAudit.create).toHaveBeenCalledTimes(1);
});
it.each(["source", "input", "computer"])("invalidates approval on %s drift", async (kind) => {
  const review = await proposed();
  await service.decide(actor, review.id, review.digest, "approve");
  if (kind === "source") snapshot.candidate.sourceSha256 = "c".repeat(64);
  if (kind === "input") snapshot.inputs.push({ sha256: "d".repeat(64) });
  if (kind === "computer") computerId = "replacement";
  expect(await service.status(actor, review.id)).toMatchObject({
    status: "stale",
    policyApprovalGranted: false,
  });
});
it("rejects nonmanagers, wrong users/spaces, tampering and stale decisions", async () => {
  const review = await proposed();
  await expect(service.get({ ...actor, userId: "other" }, review.id)).rejects.toThrow();
  await expect(service.get({ ...actor, spaceId: "other" }, review.id)).rejects.toThrow();
  await expect(service.decide(actor, review.id, "0".repeat(64), "approve")).rejects.toThrow();
  role = "member";
  await expect(service.decide(actor, review.id, review.digest, "approve")).rejects.toThrow(
    "manager",
  );
  role = "admin";
  row!.payload.review!.reason = "tampered";
  await expect(service.get(actor, review.id)).rejects.toThrow("identity");
});
function usePriorHelper(kind: "source" | "amendment") {
  row!.payload.review!.helperDigest =
    kind === "source"
      ? "c6e0d3db3681d5137604b5a5cc42471a6428966b9315b37b9a5b472f46202bf7"
      : "233ec3a610c64eacbc2637665213e31d12ae5e3f89caaba6f7bb483f522625c5";
  row!.digest = teamDigest(row!.payload.review);
}

it.each(["approve", "reject"] as const)(
  "preserves %s across the diagnosis-only upgrade",
  async (choice) => {
    const review = await proposed();
    usePriorHelper("source");
    const digest = row!.digest;
    await service.decide(actor, review.id, digest, choice);
    const approved = choice === "approve";
    expect(await service.agent("later", "same", input)).toMatchObject({
      id: review.id,
      status: approved ? "approved" : "rejected",
      policyApprovalGranted: approved,
      reusedReview: true,
    });
    expect(row!.digest).toBe(digest);
    snapshot.inputs.push({ sha256: "e".repeat(64) });
    expect(await service.status(actor, review.id)).toMatchObject({ policyApprovalGranted: false });
  },
);
it("does not accept an amendment helper for a regular review across upgrades", async () => {
  const review = await proposed();
  usePriorHelper("amendment");
  await expect(service.status(actor, review.id)).rejects.toThrow("version changed");
});
it("shows an old approval as history without reviving its authority", async () => {
  const review = await proposed();
  await service.decide(actor, review.id, review.digest, "approve");
  row!.payload.review!.helperDigest = "f".repeat(64);
  row!.digest = teamDigest(row!.payload.review);
  execute.mockClear();
  const historical = await service.get(actor, review.id);
  expect(historical).toMatchObject({
    historical: true,
    status: "historical",
    recordedStatus: "approved",
    policyApprovalGranted: false,
    solveStarted: false,
  });
  expect(historical).not.toHaveProperty("review");
  expect(historical).not.toHaveProperty("receipt");
  await expect(service.get({ ...actor, spaceId: "other" }, review.id)).rejects.toThrow();
  await expect(service.status(actor, review.id)).rejects.toThrow("version changed");
  await expect(service.decide(actor, review.id, historical.digest, "approve")).rejects.toThrow(
    "version changed",
  );
  expect(execute).not.toHaveBeenCalled();
  expect(db.teamAudit.create).toHaveBeenCalledTimes(1);
});
it("expires and never treats rejection as approval", async () => {
  const review = await proposed();
  expect(await service.decide(actor, review.id, review.digest, "reject")).toMatchObject({
    status: "rejected",
    policyApprovalGranted: false,
  });
  await expect(service.decide(actor, review.id, review.digest, "approve")).rejects.toThrow();
  row!.status = "pending";
  row!.expiresAt = new Date(0);
  await expect(service.decide(actor, review.id, review.digest, "approve")).rejects.toThrow(
    "expired",
  );
});
it("allows only explicit finite diagnosis in direct turns; never offers solve", async () => {
  for (const seconds of [0, 301, Infinity, -1, 1.5])
    expect(
      policyWorkflowInput.safeParse({
        operation: "diagnose",
        policy: input.policy,
        workingDirectory: input.workingDirectory,
        seconds,
      }).success,
    ).toBe(false);
  expect(
    await service.agent("run", "diagnose", {
      operation: "diagnose",
      policy: input.policy,
      workingDirectory: input.workingDirectory,
      seconds: 30,
    }),
  ).toMatchObject({ status: "indeterminate", solveStarted: false });
  db.run.findUniqueOrThrow = async () => ({
    status: "running",
    trigger: "routine",
    userId: "u",
    spaceId: "s",
    botId: "b",
    branchId: "main",
    checkpointGeneration: 0,
  });
  await expect(service.agent("run", "another", input)).rejects.toThrow("direct");
});
it("returns evidence without selecting a strategy even when repair_options is empty", async () => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  execute.mockImplementation(async function* () {
    yield {
      type: "stdout",
      data: JSON.stringify({
        status: "infeasible",
        action: "Legacy ledger-only advice",
        repair_options: [],
        evidencePath: "workspace/d/diagnosis.json",
        snapshot: {},
      }),
    };
    yield { type: "exit", code: 0 };
  });
  const request = {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  };
  const result = await service.agent("run", "round", request);
  expect(result).toMatchObject({
    status: "infeasible",
    repair_options: [],
    evidencePath: "workspace/d/diagnosis.json",
  });
  expect(result).not.toHaveProperty("continuation");
  expect(result).toMatchObject({
    action: expect.stringContaining("grants no policy or compute authority"),
  });
  const replay = await service.agent("run", "round", request);
  expect(replay).toMatchObject({
    status: "completed",
    diagnosisStatus: "infeasible",
    evidencePath: "workspace/d/diagnosis.json",
  });
  expect(execute).toHaveBeenCalledTimes(1);
});
it("exposes read-only conflict recovery without letting the model supply identity or authority", async () => {
  expect(policyWorkflowInput.safeParse({ operation: "conflict_status" }).success).toBe(true);
  expect(
    policyWorkflowInput.safeParse({ operation: "conflict_status", botId: "foreign" }).success,
  ).toBe(false);
  db.routine.findFirst = vi.fn(async () => null);
  expect(await service.agent("run", "resume", { operation: "conflict_status" })).toMatchObject({
    status: "no_current_conflict",
    solveStarted: false,
  });
  expect(execute).not.toHaveBeenCalled();
  role = "member";
  await expect(service.agent("run", "member", { operation: "conflict_status" })).rejects.toThrow(
    "manager",
  );
});
it("does not inject repair strategy in either authority mode", () => {
  expect(policyWorkflowInstruction()).toContain("owner_review");
  expect(policyWorkflowInstruction()).toContain("purpose rule_change");
  expect(policyWorkflowInstruction()).not.toMatch(/IIS\/MUS|iterative repair|minimum-cost/);
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  const guidance = policyWorkflowInstruction();
  expect(guidance).toMatch(/never invent approval receipts/i);
  expect(guidance).not.toMatch(/IIS\/MUS|iterative repair|minimum-cost/);
});

function ruleSnapshots() {
  const prefix = "Policy\n    Format: rost.structured-cnl/2026-10-26.1\n\n";
  const soft = (id: string, n: number) =>
    `Rule ${id} [soft]\n    Require: at least ${n}\n    Priority: high\n\n`;
  Object.assign(snapshot.baseline, {
    compilerSha256: "c".repeat(64),
    inputs: [],
    dependencies: [],
    cnlAssurance: "structured_complete",
    cnl: prefix + soft("omit", 1) + soft("change", 2),
  });
  Object.assign(snapshot.candidate, {
    compilerSha256: "c".repeat(64),
    inputs: [],
    dependencies: [],
    cnlAssurance: "structured_complete",
    cnl: prefix + soft("add", 1) + soft("change", 3),
  });
}

const multiEdit = { ...input, purpose: "rule_change", ruleIds: ["omit", "add", "change"] };
it.each(["horizon", "duty", "objective", "import", "compiler"])(
  "rejects an unlisted %s change in a rule-only revision",
  async (kind) => {
    ruleSnapshots();
    const next = snapshot.candidate as Hash & { cnl: string };
    if (kind === "horizon") next.cnl = next.cnl.replace("\n\n", "\n    Horizon: one extra day\n\n");
    if (kind === "duty") next.cnl += "Definition Late\n    Hours: 09:00 to 21:00\n\n";
    if (kind === "objective") next.cnl += "Objective\n    Minimize: cost\n\n";
    if (kind === "import")
      Object.assign(next, {
        inputs: [{ path: "workspace/case/staff.csv", sha256: "d".repeat(64) }],
      });
    if (kind === "compiler") Object.assign(next, { compilerSha256: "d".repeat(64) });
    expect(await service.agent("run", "mixed", multiEdit)).toMatchObject({
      status: "revision_required",
      solveStarted: false,
    });
    expect(row).toBeNull();
  },
);
it("does not reuse the same tool effect for a different draft or rule set", async () => {
  ruleSnapshots();
  await service.agent("run", "same", multiEdit);
  for (const change of [{ policy: "workspace/case/third.rost" }, { ruleIds: ["add"] }]) {
    expect(await service.agent("run", "same", { ...multiEdit, ...change })).toMatchObject({
      status: "revision_required",
    });
  }
});
it("requires two distinct executable sources for rule edits", async () => {
  for (const policy of ["workspace/rules/standing.md", input.baseline]) {
    expect(await service.agent("run", "notes", { ...multiEdit, policy })).toMatchObject({
      fields: ["policy"],
    });
  }
  expect(row).toBeNull();
});
it("keeps timing advisory and derives before/after facts from the checked publication", async () => {
  ruleSnapshots();
  const proposed = await service.agent("run", "multi", { ...multiEdit, suggestedMinutes: 12 });
  expect(proposed).toMatchObject({
    status: "pending",
    solveStarted: false,
    policyApprovalGranted: false,
  });
  const view = await service.get(actor, row!.id);
  expect(view).toMatchObject({
    status: "pending",
    solveStarted: false,
    review: { suggestedMinutes: 12 },
    ruleChanges: [
      { id: "add", before: null, after: { required: false } },
      {
        id: "change",
        before: { text: expect.stringContaining("at least 2") },
        after: { text: expect.stringContaining("at least 3") },
      },
      { id: "omit", before: { required: false }, after: null },
    ],
  });
  expect(await service.agent("run", "multi", { ...multiEdit, suggestedMinutes: 60 })).toMatchObject(
    { reusedReview: true },
  );
  expect(await service.get(actor, row!.id)).toMatchObject({
    review: { suggestedMinutes: 12 },
    status: "pending",
  });
});
it("does not count a task as covered if the manager rejects it during the month check", async () => {
  ruleSnapshots();
  await service.agent("run", "multi", multiEdit);
  const run = { ...(await db.run.findUniqueOrThrow()), id: "run" } as Parameters<
    PolicyWorkflow["turnStatus"]
  >[0];
  const getBot = db.bot.findFirstOrThrow;
  db.bot.findFirstOrThrow = async (options) => ({ ...(await getBot(options)), profile: "roster" });
  execute.mockImplementation(async function* (_, request) {
    const { operation } = JSON.parse(Buffer.from(request.argv[4]!, "base64").toString());
    const month = operation === "capture_roster_month";
    if (month) row!.status = "rejected";
    yield { type: "stdout", data: JSON.stringify(month ? { month: "2027-01" } : snapshot) };
    yield { type: "exit", code: 0 };
  });
  expect(await service.ruleTaskEvidence(run, row!.id, multiEdit.ruleIds)).toBeUndefined();
  expect(row!.status).toBe("rejected");
});
it("binds the final turn status to the requested draft, baseline, owner and rule list", async () => {
  ruleSnapshots();
  await service.agent("run", "multi", multiEdit);
  const id = row!.id;
  const run = (await db.run.findUniqueOrThrow()) as Parameters<PolicyWorkflow["turnStatus"]>[0];
  const { baseline, baselineWorkingDirectory, policy, workingDirectory, ruleIds } = multiEdit;
  const expected = {
    id,
    ruleIds,
    capture: {
      operation: "capture" as const,
      baseline,
      baselineWorkingDirectory,
      policy,
      workingDirectory,
    },
  };
  expect(await service.turnStatus(run, id, undefined, expected)).toMatchObject({
    status: "pending",
  });
  for (const other of [{ threadId: "other" }, { branchId: "other" }, { checkpointGeneration: 1 }]) {
    expect(await service.turnStatus({ ...run, ...other }, id, undefined, expected)).toMatchObject({
      status: "stale",
      policyApprovalGranted: false,
      solveStarted: false,
    });
  }
  for (const delta of [
    { policy: "workspace/case/v3.rost" },
    { baseline: "workspace/case/other.rost" },
    { workingDirectory: "workspace/other" },
  ]) {
    expect(
      await service.turnStatus(run, id, undefined, {
        ...expected,
        capture: { ...expected.capture, ...delta },
      }),
    ).toMatchObject({ status: "stale" });
  }
  expect(
    await service.turnStatus(run, id, undefined, { ...expected, ruleIds: ["other"] }),
  ).toMatchObject({ status: "stale" });
  await expect(
    service.turnStatus({ ...run, botId: "other" }, id, undefined, expected),
  ).rejects.toThrow("Exact owned policy");
});
it("checks a complete add, remove and edit in one review, without a diagnosis or compute", async () => {
  ruleSnapshots();
  const result = await service.agent("run", "multi", multiEdit);
  expect(result).toMatchObject({
    status: "pending",
    ruleIds: ["add", "change", "omit"],
    solveStarted: false,
  });
  expect(await service.status(actor, row!.id)).toMatchObject({
    status: "pending",
    policyApprovalGranted: false,
    ruleIds: ["add", "change", "omit"],
  });
  snapshot.candidate.sourceSha256 = "f".repeat(64);
  expect(await service.status(actor, row!.id)).toMatchObject({ status: "stale" });
});
it("requires an exact list, not a partial change, notes or a renamed copy", async () => {
  ruleSnapshots();
  expect(await service.agent("run", "partial", { ...multiEdit, ruleIds: ["add"] })).toMatchObject({
    status: "revision_required",
  });
  snapshot.candidate = { ...snapshot.baseline, sourceSha256: "e".repeat(64) };
  expect(await service.agent("run", "notes", multiEdit)).toMatchObject({
    status: "revision_required",
  });
  expect(row).toBeNull();
});
it("does not grant approval or new time for a manager-chat rule change", async () => {
  vi.stubEnv("ROST_POLICY_REVIEW_MODE", "manager_chat");
  ruleSnapshots();
  expect(await service.agent("run", "multi", multiEdit)).toMatchObject({
    status: "checked",
    policyApprovalGranted: false,
    computeAllowanceGranted: false,
    solveStarted: false,
  });
});
it("refuses a correction without native diagnosis, or with unrelated static evidence", async () => {
  await expect(
    service.agent("run", "effect", { ...input, purpose: "model_correction" }),
  ).rejects.toThrow("diagnosis");
  db.agentWorkbenchRecord.findFirstOrThrow = async () => ({
    payload: { status: "indeterminate", snapshot: {} },
    digest: "wrong",
  });
  await expect(
    service.agent("run", "effect", {
      ...input,
      purpose: "model_correction",
      diagnosisId: "d".repeat(64),
    }),
  ).rejects.toThrow("baseline");
});
it("recovers a failed diagnosis without repeating it or returning internal request data", async () => {
  rejectHelper("Synthetic diagnostic failure");
  const args = {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  };
  expect(await service.agent("run", "failed", args)).toMatchObject({ status: "failed" });
  const replay = await service.agent("run", "failed", args);
  expect(replay).toMatchObject({ status: "failed", solveStarted: false });
  expect(replay).not.toHaveProperty("request");
  expect(execute).toHaveBeenCalledTimes(1);
});
it("does not repeat or report a failed legacy process as a conflict on replay", async () => {
  const args = {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  };
  await service.agent("run", "prior", args);
  Object.assign(row!.payload, { status: "infeasible", exitCode: 1 });
  row!.digest = teamDigest(row!.payload);
  expect(await service.agent("run", "prior", args)).toMatchObject({
    diagnosisStatus: "diagnosis_indeterminate",
    solveStarted: false,
  });
  expect(execute).toHaveBeenCalledTimes(1);
});
it("does not replay one policy's diagnosis for another policy or allowance", async () => {
  const args = {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  };
  await service.agent("run", "same", args);
  for (const changed of [{ policy: "workspace/case/other.rost" }, { seconds: 31 }])
    await expect(service.agent("run", "same", { ...args, ...changed })).rejects.toThrow("identity");
  expect(execute).toHaveBeenCalledTimes(1);
});
it("does not claim numerical work on an inactive checkpoint", async () => {
  db.run.findFirst.mockResolvedValueOnce(null);
  await expect(
    service.agent("run", "restore", {
      operation: "diagnose",
      policy: input.policy,
      workingDirectory: input.workingDirectory,
      seconds: 30,
    }),
  ).rejects.toThrow("checkpoint");
  expect(execute).not.toHaveBeenCalled();
  expect(row).toBeNull();
});
it("does not return infeasibility when the checkpoint changes during diagnosis", async () => {
  execute.mockImplementation(async function* () {
    db.run.findFirst.mockResolvedValueOnce(null);
    yield { type: "stdout", data: JSON.stringify({ status: "infeasible", snapshot: {} }) };
    yield { type: "exit", code: 0 };
  });
  const result = await service.agent("run", "restore", {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  });
  expect(result).toMatchObject({ status: "stale", solveStarted: false });
  expect(row?.status).not.toBe("completed");
});
it.each(["running", "failed"])("keeps a legacy %s claim spent after reconnect", async (status) => {
  const request = {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  };
  await service.agent("run", "legacy", request);
  Object.assign(row!, { status, payload: { request }, digest: teamDigest(request) });
  const result = await service.agent("run", "legacy", request);
  expect(result).toMatchObject({ status, solveStarted: false });
  expect(result).not.toHaveProperty("request");
  await expect(service.agent("run", "legacy", { ...request, seconds: 60 })).rejects.toThrow(
    "identity",
  );
  expect(execute).toHaveBeenCalledTimes(1);
});

it("does not rerun a claimed diagnosis after a lost response", async () => {
  const request = {
    operation: "diagnose",
    policy: input.policy,
    workingDirectory: input.workingDirectory,
    seconds: 30,
  };
  await service.agent("run", "effect", request);
  const count = execute.mock.calls.length;
  await service.agent("run", "effect", request);
  expect(execute.mock.calls.length).toBe(count);
});
it.each([{ exitCode: 1 }, { exitCode: null }, { policyModelStatus: "unknown" }])(
  "rejects contradictory saved diagnosis evidence %o",
  async (invalid) => {
    Object.assign(diagnosis, invalid);
    const { purpose, ...paths } = input;
    for (const action of [
      { operation: "review", purpose: "model_correction" },
      {
        operation: "amendment_review",
        changes: [{ ruleId: "quota", personId: "Scott", action: "exclude" }],
      },
    ]) {
      await expect(
        service.agent("run", "conflict", { ...paths, ...action, diagnosisId: "d".repeat(64) }),
      ).rejects.toThrow("baseline");
      expect(row).toBeNull();
    }
  },
);
it("does not replay a correction against a different diagnosis on the same effect", async () => {
  const args = { ...input, purpose: "model_correction", diagnosisId: "d".repeat(64) };
  await service.agent("run", "correction", args);
  expect(
    await service.agent("run", "correction", { ...args, diagnosisId: "f".repeat(64) }),
  ).toMatchObject({
    status: "revision_required",
    policyApprovalGranted: false,
    solveStarted: false,
  });
});
it("does not turn a matching diagnosis from an inactive checkpoint into a correction", async () => {
  db.run.findFirst.mockResolvedValueOnce(null);
  await expect(
    service.agent("run", "restored", {
      ...input,
      purpose: "model_correction",
      diagnosisId: "d".repeat(64),
    }),
  ).rejects.toThrow("checkpoint branch");
  expect(row).toBeNull();
});
it("binds a correction to exact native diagnosis evidence, not a different baseline", async () => {
  const evidence = { status: "infeasible", snapshot: structuredClone(snapshot.baseline) };
  db.agentWorkbenchRecord.findFirstOrThrow = async () => ({
    runId: "diagnosed",
    payload: evidence,
    digest: teamDigest(evidence),
  });
  const result = await service.agent("run", "correction", {
    ...input,
    purpose: "model_correction",
    diagnosisId: "d".repeat(64),
  });
  expect(result).toMatchObject({
    status: "pending",
    policyApprovalGranted: false,
    solveStarted: false,
  });
  row = null;
  snapshot.baseline.sourceSha256 = "e".repeat(64);
  await expect(
    service.agent("run", "changed", {
      ...input,
      purpose: "model_correction",
      diagnosisId: "d".repeat(64),
    }),
  ).rejects.toThrow("baseline");
});
