// Run against the integrated Rakazo checkout with the synthetic Python fixture receipt.
import type { SandboxProvider } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { gatewayStatusReader } from "./codex-gateway-status.mjs";
import { createRostJobWatch } from "./rost-job-watch.js";
import { wakeRoutine } from "./runs/assembly/run-routines.js";

vi.mock("./routines/routine-watch.js", () => ({
  nextRoutineWatchAt: vi.fn(),
  parseRoutineWatch: vi.fn(),
  tickRoutineWatch: vi.fn(() => {
    throw new Error("The owned Rost job must not use an upstream change watch");
  }),
}));

it("preserves one owned candidate and never repeats a consumed watch after the gateway times out", async () => {
  const report = JSON.parse(process.env.ROST_GATEWAY_OWNED_SMOKE ?? "{}");
  expect(report).toMatchObject({
    schema: "rost/gateway-owned-recovery-smoke/v1", synthetic: true,
    gatewayDispatches: 1, newSolverJobs: 0, validationCalls: 1, verifiedWorkbooks: 1,
    editedWorkbookRejected: true, duplicateRecoveryBlocked: true, providerCalled: false,
    approvalGranted: false, deliveryPublished: false,
  });
  expect(report.job.completed).toEqual(report.job.afterTimeout);
  expect(report.job.afterTimeout).toMatchObject({ status: "completed", outcome: "candidate_needs_validation" });
  const scope = { userId: "fixture-owner", spaceId: "fixture-space", botId: "fixture-bot" };
  const thread = { id: "fixture-thread", checkpointGeneration: 0, checkpointBlocked: false, activeBranchId: null };
  const computer = { id: "fixture-computer", userId: scope.userId, spaceId: scope.spaceId,
    kind: "docker", scope: "dedicated", state: "running", providerRef: "fixture" };
  const bot = { id: scope.botId, ...scope, archivedAt: null, computerId: computer.id, computer, thread };
  const due = new Date(999_000);
  const routine = {
    ...scope, id: "fixture-routine", threadId: thread.id, checkpointGeneration: 0,
    crons: ["* * * * *"], timezone: "UTC", active: true, nextRunAt: due as Date | null,
    updatedAt: due, lastRunAt: null, endsAt: null, watch: null,
    prompt: "Validate the existing candidate. Inspect the saved workbook before publishing.",
    jobWatch: {} as { wakeReason?: string; outcome?: string },
  };
  let observed = report.job.before;
  const execute = vi.fn<SandboxProvider["execute"]>(async function* (_computer, command) {
    expect(command.argv.slice(0, 3)).toEqual(["/opt/office-python/bin/python3", "-I", "-c"]);
    expect(command.argv[3]).toContain("Read one private Rost job");
    expect(command.argv[4]).toBe(report.job.out);
    yield { type: "stdout", data: JSON.stringify(observed) };
    yield { type: "exit", code: 0 };
  });
  const createTask = vi.fn(async (_request: { data: { prompt: string } }) => ({ id: "fixture-task" }));
  const createRun = vi.fn(async (_request: { data: { trigger: string } }) => ({ id: "fixture-recovery" }));
  const prisma = {
    space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
    user: { findUnique: vi.fn(async () => ({ deactivatedAt: null })) },
    spaceMember: { findUnique: vi.fn(async () => ({ organizationId: "fixture", member: { role: "owner" } })) },
    teamMemberControl: { findUnique: vi.fn(async () => null) },
    bot: { findUnique: vi.fn(async () => bot), findFirstOrThrow: vi.fn(async () => bot) },
    thread: { findFirst: vi.fn(async () => thread), findUnique: vi.fn(async () => thread),
      findUniqueOrThrow: vi.fn(async () => thread) },
    routine: {
      findUnique: vi.fn(async () => ({ ...routine })),
      updateMany: vi.fn(async ({ where, data }: {
        where: { nextRunAt?: Date | null; updatedAt?: Date }; data: Partial<typeof routine>;
      }) => {
        if (!routine.active || routine.nextRunAt?.getTime() !== where.nextRunAt?.getTime()
            || (where.updatedAt && where.updatedAt !== routine.updatedAt)) return { count: 0 };
        Object.assign(routine, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
    },
    task: { create: createTask },
    run: { create: createRun },
    agentSkill: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 1),
  };
  const enqueue = vi.fn(async () => {});
  const deps = {
    prisma: { ...prisma, $transaction: <T>(handler: (tx: typeof prisma) => Promise<T>) => handler(prisma) },
    sandbox: { execute },
    jobs: { enqueue },
    events: { append: vi.fn(async () => {}) },
  } as unknown as Parameters<typeof wakeRoutine>[0];
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(1_000_000);
    routine.jobWatch = await createRostJobWatch(deps, scope, report.job.out, thread.id, true);
    await wakeRoutine(deps, routine.id, due.toISOString());
    expect(createRun).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    enqueue.mockClear();

    observed = report.job.completed;
    const terminalDue = routine.nextRunAt!;
    vi.setSystemTime(terminalDue.getTime() + 1000);
    await Promise.all([wakeRoutine(deps, routine.id, terminalDue.toISOString()),
      wakeRoutine(deps, routine.id, terminalDue.toISOString())]);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createRun).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(routine.jobWatch).toMatchObject({ wakeReason: "completion", outcome: "candidate_needs_validation" });
    const prompt = createTask.mock.calls[0]![0].data.prompt;
    expect(prompt).toContain('"out":"case/existing-job"');
    expect(prompt).toContain("Never restart, extend, duplicate or change policy");
    expect(prompt).toContain("Completion is not approval or workbook validation");
    expect(prompt).not.toContain("proven_infeasible");
    expect(routine.active).toBe(false);

    const timeout = report.gatewayTimeout;
    const base = "https://gateway-fixture.invalid/v1";
    const fetcher = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/v1/status") return Response.json({}, { headers: { "X-Rost-Inference-Status-Version": "2" } });
      if (path === "/v2/status") return Response.json({ schema: timeout.schema, state: "active",
        requestId: timeout.requestId, phase: "awaiting_event", remainingMs: 120_000 });
      expect(path).toBe("/v2/status/" + timeout.requestId);
      return Response.json(timeout);
    });
    const status = gatewayStatusReader({ base, configuredBase: base, capability: "fixture",
      fetcher, readJson: (response: Response) => response.json(), deadline: () => new AbortController().signal,
      maxRemainingMs: 300_000 });
    expect(await status?.()).toMatchObject({ phase: "waiting_provider", requestId: timeout.requestId });
    expect(await status?.()).toEqual({ phase: "terminal", outcome: "failed", code: "INFERENCE_MODEL_WAIT_EXPIRED" });

    observed = report.job.afterTimeout;
    const reads = execute.mock.calls.length;
    await wakeRoutine(deps, routine.id, terminalDue.toISOString());
    expect(execute.mock.calls.length).toBe(reads);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createRun).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
