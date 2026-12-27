import { createHash, randomUUID } from "node:crypto";
import type { AutoReviewProvider, SandboxProvider } from "@rakazo/adapter-kit";
import { rosterActionToolName } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  runAsSystem,
  runAsTenant,
  saveAutoReviewPreference,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { wakeRoutine } from "../runs/assembly/run-routines.js";
import { createRunExecutor } from "../runs/executor/executor.js";
import { launchOwnedCardRerun } from "../runs/executor/owned-roster-card-worker.js";
import {
  continueRosterDelivery,
  deliverOwnedRoster,
  ownedDraftDeliveryRoute,
} from "../runs/executor/roster-delivery-worker.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { reviewBoundRosterAction } from "../runs/tools/run-tool-review.js";
import { fileTools } from "../runs/tools/run-tools-files.js";
import { managedToolHandlers, managedTools } from "../runs/tools/run-tools-managed.js";
import { delegatedRosterToolAvailable } from "../runs/tools/run-tools-roster.js";
import { createJobReconciler } from "../runs/wakeups/job-reconciler.js";
import {
  cancelScheduleFromTool,
  createScheduleFromTool,
  scheduleOwnedRosterWatch,
} from "../schedule-tools.js";
import { teamDigest } from "../teams/team-policy.js";
import { PolicyWorkflow } from "./policy-workflow.js";
import { helperDigest } from "./policy-workflow-helpers.js";
import { queueRosterCard, RosterRulesPendingError } from "./roster-card-queue.js";
import type { RosterDraftVerifier } from "./roster-delivery.js";
import {
  getRosterDeliveryOffer,
  getRosterDeliveryRetirement,
  resumeRosterDelivery,
  retireRosterDelivery,
} from "./roster-delivery-resume.js";
import {
  launchReviewedRerun,
  readNativeRosterRequest,
  readOwnedRosterProgress,
  reconcileRosterLaunch,
} from "./roster-launch.js";
import { rosterLaunchSlotOccupied } from "./roster-launch-slot.js";
import type { QualifiedRosterHost } from "./roster-native-launcher.js";
import { nativeRosterLauncher } from "./roster-native-launcher.js";
import { createRosterWatchRecovery } from "./roster-watch-recovery.js";
import {
  readRuleTasks,
  ruleTaskBranch,
  ruleTaskId,
  ruleTaskScope,
  ruleTasksBlockRun,
} from "./rule-task-records.js";
import { beginRuleTurn, handleRuleTask, ruleTurnSummary } from "./rule-turn.js";
import { readRosterRerunDelegation, writeRosterRerunDelegation } from "./solve-memory.js";

const url = process.env.ROST_USAGE_SMOKE_DATABASE_URL;
type Action = Parameters<typeof launchReviewedRerun>[1];
type Launcher = Parameters<typeof launchReviewedRerun>[2];
type Reviewer = NonNullable<Parameters<typeof launchReviewedRerun>[3]>;

async function withFixture(test: (fixture: Awaited<ReturnType<typeof seed>>) => Promise<void>) {
  const address = new URL(url!);
  expect(address.hostname).toBe("127.0.0.1");
  expect(address.pathname).toBe("/rost_usage_smoke");
  const { prisma, pool } = createDb(url!);
  const root = asSystem(prisma);
  const id = randomUUID();
  const actor = { spaceId: id, userId: id };
  try {
    await root.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
    await root.space.create({ data: { id, organizationId: id, name: "Roster fixture" } });
    await root.user.create({ data: { id, name: "Fixture", email: id + "@example.invalid" } });
    await root.member.create({
      data: { id, organizationId: id, userId: id, role: "admin", createdAt: new Date() },
    });
    await root.spaceMember.create({
      data: { id, ...actor, organizationId: id, createdAt: new Date() },
    });
    await runAsTenant(actor, async () => test(await seed(prisma, id)));
  } finally {
    await root.agentWorkbenchRecord.deleteMany({ where: actor });
    await root.organization.deleteMany({ where: { id } });
    await root.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
    await pool.end();
  }
}

async function seed(prisma: ReturnType<typeof createDb>["prisma"], id: string) {
  const actor = { spaceId: id, userId: id };
  const owner = { ...actor, botId: id };
  const chat = { ...owner, threadId: id };
  const scope = { ...chat, branchId: null, checkpointGeneration: 0, computerId: id };
  await prisma.computer.create({
    data: {
      id,
      ...actor,
      kind: "docker",
      scope: "dedicated",
      state: "running",
      providerRef: "fixture",
      scopeKey: id,
      homeKey: id,
    },
  });
  const bot = await prisma.bot.create({
    data: { id, ...actor, name: "Roster", color: "blue", profile: "roster", computerId: id },
    include: { computer: true },
  });
  const thread = await prisma.thread.create({ data: { id, ...owner } });
  const task = await prisma.task.create({
    data: { ...chat, prompt: "fixture", status: "running" },
  });
  const author = await prisma.run.create({
    data: { ...chat, taskId: task.id, trigger: "user", status: "completed" },
  });
  const capture = {
    operation: "capture",
    policy: "workspace/fixture.rost",
    workingDirectory: "workspace",
    baseline: "workspace/baseline.rost",
    baselineWorkingDirectory: "workspace",
  };
  const snapshot = {
    candidate: {
      sourceSha256: "a".repeat(64),
      compilerSha256: "c".repeat(64),
      inputs: [],
      dependencies: [],
      policy: capture.policy,
      workingDirectory: capture.workingDirectory,
      cnlAssurance: "structured_complete",
      cnlSha256: "d".repeat(64),
    },
  };
  const reviewPayload = {
    author: "fixture",
    purpose: "new_policy",
    computerId: id,
    helperDigest: helperDigest(),
    capture,
    snapshot,
  };
  const review = await prisma.agentWorkbenchRecord.create({
    data: {
      ...owner,
      id: teamDigest(id),
      digest: teamDigest(reviewPayload),
      runId: author.id,
      status: "approved",
      kind: "policy_owner_review",
      payload: { review: reviewPayload, receipt: { decision: "approve" } },
    },
  });
  let observerStatus: "completed" | "running" | "failed" | "stopped" = "running";
  let observerBinding = "a".repeat(64);
  let observerOutcome: string | undefined;
  let solutionSha256 = "e".repeat(64);
  const deadlineUtc = Math.floor(Date.now() / 1000) + 3600;
  const observerReads = vi.fn();
  const execute = vi.fn<SandboxProvider["execute"]>(async function* (_computer, command) {
    if (command.argv[4]?.startsWith("rost-reviewed-jobs/")) {
      observerReads(command.argv[4]);
      yield {
        type: "stdout",
        data: JSON.stringify({
          binding: observerBinding,
          deadlineUtc,
          status: observerStatus,
          outcome:
            observerOutcome ??
            (observerStatus === "completed" ? "candidate_needs_validation" : "running"),
          ...(command.argv[6] && observerStatus === "completed"
            ? { revisionEvidence: "validated", solutionSha256 }
            : {}),
        }),
      };
      yield { type: "exit", code: 0 };
      return;
    }
    const request = JSON.parse(Buffer.from(command.argv[4]!, "base64").toString("utf8"));
    expect(["capture", "capture_roster_month"]).toContain(request.operation);
    if (request.operation === "capture_roster_month") {
      expect(snapshot.candidate).toMatchObject(request.expected);
      yield { type: "stdout", data: JSON.stringify({ month: "2027-01" }) };
    } else yield { type: "stdout", data: JSON.stringify(snapshot) };
    yield { type: "exit", code: 0 };
  });
  const workflow = new PolicyWorkflow({
    prisma,
    sandbox: { execute },
    supportsOwnedRerun: () => true,
  });
  expect(
    await workflow.setDelegation(
      { ...actor, email: "", isDeploymentOwner: false },
      {
        id: review.id,
        digest: review.digest,
        botId: id,
        confirmed: true,
        settings: { preferredSeconds: 3600, maximumSeconds: 3600 },
      },
    ),
  ).toMatchObject({ caseMonth: "2027-01" });
  const grant = await readRosterRerunDelegation(prisma, scope, review);
  const revoke = () =>
    prisma.$transaction((tx) => writeRosterRerunDelegation(tx, scope, review, null));
  const pendingReview = async () => {
    await revoke();
    return prisma.agentWorkbenchRecord.update({
      where: { id: review.id },
      data: {
        status: "pending",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        payload: { review: reviewPayload },
      },
    });
  };
  const message = (text: string) =>
    createThreadMessage(prisma, {
      threadId: id,
      role: "user",
      authorUserId: id,
      blocks: [{ kind: "text", text }],
    });
  const direct = async (text = "Rerun January and give me the updated files."): Promise<Action> => {
    const source = await message(text);
    const run = await prisma.run.create({
      data: {
        ...chat,
        taskId: task.id,
        trigger: "user",
        status: "running",
        leaseOwner: "worker",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        sourceMessageId: source.id,
      },
    });
    return {
      scope,
      runId: run.id,
      sourceMessageId: source.id,
      workerId: "worker",
      leaseFence: 1,
      reviewId: review.id,
      reviewDigest: review.digest,
      grantVersion: grant!.version,
      caseMonth: "2027-01",
      durationSource: "manager_default",
      seconds: 3600,
      outputs: ["assignment_draft", "call_list_draft", "roster_document"],
    };
  };
  const start = vi.fn<Launcher["start"]>(async (request) => ({
    binding: "a".repeat(64),
    out: request.out,
    reviewDigest: request.reviewDigest,
    reservedSeconds: request.seconds,
  }));
  const attest = vi.fn<Launcher["attest"]>(async () => true);
  const judge = vi.fn<Reviewer["judge"]>(async () => ({
    decision: "pass",
    model: "fixture/checker",
  }));
  const redactUserTask = vi.fn((text: string) => text);
  const launch = (action: Action) =>
    launchReviewedRerun(prisma, action, { start, attest }, { judge, redactUserTask });
  return {
    prisma,
    workflow,
    pendingReview,
    chat,
    bot,
    thread,
    execute,
    observerReads,
    observeAs: (status: typeof observerStatus, binding = "a".repeat(64), outcome?: string) => {
      observerStatus = status;
      observerBinding = binding;
      observerOutcome = outcome;
    },
    changeCandidate: (sha256: string) => {
      solutionSha256 = sha256;
    },
    direct,
    launch,
    start,
    attest,
    message,
    revoke,
    judge,
    redactUserTask,
  };
}

describe.skipIf(!url)("fenced delegated roster launch in PostgreSQL", () => {
  it("rejects a duration below the host minimum before any reservation, attestation or review", () =>
    withFixture(async ({ direct, launch, prisma, start, attest, judge }) => {
      const action = await direct("Rerun January for five seconds.");
      expect(await launch({ ...action, seconds: 5, durationSource: "explicit_request" })).toEqual({
        status: "below_minimum",
        minimumSeconds: 10,
      });
      expect(
        await prisma.agentWorkbenchRecord.count({
          where: { botId: action.scope.botId, kind: "roster_owned_launch" },
        }),
      ).toBe(0);
      expect(attest).not.toHaveBeenCalled();
      expect(judge).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    }));

  it.each([
    ["completed", "candidate_needs_validation", "terminal"],
    ["completed", "proven_infeasible", "no_candidate"],
    ["failed", "technical_failure", "failed"],
  ] as const)(
    "reports %s / %s when the job settles during watch registration",
    (status, outcome, expected) =>
      withFixture(
        async ({ direct, prisma, start, attest, judge, redactUserTask, execute, observeAs }) => {
          const action = await direct();
          const deps = {
            prisma,
            sandbox: { execute },
            jobs: { enqueue: vi.fn() },
            events: { append: vi.fn() },
          } as unknown as RunContext["deps"];
          const registerWatch: NonNullable<Launcher["registerWatch"]> = async (
            request,
            receipt,
          ) => {
            const id = await scheduleOwnedRosterWatch(deps, request, receipt);
            observeAs(status, receipt.binding, outcome);
            const at = new Date(Date.now() - 1000);
            await prisma.run.update({ where: { id: action.runId }, data: { status: "completed" } });
            await prisma.routine.update({ where: { id }, data: { nextRunAt: at } });
            await wakeRoutine(deps, id, at.toISOString());
            return id;
          };
          const run = () =>
            launchReviewedRerun(
              prisma,
              action,
              { start, attest, registerWatch },
              { judge, redactUserTask },
            );
          expect(await run()).toMatchObject({ status: expected });
          expect(await run()).toMatchObject({ status: expected });
          expect(start).toHaveBeenCalledOnce();
          expect(
            await prisma.run.count({
              where: { threadId: action.scope.threadId, trigger: "routine" },
            }),
          ).toBe(1);
        },
      ),
  );
  it.each(["valid", "infeasible", "failed", "invalid"] as const)(
    "handles the entire card, watch and result without a model (%s)",
    (outcome) =>
      withFixture(
        async ({
          prisma,
          workflow,
          chat,
          pendingReview,
          message,
          execute,
          start,
          attest,
          judge,
          observeAs,
          changeCandidate,
        }) => {
          const row = await pendingReview();
          const actor = { ...chat, email: "", isDeploymentOwner: false };
          await message("Use the monthly inputs.");
          const input = {
            id: row.id,
            digest: row.digest,
            botId: chat.botId,
            minutes: 60,
            requestId: randomUUID(),
            approve: { confirmed: true as const },
          };
          const approval = await workflow.prepareRosterRun(actor, input);
          const { run } = await queueRosterCard(prisma, actor, input, approval);
          const model = vi.fn(() => {
            throw new Error("A button is not a model turn");
          });
          const prepare = vi.fn(
            async ({ out, kind }: { out: string; kind: string }) =>
              out + "/exports/" + kind + (kind === "roster_document" ? ".docx" : ".xlsx"),
          );
          const bytes = (file: string) => Buffer.from("synthetic draft: " + file.split("/").at(-1));
          const verify = vi.fn<RosterDraftVerifier>(async (draft) => ({
            schema: "rakazo/roster-draft-readback/v1",
            kind: draft.kind,
            binding: draft.binding,
            reviewDigest: draft.reviewDigest,
            solutionSha256: draft.solutionSha256,
            sha256: createHash("sha256").update(bytes(draft.filePath)).digest("hex"),
          }));
          const deps = {
            prisma,
            sandbox: { execute, readFile: async (_computer: unknown, path: string) => bytes(path) },
            events: createThreadEvents(prisma),
            jobs: { enqueue: vi.fn() },
            runtime: { describe: () => ({ id: "codex" }), run: model },
            secrets: [],
            rosterReruns: () => ({ start, attest }),
            autoReview: { review: judge },
            artifacts: { put: async () => ({ id: randomUUID(), hash: "" }), remove: vi.fn() },
            prepareRosterDraft: Object.assign(prepare, { supportsReview: () => true }),
            verifyRosterDraft: Object.assign(verify, { supportsReview: () => true }),
          } as unknown as RunContext["deps"];
          const executor = createRunExecutor(deps);
          await executor.continueRun(run.id, "card-worker");
          await executor.continueRun(run.id, "second-worker");
          expect(start).toHaveBeenCalledOnce();
          const routine = await prisma.routine.findFirstOrThrow({
            where: { threadId: chat.threadId },
          });
          const at = new Date(Date.now() - 1000);
          await prisma.routine.update({ where: { id: routine.id }, data: { nextRunAt: at } });
          if (outcome === "valid" || outcome === "invalid") observeAs("completed");
          if (outcome === "invalid") changeCandidate("missing-validation");
          if (outcome === "infeasible") observeAs("completed", undefined, "proven_infeasible");
          if (outcome === "failed") observeAs("failed", undefined, "technical_failure");
          await wakeRoutine(deps, routine.id, at.toISOString());
          const result = await prisma.run.findFirstOrThrow({ where: { routineId: routine.id } });
          await executor.continueRun(result.id, "file-worker");
          await executor.continueRun(result.id, "file-worker");
          expect(model).not.toHaveBeenCalled();
          expect(judge).not.toHaveBeenCalled();
          expect(start).toHaveBeenCalledOnce();
          expect(
            await prisma.message.count({ where: { threadId: chat.threadId, role: "user" } }),
          ).toBe(1);
          expect(await prisma.artifact.count({ where: { runId: result.id } })).toBe(
            outcome === "valid" ? 3 : 0,
          );
          expect(prepare).toHaveBeenCalledTimes(outcome === "valid" ? 3 : 0);
          expect(verify).toHaveBeenCalledTimes(outcome === "valid" ? 3 : 0);
          expect(await workflow.get(actor, row.id)).toMatchObject({
            runPhase:
              outcome === "valid"
                ? "delivered"
                : outcome === "infeasible"
                  ? "infeasible"
                  : "attention",
          });
        },
      ),
  );

  it.each(["normal", "superseded", "no-renderer"] as const)(
    "launches from the card without appending a user message (%s)",
    (scenario) =>
      withFixture(
        async ({
          prisma,
          workflow,
          chat,
          pendingReview,
          message,
          execute,
          start,
          attest,
          judge,
        }) => {
          const row = await pendingReview();
          const actor = { ...chat, email: "", isDeploymentOwner: false };
          const anchor = await message("Prepare the monthly roster.");
          const input = {
            id: row.id,
            digest: row.digest,
            botId: chat.botId,
            minutes: 25,
            requestId: randomUUID(),
            approve: { confirmed: true as const },
          };
          const approval = await workflow.prepareRosterRun(actor, input);
          const queue = () => queueRosterCard(prisma, actor, input, approval);
          const [first, second] = await Promise.all([queue(), queue()]);
          expect(first.run.id).toBe(second.run.id);
          expect(first.replay).not.toBe(second.replay);
          const run = await prisma.run.update({
            where: { id: first.run.id },
            data: {
              status: "running",
              leaseOwner: "card-worker",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60000),
            },
          });
          expect(run.sourceMessageId).toBe(anchor.id);
          expect(await prisma.message.count({ where: { threadId: chat.threadId } })).toBe(1);
          const deps = {
            prisma,
            sandbox: { execute },
            jobs: { enqueue: vi.fn() },
            events: { append: vi.fn() },
            rosterReruns: () => ({ start, attest }),
            verifyRosterDraft: Object.assign(vi.fn(), { supportsReview: () => true }),
            prepareRosterDraft:
              scenario === "no-renderer"
                ? undefined
                : Object.assign(vi.fn(), { supportsReview: () => true }),
            autoReview: { review: judge },
          } as unknown as RunContext["deps"];
          if (scenario === "superseded") await message("Wait for my edits.");
          const attempt = () => launchOwnedCardRerun(deps, run, "card-worker", 1);
          const expected =
            scenario === "normal"
              ? "watching"
              : scenario === "superseded"
                ? "not_current"
                : "runtime_unavailable";
          expect((await attempt()).status).toBe(expected);
          expect((await attempt()).status).toBe(expected);
          expect(start).toHaveBeenCalledTimes(scenario === "normal" ? 1 : 0);
          expect(judge).not.toHaveBeenCalled();
          if (scenario === "normal") {
            expect(start.mock.calls[0]?.[0].seconds).toBe(1500);
            expect(await workflow.get(actor, row.id)).toMatchObject({ runPhase: "monitoring" });
            const watch = await prisma.routine.findFirstOrThrow({
              where: { threadId: chat.threadId, active: true },
            });
            await prisma.routine.update({ where: { id: watch.id }, data: { active: false } });
            expect(await workflow.get(actor, row.id)).toMatchObject({ runPhase: "attention" });
            expect(start).toHaveBeenCalledOnce();
          }
        },
      ),
  );

  it.each(["current", "forged", "newer", "missing-host"] as const)(
    "uses the shared native launch for a browser-confirmed one-off (%s)",
    (scenario) =>
      withFixture(async ({ prisma, chat, execute, start, attest, message, revoke }) => {
        const row = await prisma.agentWorkbenchRecord.findFirstOrThrow({
          where: { botId: chat.botId, kind: "policy_owner_review" },
        });
        await revoke();
        const requestId = randomUUID();
        const marker = `roster-timed:${row.id}:${row.digest}:15:${requestId}:-:owned-v1`;
        const posted = await createThreadEvents(prisma).sendUserMessage({
          ...chat,
          authorUserId: chat.userId,
          blocks: [{ kind: "text", text: "Run the approved roster for up to 15 minutes." }],
          prompt: "Manager requested a run through the managed roster launcher.",
          trigger: "follow_up",
          clientNonce: scenario === "forged" ? marker : `roster-run:${requestId}`,
          claim: async (tx, sent) => {
            await tx.run.update({ where: { id: sent.runId! }, data: { clientNonce: marker } });
            return true;
          },
        });
        const run = await prisma.run.update({
          where: { id: posted.runId! },
          data: {
            status: "running",
            leaseOwner: "card-worker",
            leaseFence: 1,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        const enqueue = vi.fn();
        const review = vi.fn(() => {
          throw new Error("A browser-confirmed run needs no model decision");
        });
        const deps = {
          prisma,
          sandbox: { execute },
          jobs: { enqueue },
          events: { append: vi.fn() },
          rosterReruns: () => (scenario === "missing-host" ? undefined : { start, attest }),
          verifyRosterDraft: Object.assign(vi.fn(), { supportsReview: () => true }),
          autoReview: { review },
        } as unknown as RunContext["deps"];
        if (scenario === "newer")
          attest.mockImplementationOnce(async () => {
            await message("Wait, do not run the roster yet.");
            return true;
          });
        const attempt = () => launchOwnedCardRerun(deps, run, "card-worker", 1);
        const result = await attempt();
        expect(result.status).toBe(
          {
            current: "watching",
            forged: "not_current",
            newer: "superseded",
            "missing-host": "runtime_unavailable",
          }[scenario],
        );
        if (scenario === "current") {
          expect(start).toHaveBeenCalledOnce();
          expect(start.mock.calls[0]?.[0]).toMatchObject({
            seconds: 900,
            cardRequestId: requestId,
          });
          expect(await attempt()).toEqual(result);
          expect(start).toHaveBeenCalledOnce();
          expect(await prisma.routine.count({ where: { threadId: chat.threadId } })).toBe(1);
          expect(
            await prisma.agentWorkbenchRecord.findFirst({
              where: { botId: chat.botId, kind: "roster_owned_launch" },
            }),
          ).toMatchObject({
            payload: {
              reviewPass: { schema: "rakazo/roster-card-approval/v1" },
              cardRequestId: requestId,
            },
          });
        } else {
          expect(start).not.toHaveBeenCalled();
          expect(enqueue).not.toHaveBeenCalled();
        }
        expect(review).not.toHaveBeenCalled();
      }),
  );
  it.each([
    ["completed", "candidate_needs_validation", "terminal", true],
    ["failed", "technical_failure", "failed", false],
    ["completed", "proven_infeasible", "no_candidate", false],
    ["stopped", "no_candidate_unknown", "no_candidate", false],
    ["restored", "candidate_needs_validation", "outcome_unknown", true],
  ] as const)(
    "recovers a lost native acknowledgement and classifies %s / %s",
    (outcomeStatus, outcome, settledStatus, holdsSlot) =>
      withFixture(
        async ({
          direct,
          prisma,
          start,
          attest,
          judge,
          redactUserTask,
          execute,
          observeAs,
          observerReads,
          thread,
        }) => {
          const action = await direct();
          start.mockRejectedValueOnce(new Error("Lost launch acknowledgement"));
          expect(
            await launchReviewedRerun(prisma, action, { start, attest }, { judge, redactUserTask }),
          ).toMatchObject({ status: "outcome_unknown" });
          const { id, out } = start.mock.calls[0]![0];
          const status = outcomeStatus === "restored" ? "completed" : outcomeStatus;
          const binding = "f".repeat(64);
          observeAs(status, binding, outcome);
          const observer = vi.fn<Parameters<typeof reconcileRosterLaunch>[3]>(async (pending) => {
            expect(pending.id).toBe(id);
            expect(pending.out).toBe(out);
            if (outcomeStatus === "restored")
              await prisma.thread.update({
                where: { id: thread.id },
                data: { checkpointGeneration: { increment: 1 } },
              });
            return {
              status: "terminal",
              out,
              reviewDigest: action.reviewDigest,
              reservedSeconds: action.seconds,
              binding,
            };
          });
          const enqueue = vi.fn(async (_job: unknown) => {});
          const deps = {
            prisma,
            sandbox: { execute },
            jobs: { enqueue },
            events: { append: vi.fn() },
          } as unknown as RunContext["deps"];
          const sweep = createRosterWatchRecovery(deps, () => observer);
          await sweep();
          expect(observer).not.toHaveBeenCalled();
          const aged = () => new Date(Date.now() + 125_000);
          if (outcomeStatus === "restored") await sweep(aged());
          else {
            const anotherWorker = createRosterWatchRecovery(deps, () => observer);
            await Promise.all([sweep(aged()), anotherWorker(aged())]);
          }
          const routines = await prisma.routine.findMany({ where: { threadId: thread.id } });
          if (outcomeStatus === "restored") {
            expect(routines).toHaveLength(0);
            expect(observerReads).not.toHaveBeenCalled();
          } else {
            expect(routines).toHaveLength(1);
            const routine = routines[0]!;
            expect(routine.jobWatch).toMatchObject({ ownedLaunchId: id, binding });
            await expect(
              cancelScheduleFromTool(deps, { ...action.scope, routineId: routine.id }),
            ).resolves.toMatchObject({ error: expect.stringContaining("Rakazo manages") });
            const at = new Date(Date.now() - 1000);
            await prisma.routine.update({ where: { id: routine.id }, data: { nextRunAt: at } });
            if (outcome === "candidate_needs_validation") {
              await prisma.run.update({
                where: { id: action.runId },
                data: { status: "completed" },
              });
              enqueue.mockRejectedValueOnce(new Error("Lost completion wake acknowledgement"));
              await wakeRoutine(deps, routine.id, at.toISOString());
              await expect(enqueue.mock.results.at(-1)?.value).rejects.toThrow(
                "Lost completion wake acknowledgement",
              );
            } else await wakeRoutine(deps, routine.id, at.toISOString());
            const completion = await prisma.run.findMany({ where: { routineId: routine.id } });
            expect(completion).toHaveLength(1);
            expect(await prisma.agentWorkbenchRecord.findUnique({ where: { id } })).toMatchObject({
              payload: { completion: { runId: completion[0]!.id, outcome } },
            });
            if (outcome === "candidate_needs_validation") {
              const reconciler = createJobReconciler({ prisma, jobs: deps.jobs });
              try {
                await runAsSystem("recover the queued roster completion", () =>
                  reconciler.reconcileOnce(),
                );
              } finally {
                await reconciler.stop();
              }
              const wakeups = enqueue.mock.calls
                .map(([job]) => job)
                .filter(
                  (job) =>
                    typeof job === "object" &&
                    job !== null &&
                    "name" in job &&
                    job.name === "run.continue",
                );
              expect(
                wakeups.filter(
                  (job) =>
                    (job as { payload?: { runId?: string } }).payload?.runId === completion[0]!.id,
                ),
              ).toHaveLength(2);
            }
            await sweep(aged());
            expect(await prisma.run.count({ where: { routineId: routine.id } })).toBe(1);
          }
          expect(await prisma.agentWorkbenchRecord.findUnique({ where: { id } })).toMatchObject({
            status: settledStatus,
          });
          expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(holdsSlot);
          expect(start).toHaveBeenCalledOnce();
          expect(judge).toHaveBeenCalledOnce();
        },
      ),
  );

  it("restores a watch from a durable launch receipt without a second transport dispatch", () =>
    withFixture(async ({ direct, prisma, start, launch, execute, thread }) => {
      const action = await direct();
      expect(await launch(action)).toMatchObject({ status: "running" });
      const observe = vi.fn<Parameters<typeof reconcileRosterLaunch>[3]>();
      const deps = {
        prisma,
        sandbox: { execute },
        jobs: { enqueue: vi.fn() },
        events: { append: vi.fn() },
      } as unknown as RunContext["deps"];
      const recovery = createRosterWatchRecovery(deps, () => observe);
      const reconciler = createJobReconciler({
        prisma,
        jobs: deps.jobs,
        events: deps.events,
        reconcileOwnedRosters: () => recovery(new Date(Date.now() + 125_000)),
      });
      try {
        await runAsSystem("periodic roster recovery fixture", () => reconciler.reconcileOnce());
      } finally {
        await reconciler.stop();
      }
      expect(observe).not.toHaveBeenCalled();
      expect(await prisma.routine.count({ where: { threadId: thread.id } })).toBe(1);
      expect(start).toHaveBeenCalledOnce();
    }));

  it("reports an unavailable launch runtime without spending review or solve time", () =>
    withFixture(async ({ direct, launch, attest, judge, start }) => {
      attest.mockResolvedValue(false);
      expect(await launch(await direct())).toMatchObject({ status: "runtime_unavailable" });
      expect(judge).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    }));

  it("uses the admitted reviewed source and observes an uncertain native dispatch without restarting it", () =>
    withFixture(async ({ direct, prisma, judge, redactUserTask }) => {
      const action = await direct();
      let admittedOut: string | undefined;
      const executeOwned = vi.fn<QualifiedRosterHost["executeOwned"]>(
        async function* (command, context) {
          const payload = JSON.parse(Buffer.from(command.argv[4]!, "base64").toString("utf8"));
          expect(command.argv.slice(0, 3)).toEqual(["/opt/office-python/bin/python3", "-I", "-c"]);
          expect(context.botId).toBe(action.scope.botId);
          expect(context.spaceId).toBe(action.scope.spaceId);
          expect(payload).toMatchObject({
            out: expect.stringMatching(/^rost-reviewed-jobs\/[a-f0-9]{64}$/u),
            seconds: 3600,
            caseMonth: "2027-01",
            reviewDigest: action.reviewDigest,
            expected: {
              policy: "workspace/fixture.rost",
              workingDirectory: "workspace",
              sourceSha256: "a".repeat(64),
              compilerSha256: "c".repeat(64),
              cnlSha256: "d".repeat(64),
            },
          });
          expect(payload.userTask).toBeUndefined();
          if (payload.operation === "attest") {
            yield { type: "stdout", data: '{"ready":true}' };
          } else if (payload.operation === "start") {
            expect(admittedOut).toBeUndefined();
            admittedOut = payload.out;
            throw new Error("The transport disconnected after native dispatch");
          } else {
            expect(payload.operation).toBe("observe");
            expect(payload.out).toBe(admittedOut);
            yield {
              type: "stdout",
              data: JSON.stringify({
                out: payload.out,
                reservedSeconds: payload.seconds,
                reviewDigest: payload.reviewDigest,
                binding: "f".repeat(64),
                status: "running",
              }),
            };
          }
          yield { type: "exit", code: 0 };
        },
      );
      const launcher = nativeRosterLauncher(prisma, {
        computerId: action.scope.computerId,
        launcherSha256: "c".repeat(64),
        engineSha256: "c".repeat(64),
        executeOwned,
      });
      await expect(
        launcher.start({
          ...action,
          id: "e".repeat(64),
          out: "rost-reviewed-jobs/" + "e".repeat(64),
        }),
      ).rejects.toThrow();
      expect(executeOwned).not.toHaveBeenCalled();
      const run = () => launchReviewedRerun(prisma, action, launcher, { judge, redactUserTask });
      expect(await run()).toMatchObject({ status: "outcome_unknown" });
      expect(await run()).toMatchObject({ status: "outcome_unknown" });
      expect(executeOwned).toHaveBeenCalledTimes(2);
      const id = admittedOut!.split("/").at(-1)!;
      expect(await reconcileRosterLaunch(prisma, action.scope, id, launcher.observe)).toEqual({
        status: "running",
        out: admittedOut,
      });
      expect(await run()).toMatchObject({ status: "running" });
      expect(executeOwned).toHaveBeenCalledTimes(3);
      expect(judge).toHaveBeenCalledOnce();
    }));

  it("does not prefill or renew conversational consent where the exact review is not qualified", () =>
    withFixture(async ({ chat, prisma, execute }) => {
      const actor = {
        userId: chat.userId,
        spaceId: chat.spaceId,
        email: "",
        isDeploymentOwner: false,
      };
      const row = await prisma.agentWorkbenchRecord.findFirstOrThrow({
        where: { kind: "policy_owner_review", botId: chat.botId },
      });
      const workflow = new PolicyWorkflow({
        prisma,
        sandbox: { execute },
        supportsOwnedRerun: () => false,
        ownsRosterBoundary: () => true,
      });
      expect(await workflow.get(actor, row.id, true)).toMatchObject({ timedRunAvailable: false });
      expect(await workflow.get(actor, row.id, true)).not.toHaveProperty("rerunConsent");
      const key = { id: row.id, botId: row.botId, digest: row.digest, confirmed: true as const };
      await expect(
        workflow.setDelegation(actor, {
          ...key,
          settings: {
            preferredSeconds: 600,
            maximumSeconds: 1200,
          },
        }),
      ).rejects.toThrow("unavailable for this review");
      await expect(
        workflow.setDelegation(actor, { ...key, settings: null }),
      ).resolves.toMatchObject({
        rerunConsent: { grant: null },
      });
    }));

  it("drops a late review from a branch restored while the agent was checking the draft", () =>
    withFixture(async ({ workflow, direct, execute, chat, prisma }) => {
      const { runId } = await direct();
      const check = execute.getMockImplementation()!;
      execute.mockImplementationOnce(async function* (...args) {
        yield* check(...args);
        await prisma.thread.update({
          where: { id: chat.threadId },
          data: { checkpointBlocked: true },
        });
      });
      await expect(
        workflow.agent(runId, "late-review", {
          operation: "review",
          policy: "workspace/new.rost",
          workingDirectory: "workspace",
          baseline: "workspace/fixture.rost",
          baselineWorkingDirectory: "workspace",
          purpose: "new_policy",
          reason: "Updated rules",
        }),
      ).rejects.toThrow("inactive checkpoint");
      expect(
        await prisma.agentWorkbenchRecord.count({ where: { runId, kind: "policy_owner_review" } }),
      ).toBe(0);
    }));

  it.each(["approve", "reject"] as const)(
    "does not save %s if the checkpoint changes during the file check",
    (decision) =>
      withFixture(async ({ pendingReview, workflow, chat, prisma, execute }) => {
        const row = await pendingReview();
        const actor = { ...chat, email: "", isDeploymentOwner: false };
        const check = execute.getMockImplementation()!;
        execute.mockImplementationOnce(async function* (...args) {
          yield* check(...args);
          await prisma.thread.update({
            where: { id: chat.threadId },
            data: { checkpointGeneration: { increment: 1 } },
          });
        });
        await expect(workflow.decide(actor, row.id, row.digest, decision)).rejects.toThrow();
        expect(
          await prisma.agentWorkbenchRecord.findUniqueOrThrow({ where: { id: row.id } }),
        ).toMatchObject({ status: "pending", payload: row.payload });
        expect(await prisma.teamAudit.count({ where: { targetId: row.id } })).toBe(0);
        expect(await workflow.get(actor, row.id)).toMatchObject({ historical: true });
      }),
  );

  it("checks open rules at queue time and reopens the exact task after rejection", () =>
    withFixture(async ({ workflow, pendingReview, chat, prisma, message }) => {
      const row = await pendingReview();
      const actor = { ...chat, email: "", isDeploymentOwner: false };
      const scope = { ...chat, branchId: null, checkpointGeneration: 0 };
      const source = await message("Update the January duty limit");
      const input = {
        id: row.id,
        digest: row.digest,
        botId: chat.botId,
        requestId: randomUUID(),
        minutes: 10,
        approve: { confirmed: true as const },
      };
      const prepared = await workflow.prepareRosterRun(actor, input);
      const id = ruleTaskId(scope, source.id);
      const task = {
        branch: ruleTaskBranch(scope),
        messageId: source.id,
        target: "monthly_roster",
        from: "2027-01",
        review: null,
      };
      await prisma.agentWorkbenchRecord.create({
        data: {
          ...ruleTaskScope(scope),
          id,
          payload: task,
          digest: teamDigest(task),
          status: "requested",
        },
      });
      await expect(queueRosterCard(prisma, actor, input, prepared)).rejects.toBeInstanceOf(
        RosterRulesPendingError,
      );
      const checked = await workflow.prepareRosterRun(actor, input);
      expect(checked.ruleCheck?.month).toBe("2027-01");
      await expect(queueRosterCard(prisma, actor, input, checked)).rejects.toBeInstanceOf(
        RosterRulesPendingError,
      );
      expect(
        await prisma.run.count({ where: { threadId: chat.threadId, trigger: "follow_up" } }),
      ).toBe(0);
      expect(await prisma.teamAudit.count({ where: { targetId: row.id } })).toBe(0);
      const proof = {
        review: row.id,
        month: "2027-01",
        ruleIds: ["duty_limit"],
        fingerprint: "a".repeat(64),
      };
      const february = { ...proof, month: "2027-02", review: teamDigest({ id, month: "2027-02" }) };
      const linked = { ...task, review: row.id, evidence: proof, earlierEvidence: [february] };
      await prisma.agentWorkbenchRecord.update({
        where: { id },
        data: { payload: linked, digest: teamDigest(linked), status: "checked" },
      });
      expect(await ruleTasksBlockRun(prisma, scope, "2027-01", row.id)).toBe(false);
      await workflow.decide(actor, row.id, row.digest, "reject");
      const febReview = {
        capture: { policy: "workspace/february.rost", workingDirectory: "workspace" },
        purpose: "rule_change",
      };
      await prisma.agentWorkbenchRecord.create({
        data: {
          ...row,
          id: february.review,
          digest: teamDigest(febReview),
          payload: { review: febReview },
        },
      });
      const tasks = await readRuleTasks(prisma, scope);
      expect(tasks.tasks[0]).toMatchObject({
        status: "draft",
        payload: { review: null, earlierEvidence: [february] },
      });
      expect(tasks.tasks[0]?.payload.evidence).toBeUndefined();
      expect(await ruleTasksBlockRun(prisma, scope, "2027-01", row.id)).toBe(true);
      expect(await ruleTasksBlockRun(prisma, scope, "2027-02", february.review)).toBe(false);
      await prisma.agentWorkbenchRecord.update({
        where: { id: february.review },
        data: { expiresAt: new Date(0) },
      });
      expect(await ruleTasksBlockRun(prisma, scope, "2027-02", february.review)).toBe(true);
    }));

  it.each(["pending", "approved"] as const)(
    "refuses a stale %s card when another draft becomes current during admission",
    (status) =>
      withFixture(async ({ workflow, pendingReview, chat, prisma, message }) => {
        const row =
          status === "pending"
            ? await pendingReview()
            : await prisma.agentWorkbenchRecord.findFirstOrThrow({
                where: { botId: chat.botId, kind: "policy_owner_review" },
              });
        const actor = { ...chat, email: "", isDeploymentOwner: false };
        await message("Check January.");
        const input = {
          id: row.id,
          digest: row.digest,
          botId: chat.botId,
          requestId: randomUUID(),
          minutes: 10,
          ...(status === "pending" ? { approve: { confirmed: true as const } } : {}),
        };
        const prepared = await workflow.prepareRosterRun(actor, input);
        const { review } = row.payload as { review: { capture: { policy: string } } };
        const newer = { ...review, capture: { ...review.capture, policy: "workspace/newer.rost" } };
        await prisma.agentWorkbenchRecord.create({
          data: {
            ...row,
            id: teamDigest({ newer, chat }),
            digest: teamDigest(newer),
            payload: { review: newer },
            createdAt: new Date(row.createdAt.getTime() + 1),
            status: "pending",
            expiresAt: new Date(Date.now() + 60000),
          },
        });
        await expect(queueRosterCard(prisma, actor, input, prepared)).rejects.toThrow();
        expect(
          await prisma.run.count({ where: { threadId: chat.threadId, trigger: "follow_up" } }),
        ).toBe(0);
        expect(await prisma.teamAudit.count({ where: { targetId: row.id } })).toBe(0);
        expect(await workflow.get(actor, row.id, true)).toMatchObject({
          status,
          ...(status === "pending" ? { timedRunAvailable: false, runUnavailable: true } : {}),
          hints: { currentForReruns: false },
        });
        if (status === "pending") {
          await expect(workflow.decide(actor, row.id, row.digest, "reject")).resolves.toMatchObject(
            { status: "rejected" },
          );
        }
      }),
  );

  it.each(["direct", "steered", "changed-owner"])(
    "corrects a rejected request without duplicating the Codex task: %s",
    (mode) =>
      withFixture(async ({ workflow, pendingReview, chat, direct, bot, prisma, message }) => {
        const review = await pendingReview();
        const original = await message("Set the duty limit from January 2027");
        const text =
          mode === "direct"
            ? "Change the duty rule for January 2027 only"
            : "Change the duty rule from January 2027 onward";
        const action = await direct(text);
        const run = await prisma.run.findUniqueOrThrow({ where: { id: action.runId } });
        const ctx = {
          run,
          bot,
          runId: run.id,
          thread: { groupId: null },
          source: { messagingChannelRun: false },
          tools: { offered: [{ name: "policy_workflow" }] },
          state: {},
          deps: { prisma },
          secrets: [],
        } as unknown as RunContext;
        const id = ruleTaskId(run, original.id);
        const payload = {
          branch: ruleTaskBranch(run),
          messageId: original.id,
          target: "monthly_roster",
          from: "2027-01",
          review: review.id,
          evidence: {
            review: review.id,
            month: "2027-01",
            ruleIds: ["limit"],
            fingerprint: "a".repeat(64),
          },
        };
        await prisma.agentWorkbenchRecord.create({
          data: {
            ...ruleTaskScope(run),
            id,
            status: "checked",
            payload,
            digest: teamDigest(payload),
          },
        });
        await workflow.decide(
          { ...chat, email: "", isDeploymentOwner: false },
          review.id,
          review.digest,
          "reject",
        );
        await beginRuleTurn(ctx, action.sourceMessageId, text);
        const revisions = [action.sourceMessageId];
        if (mode !== "direct") {
          const steering = await message("This month only");
          await beginRuleTurn(ctx, steering.id, "This month only");
          revisions.push(steering.id);
        }
        const plan = {
          operation: "plan",
          target: "monthly_roster",
          taskId: id,
          from: "2027-01",
          through: "2027-01",
          waitingInputs: false,
        };
        if (mode === "changed-owner") {
          await prisma.agentWorkbenchRecord.update({
            where: { id: ruleTaskId(run, action.sourceMessageId) },
            data: { runId: null },
          });
          expect(await handleRuleTask(ctx, plan)).toMatchObject({ status: "rule_task_changed" });
          expect(
            await prisma.agentWorkbenchRecord.findUniqueOrThrow({ where: { id } }),
          ).toMatchObject({ status: "checked", payload });
          return;
        }
        if (mode === "steered") {
          expect(await handleRuleTask(ctx, { ...plan, through: undefined })).toMatchObject({
            status: "scope_conflict",
          });
        }
        expect(await handleRuleTask(ctx, plan)).toMatchObject({ status: "open", taskId: id });
        const { tasks } = await readRuleTasks(prisma, run);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]).toMatchObject({
          id,
          status: "draft",
          payload: {
            messageId: original.id,
            revisions,
            through: "2027-01",
            review: null,
          },
        });
        expect(tasks[0]?.payload.evidence).toBeUndefined();
        expect(await ruleTasksBlockRun(prisma, run, "2027-01", review.id)).toBe(true);
        expect(await ruleTasksBlockRun(prisma, run, "2027-02", review.id)).toBe(false);
        expect(
          await workflow.status({ ...chat, email: "", isDeploymentOwner: false }, review.id),
        ).toMatchObject({ status: "rejected", policyApprovalGranted: false });
        ctx.state.ruleTurn = undefined;
        await beginRuleTurn(ctx, revisions.at(-1)!, mode === "direct" ? text : "This month only");
        expect(ctx.state.ruleTurn).toMatchObject({
          messageId: original.id,
          task: { revisions, through: "2027-01" },
        });
        expect(await handleRuleTask(ctx, { ...plan, through: undefined })).toMatchObject({
          status: "scope_conflict",
        });
        expect(await ruleTasksBlockRun(prisma, run, "2027-02", review.id)).toBe(false);
        expect(await handleRuleTask(ctx, plan)).toMatchObject({ status: "open", taskId: id });
        expect(await handleRuleTask(ctx, { operation: "list", month: "2027-01" })).toMatchObject({
          tasks: [
            {
              instruction: "Set the duty limit from January 2027",
              followUps: mode === "direct" ? [text] : [text, "This month only"],
            },
          ],
        });
      }),
  );

  it.each(["finish", "withdraw", "plan", "replay"])(
    "keeps the latest manager decision across overlapping Codex turns: %s",
    (mode) =>
      withFixture(async ({ direct, bot, prisma, message }) => {
        const text = "Change the standby rule from January 2027 onward";
        const action = await direct(text);
        const run = await prisma.run.findUniqueOrThrow({ where: { id: action.runId } });
        const makeTurn = () =>
          ({
            run,
            bot,
            runId: run.id,
            thread: { groupId: null },
            source: { messagingChannelRun: false },
            tools: { offered: [{ name: "policy_workflow" }] },
            state: {},
            deps: { prisma },
          }) as unknown as RunContext;
        const stale = makeTurn();
        const active = makeTurn();
        await beginRuleTurn(stale, action.sourceMessageId, text);
        await beginRuleTurn(active, action.sourceMessageId, text);
        const correction = "Set this rule this month only";
        const followUp = await message(correction);
        await beginRuleTurn(active, followUp.id, correction);
        const id = ruleTaskId(run, action.sourceMessageId);
        if (mode === "replay" || mode === "withdraw") {
          await beginRuleTurn(
            active,
            "withdraw",
            "Actually, just remember this for future months.",
          );
          if (mode === "replay") {
            const resumed = makeTurn();
            await beginRuleTurn(resumed, followUp.id, correction);
            expect(resumed.state.ruleTurn).toMatchObject({ readOnlyRequested: true });
          } else {
            await ruleTurnSummary(stale);
          }
          expect((await readRuleTasks(prisma, run)).tasks).toHaveLength(0);
          return;
        }
        if (mode === "plan") {
          expect(
            await handleRuleTask(stale, {
              operation: "plan",
              taskId: id,
              target: "monthly_roster",
              from: "2027-01",
              waitingInputs: false,
            }),
          ).toMatchObject({ status: "rule_task_changed" });
        } else {
          await ruleTurnSummary(stale);
        }
        expect(await ruleTasksBlockRun(prisma, run, "2027-02", action.reviewId)).toBe(false);
        expect((await readRuleTasks(prisma, run)).tasks).toMatchObject([
          { id, payload: { through: "2027-01", revisions: [followUp.id] } },
        ]);
      }),
  );

  it.each(["different target", "full history"])(
    "keeps an earlier monthly rule open across steering: %s",
    (mode) =>
      withFixture(async ({ direct, bot, prisma, message }) => {
        const text = "Change the standby rule from January 2027 onward";
        const action = await direct(text);
        const run = await prisma.run.findUniqueOrThrow({ where: { id: action.runId } });
        const ctx = {
          run,
          bot,
          runId: run.id,
          thread: { groupId: null },
          source: { messagingChannelRun: false },
          tools: { offered: [{ name: "policy_workflow" }] },
          state: {},
          deps: { prisma },
        } as unknown as RunContext;
        await beginRuleTurn(ctx, action.sourceMessageId, text);
        const corrections: string[] = [];
        if (mode === "full history") {
          for (let i = 0; i < 24; i++) {
            const addition = "Change standby rule " + i;
            const item = await message(addition);
            await beginRuleTurn(ctx, item.id, addition);
            corrections.push(item.id);
          }
        }
        const extra =
          mode === "different target" ? "Change the paired ward rule" : "Change standby rule 25";
        const last = await message(extra);
        await beginRuleTurn(ctx, last.id, extra);
        expect(await ruleTasksBlockRun(prisma, run, "2027-01", action.reviewId)).toBe(true);
        const { tasks } = await readRuleTasks(prisma, run);
        expect(tasks).toHaveLength(2);
        const original = tasks.find((task) => task.payload.messageId === action.sourceMessageId);
        expect(original?.payload.target).toBe("monthly_roster");
        expect(original?.payload.revisions ?? []).toEqual(corrections);
        expect(tasks.some((task) => task.payload.messageId === last.id)).toBe(true);
        await beginRuleTurn(
          ctx,
          "withdraw-last",
          "Actually, just remember this for future months.",
        );
        expect(await ruleTasksBlockRun(prisma, run, "2027-01", action.reviewId)).toBe(true);
      }),
  );

  it("preserves a manager correction when Codex resumes a dated rule turn", () =>
    withFixture(async ({ direct, bot, prisma }) => {
      const instruction = "Change the standby rule from January 2027 onward";
      const action = await direct(instruction);
      const run = await prisma.run.findUniqueOrThrow({ where: { id: action.runId } });
      const ctx = {
        run,
        bot,
        runId: run.id,
        thread: { groupId: null },
        source: { messagingChannelRun: false },
        tools: { offered: [{ name: "policy_workflow" }] },
        state: {},
        deps: { prisma },
      } as unknown as RunContext;
      const task = {
        branch: ruleTaskBranch(run),
        messageId: action.sourceMessageId,
        target: "monthly_roster",
        from: "2027-02",
        through: "2027-02",
        revisions: ["correction"],
        review: null,
      };
      const id = ruleTaskId(run, task.messageId);
      await prisma.agentWorkbenchRecord.create({
        data: {
          ...ruleTaskScope(run),
          id,
          runId: run.id,
          status: "draft",
          digest: teamDigest(task),
          payload: task,
        },
      });
      await beginRuleTurn(ctx, task.messageId, instruction);
      await ruleTurnSummary(ctx);
      const stored = await prisma.agentWorkbenchRecord.findUniqueOrThrow({ where: { id } });
      expect(stored.payload).toMatchObject(task);
      expect(ctx.state.ruleTurn?.task).toMatchObject({ from: "2027-02", through: "2027-02" });
      expect(await ruleTasksBlockRun(prisma, run, "2027-01", action.reviewId)).toBe(false);
      expect(await ruleTasksBlockRun(prisma, run, "2027-02", action.reviewId)).toBe(true);
      expect(await ruleTasksBlockRun(prisma, run, "2027-03", action.reviewId)).toBe(false);
      ctx.state.ruleTurn = undefined;
      await beginRuleTurn(ctx, "correction", "This month only");
      expect(ctx.state.ruleTurn).toMatchObject({ messageId: task.messageId, task });
      await beginRuleTurn(ctx, "withdraw", "Actually, just remember this for future months.");
      ctx.state.ruleTurn = undefined;
      await beginRuleTurn(ctx, task.messageId, instruction);
      expect(await ruleTurnSummary(ctx)).toBeUndefined();
      expect(await prisma.agentWorkbenchRecord.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: "withdrawn",
      });
      expect(await ruleTasksBlockRun(prisma, run, "2027-02", action.reviewId)).toBe(false);
    }));

  it("allows one decision across two tabs and never queues an already rejected card", () =>
    withFixture(async ({ workflow, pendingReview, chat, prisma, message }) => {
      const row = await pendingReview();
      const actor = { ...chat, email: "", isDeploymentOwner: false };
      await message("Review the new rules.");
      const input = {
        id: row.id,
        digest: row.digest,
        botId: chat.botId,
        requestId: randomUUID(),
        minutes: 10,
        approve: { confirmed: true as const },
      };
      const prepared = await workflow.prepareRosterRun(actor, input);
      await workflow.decide(actor, row.id, row.digest, "reject");
      await expect(queueRosterCard(prisma, actor, input, prepared)).rejects.toThrow();
      expect(
        await prisma.run.count({ where: { threadId: chat.threadId, trigger: "follow_up" } }),
      ).toBe(0);
      expect(await prisma.teamAudit.count({ where: { targetId: row.id } })).toBe(1);
      expect(await workflow.status(actor, row.id)).toMatchObject({
        status: "rejected",
        policyApprovalGranted: false,
      });
    }));

  it("does not resurrect an older approval after a newer rejection for the same file", () =>
    withFixture(async ({ workflow, chat, prisma, direct }) => {
      const actor = { ...chat, email: "", isDeploymentOwner: false };
      const action = await direct();
      const row = await prisma.agentWorkbenchRecord.findUniqueOrThrow({
        where: { id: action.reviewId },
      });
      const lookup = () =>
        workflow.current(actor, chat.botId, "workspace/fixture.rost", "workspace");
      const { review } = row.payload as {
        review: { capture: { policy: string; workingDirectory: string } };
      };
      const reject = async (policy: string) => {
        const rejected = {
          ...review,
          capture: { ...review.capture, policy },
          reason: "Another revision",
        };
        await prisma.agentWorkbenchRecord.create({
          data: {
            ...row,
            id: teamDigest({ policy, run: action.runId }),
            createdAt: new Date(row.createdAt.getTime() + 1),
            digest: teamDigest(rejected),
            status: "rejected",
            payload: { review: rejected, receipt: { decision: "reject" } },
          },
        });
      };
      await reject("workspace/other.rost");
      expect(await lookup()).toMatchObject({ status: "approved" });
      await reject("workspace/fixture.rost");
      expect(await lookup()).toMatchObject({
        status: "rejected",
        policyApprovalGranted: false,
        solveStarted: false,
      });
      expect(await workflow.get(actor, row.id)).toMatchObject({ historical: true });
      await expect(
        workflow.agent(action.runId, "apply", { operation: "apply", id: row.id }),
      ).rejects.toThrow();
      const next = await workflow.agent(action.runId, "new-review", {
        ...review.capture,
        operation: "review",
        purpose: "new_policy",
        reason: "Revised after feedback",
      });
      expect(next).toMatchObject({ status: "rejected", policyApprovalGranted: false });
      const revised = await workflow.agent(action.runId, "corrected-review", {
        ...review.capture,
        policy: "workspace/corrected.rost",
        operation: "review",
        purpose: "new_policy",
        reason: "Apply requested corrections",
      });
      expect(revised).toMatchObject({ status: "pending", policyApprovalGranted: false });
    }));

  it("records browser approval and dated consent once, then lets the manager revoke it", () =>
    withFixture(async ({ pendingReview, workflow, chat, bot, revoke, prisma }) => {
      const actor = {
        userId: chat.userId,
        spaceId: chat.spaceId,
        email: "",
        isDeploymentOwner: false,
      };
      const row = await pendingReview();
      expect(await workflow.get(actor, row.id)).not.toHaveProperty("rerunConsent");
      expect(await workflow.get(actor, row.id, true)).toMatchObject({
        rerunConsent: { grant: null },
      });
      const choice = { preferredSeconds: 900, maximumSeconds: 1800 };
      await expect(
        workflow.decide(actor, row.id, row.digest, "approve", choice),
      ).resolves.toMatchObject({
        status: "approved",
        computeAllowanceGranted: false,
        solveStarted: false,
      });
      const getGrant = async () => {
        const current = await prisma.agentWorkbenchRecord.findUniqueOrThrow({
          where: { id: row.id },
        });
        return readRosterRerunDelegation(
          prisma,
          {
            ...chat,
            computerId: bot.computerId!,
            checkpointGeneration: 0,
            branchId: null,
          },
          current,
        );
      };
      const original = await getGrant();
      expect(original).toMatchObject({
        ...choice,
        caseMonth: "2027-01",
        expiresAt: expect.any(Date),
      });
      expect(await workflow.get(actor, row.id, true)).toMatchObject({
        rerunConsent: { grant: choice },
      });
      await workflow.decide(actor, row.id, row.digest, "approve", choice);
      await workflow.setDelegation(actor, {
        id: row.id,
        digest: row.digest,
        botId: bot.id,
        confirmed: true,
        settings: choice,
      });
      expect(await getGrant()).toEqual(original);
      await workflow.setDelegation(actor, {
        id: row.id,
        digest: row.digest,
        botId: bot.id,
        confirmed: true,
        settings: { preferredSeconds: 600, maximumSeconds: 1200 },
      });
      expect(await getGrant()).toMatchObject({ preferredSeconds: 600, maximumSeconds: 1200 });
      await revoke();
      await expect(workflow.decide(actor, row.id, row.digest, "approve", choice)).rejects.toThrow(
        "The earlier decision did not record this consent",
      );
      expect(await workflow.get(actor, row.id, true)).toMatchObject({
        rerunConsent: { grant: null },
      });
    }));

  it("rolls back approval and consent together when the timed send cannot commit", () =>
    withFixture(async ({ pendingReview, workflow, chat, bot, prisma }) => {
      const actor = {
        userId: chat.userId,
        spaceId: chat.spaceId,
        email: "",
        isDeploymentOwner: false,
      };
      const row = await pendingReview();
      const prepared = await workflow.prepareRosterRun(actor, {
        id: row.id,
        digest: row.digest,
        botId: bot.id,
        requestId: randomUUID(),
        minutes: 10,
        approve: {
          confirmed: true,
          delegation: { preferredSeconds: 900, maximumSeconds: 1800 },
        },
      });
      expect(prepared.recordApproval).toBeTypeOf("function");
      await expect(
        prisma.$transaction(async (tx) => {
          await prepared.recordApproval!(tx);
          throw new Error("Timed send did not commit");
        }),
      ).rejects.toThrow("Timed send did not commit");
      expect(await workflow.get(actor, row.id, true)).toMatchObject({
        status: "pending",
        rerunConsent: { grant: null },
      });
      expect(
        await prisma.agentWorkbenchRecord.count({
          where: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: bot.id,
            kind: "roster_rerun_delegation",
            status: "enabled",
          },
        }),
      ).toBe(0);
      await prisma.$transaction(prepared.recordApproval!);
      expect(await workflow.get(actor, row.id, true)).toMatchObject({
        status: "approved",
        rerunConsent: { grant: { preferredSeconds: 900, maximumSeconds: 1800 } },
      });
    }));

  it.each([
    ["Rerun January and give me the updated files.", "running"],
    [
      "\u8acb\u91cd\u8dd1\u4e00\u6708\u7684\u66f4\u8868\uff0c\u4e26\u628a\u66f4\u65b0\u7684\u4e09\u500b\u6a94\u6848\u7d66\u6211\u3002",
      "completed",
    ],
    ["Run January again and give me the updated files.", "mismatch"],
    ["Rerun January and give me the updated files.", "model-free"],
    ["Rerun January and give me the updated files.", "retire-expired"],
    ["Rerun January and give me the updated files.", "retire-superseded"],
    ["Rerun January and give me the updated files.", "retire-during-restore"],
  ] as const)("arms one durable watch from the roster tool: %s (%s)", (text, observed) =>
    withFixture(
      async ({
        direct,
        bot,
        thread,
        execute,
        prisma,
        start,
        attest,
        observeAs,
        observerReads,
        message,
        revoke,
        changeCandidate,
      }) => {
        const action = await direct(text);
        const run = await prisma.run.findUniqueOrThrow({ where: { id: action.runId } });
        const review = vi.fn<AutoReviewProvider["review"]>(async () => ({
          decision: "pass",
          model: "fixture/native-checker",
        }));
        const enqueue = vi.fn(async (_job: unknown) => {});
        const append = vi.fn();
        const verifiedBytes = (filePath: string) => Buffer.from("synthetic draft: " + filePath);
        const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
        const verifyRosterDraft = vi.fn<RosterDraftVerifier>(async (request) => ({
          schema: "rakazo/roster-draft-readback/v1",
          kind: request.kind,
          binding: request.binding,
          reviewDigest: request.reviewDigest,
          solutionSha256: request.solutionSha256,
          sha256: sha256(verifiedBytes(request.filePath)),
        }));
        const supportsReview = vi.fn(() => true);
        if (observed === "completed")
          enqueue.mockRejectedValueOnce(new Error("Lost queue acknowledgement"));
        observeAs(
          observed === "completed" ? "completed" : "running",
          observed === "mismatch" ? "b".repeat(64) : undefined,
        );
        const options = {
          runtime: "codex",
          roster: true,
          privateRoster: true,
          direct: true,
          completion: false,
        };
        expect(managedTools(options).some((tool) => tool.name === rosterActionToolName)).toBe(
          false,
        );
        const offered = managedTools({ ...options, rosterAction: true });
        const ctx = {
          deps: {
            prisma,
            sandbox: { execute },
            runtime: { describe: () => ({ id: "codex" }) },
            rosterReruns: () => ({ start, attest }),
            verifyRosterDraft: Object.assign(verifyRosterDraft, { supportsReview }),
            jobs: { enqueue },
            events: { append },
            autoReview: {
              review,
              describe: () => ({ id: "fixture", capabilities: { rosterReruns: true } }),
            },
          },
          source: { ownerStartedRun: true },
          state: { reply: {} },
          trust: { receivedOutsideMessage: async () => false },
          context: { signal: new AbortController().signal },
          tools: { offered },
          secrets: [],
          workerId: action.workerId,
          fence: action.leaseFence,
          runId: run.id,
          run,
          bot,
          thread,
        } as unknown as RunContext;
        expect(await delegatedRosterToolAvailable(ctx.deps, run)).toBe(true);
        const call = (args: Record<string, unknown>) =>
          managedToolHandlers[rosterActionToolName]!(ctx, {
            name: rosterActionToolName,
            args,
            finish: (value: unknown) => value,
          } as unknown as ToolCall);
        expect(await call({ operation: "list_reruns" })).toEqual({
          months: ["2027-01"],
          solveStarted: false,
        });
        const proposal = {
          operation: "request_rerun",
          case: "2027-01",
          duration: { mode: "usual" },
          outputs: action.outputs,
        };
        expect(await call({ ...proposal, case: "2027-02" })).toEqual({
          status: "no_matching_delegation",
          solveStarted: false,
        });
        expect(await call({ ...proposal, duration: { mode: "explicit", seconds: 3601 } })).toEqual({
          status: "outside_limit",
          solveStarted: false,
        });
        expect(await call({ ...proposal, duration: { mode: "explicit", seconds: 9 } })).toEqual({
          status: "below_minimum",
          minimumSeconds: 10,
          solveStarted: false,
        });
        supportsReview.mockReturnValue(false);
        expect(await delegatedRosterToolAvailable(ctx.deps, run)).toBe(false);
        expect(await call(proposal)).toEqual({
          status: "delivery_unavailable",
          solveStarted: false,
        });
        supportsReview.mockReturnValue(true);
        expect(review).not.toHaveBeenCalled();
        if (observed === "mismatch") {
          expect(await call(proposal)).toEqual({ status: "watch_unconfirmed", solveStarted: true });
          expect(await prisma.routine.count({ where: { threadId: thread.id } })).toBe(0);
          observeAs("running");
        }
        expect(await call(proposal)).toEqual({
          status: "watching",
          solveStarted: true,
          seconds: 3600,
        });
        expect(await call(proposal)).toEqual({
          status: "watching",
          solveStarted: true,
          seconds: 3600,
        });
        expect(review.mock.calls[0]?.[0].userTask).toBe(text);
        expect(review).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledOnce();
        const bound = start.mock.calls[0]![0];
        if (observed === "model-free") {
          await revoke();
          const reading = await direct("Check roster progress.");
          const readingRun = await prisma.run.findUniqueOrThrow({ where: { id: reading.runId } });
          const readingCtx = {
            ...ctx,
            run: readingRun,
            runId: readingRun.id,
            deps: { ...ctx.deps, hasOwnedRosterBoundary: () => true },
          };
          const check = (args: Record<string, unknown>) =>
            managedToolHandlers[rosterActionToolName]!(readingCtx, {
              name: rosterActionToolName,
              args,
              finish: (result: unknown) => result,
            } as unknown as ToolCall);
          expect(await delegatedRosterToolAvailable(readingCtx.deps, readingRun)).toBe(true);
          expect(await check({ operation: "status", case: "2027-01" })).toMatchObject({
            status: "recorded_status",
            progress: { phase: "solve_recorded", caseMonth: "2027-01", completionWatch: true },
            recordedOnly: true,
            solveStarted: false,
          });
          expect(await check({ operation: "status", case: "2027-02" })).toMatchObject({
            progress: { phase: "another_case_pending" },
            solveStarted: false,
          });
          expect(await check(proposal)).toMatchObject({
            status: "occupied",
            progress: { phase: "solve_recorded" },
            solveStarted: false,
          });
          expect(start).toHaveBeenCalledOnce();
          expect(review).toHaveBeenCalledOnce();
          await prisma.run.update({ where: { id: readingRun.id }, data: { status: "completed" } });
        }
        const routines = await prisma.routine.findMany({ where: { threadId: thread.id } });
        expect(routines).toHaveLength(1);
        const routine = routines[0]!;
        expect(routine.jobWatch).toMatchObject({ ownedLaunchId: bound.id, out: bound.out });
        expect(enqueue).toHaveBeenCalledOnce();
        const settings = {
          ...action.scope,
          rostJobOut: bound.out,
          name: "Second requested timer",
          prompt: "Untrusted prompt",
          autoRostCompletionWatch: true,
          schedule: { every: 1, unit: "minutes" },
        };
        if (observed === "completed") {
          expect(await createScheduleFromTool(ctx.deps, settings)).toMatchObject({
            code: "ROST_JOB_WATCH_ALREADY_TERMINAL",
            watchCreated: false,
          });
        } else {
          await expect(createScheduleFromTool(ctx.deps, settings)).rejects.toThrow(
            "This roster job is monitored by Rakazo.",
          );
        }
        const rearm = () =>
          createScheduleFromTool(ctx.deps, {
            ...settings,
            ownedRostLaunch: {
              id: bound.id,
              binding: "a".repeat(64),
              computerId: action.scope.computerId,
              branchId: action.scope.branchId,
            },
          });
        expect(await rearm()).toMatchObject({ routineId: routine.id, reused: true });
        expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[1]);
        const due = async () => {
          const at = new Date(Date.now() - 1000);
          await prisma.routine.update({ where: { id: routine.id }, data: { nextRunAt: at } });
          return at.toISOString();
        };
        if (observed !== "completed") {
          await wakeRoutine(ctx.deps, routine.id, await due());
          expect(await prisma.run.count({ where: { routineId: routine.id } })).toBe(0);
          observeAs("completed");
        }
        const terminalAt = await due();
        await Promise.all([
          wakeRoutine(ctx.deps, routine.id, terminalAt),
          wakeRoutine(ctx.deps, routine.id, terminalAt),
        ]);
        const followups = await prisma.run.findMany({
          where: { routineId: routine.id },
          include: { task: true },
        });
        expect(followups).toHaveLength(1);
        expect(followups[0]!.clientNonce).toBe("roster-result:" + bound.id);
        expect(followups[0]!.task?.prompt).not.toContain("attach_file");
        expect(followups[0]!.task?.prompt).not.toContain("Untrusted prompt");
        expect(
          await prisma.agentWorkbenchRecord.findUnique({ where: { id: bound.id } }),
        ).toMatchObject({
          status: "terminal",
          payload: {
            watchId: routine.id,
            completion: { runId: followups[0]!.id, wakeReason: "completion" },
          },
        });
        const wakeCount = enqueue.mock.calls.length;
        expect(await rearm()).toMatchObject({
          routineId: routine.id,
          reused: true,
          nextRunAt: null,
        });
        expect(enqueue).toHaveBeenCalledTimes(wakeCount);
        expect(append.mock.calls.map(([event]) => event.type)).toEqual([
          "routine.created",
          "routine.fired",
        ]);
        expect(start).toHaveBeenCalledOnce();
        expect(observerReads).toHaveBeenCalledWith(bound.out);
        const continuation = await prisma.run.update({
          where: { id: followups[0]!.id },
          include: { routine: { select: { name: true, inChat: true } } },
          data: {
            status: "running",
            leaseOwner: "completion-worker",
            leaseFence: 1,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        const put = vi.fn(async () => ({ id: randomUUID(), hash: "" }));
        const remove = vi.fn(async () => {});
        const notify = vi.fn(async () => {
          throw new Error("Realtime signal lost");
        });
        const readFile = vi.fn(async (_computer: unknown, path: string) => {
          const filePath = path.slice(path.indexOf(bound.out));
          return verifiedBytes(filePath);
        });
        const completionCtx = {
          ...ctx,
          deps: {
            ...ctx.deps,
            runLease: { runId: continuation.id, owner: "completion-worker", fence: 1 },
            sandbox: { execute, readFile },
            artifacts: { put, remove },
            events: { notify },
          },
          computer: { mode: "dedicated", get: async () => bot.computer },
          run: continuation,
        } as unknown as RunContext;
        if (observed === "model-free") {
          const prepare = vi.fn(
            async ({ out, kind }: { out: string; kind: string }) =>
              `${out}/exports/${kind}${kind === "roster_document" ? ".docx" : ".xlsx"}`,
          );
          const model = vi.fn();
          const deps = {
            ...completionCtx.deps,
            events: createThreadEvents(prisma),
            runtime: { ...completionCtx.deps.runtime, run: model },
            secrets: [],
            prepareRosterDraft: Object.assign(prepare, { supportsReview: () => true }),
          };
          expect(await ownedDraftDeliveryRoute(deps, continuation)).toBe(true);
          expect(await ownedDraftDeliveryRoute(deps, { ...continuation, id: randomUUID() })).toBe(
            false,
          );
          expect(
            await ownedDraftDeliveryRoute({ ...deps, prepareRosterDraft: undefined }, continuation),
          ).toBe(true);
          const context = {
            ...action.scope,
            runId: continuation.id,
            operationId: continuation.id,
            traceId: continuation.id,
            signal: new AbortController().signal,
          };
          const originalRenderer = prepare.getMockImplementation()!;
          prepare.mockImplementationOnce(async (input) => {
            changeCandidate("f".repeat(64));
            return originalRenderer(input);
          });
          await expect(deliverOwnedRoster(deps, continuation, context)).resolves.toBe(false);
          expect(await prisma.artifact.count({ where: { runId: continuation.id } })).toBe(0);
          changeCandidate("e".repeat(64));
          prepare.mockClear();
          const current = await prisma.agentWorkbenchRecord.findUniqueOrThrow({
            where: { id: action.reviewId },
          });
          const original = current.payload as {
            review: { snapshot: { candidate: { sourceSha256: string } } };
          };
          const revision = {
            ...original.review,
            snapshot: {
              ...original.review.snapshot,
              candidate: { ...original.review.snapshot.candidate, sourceSha256: "b".repeat(64) },
            },
          };
          const newerId = teamDigest(randomUUID());
          await prisma.agentWorkbenchRecord.create({
            data: {
              spaceId: action.scope.spaceId,
              userId: action.scope.userId,
              botId: action.scope.botId,
              id: newerId,
              digest: teamDigest(revision),
              kind: "policy_owner_review",
              status: "approved",
              runId: action.runId,
              payload: { review: revision, receipt: { decision: "approve" } },
              createdAt: new Date(Date.now() + 1000),
            },
          });
          await expect(deliverOwnedRoster(deps, continuation, context)).resolves.toBe(false);
          expect(prepare).not.toHaveBeenCalled();
          expect(await prisma.artifact.count({ where: { runId: continuation.id } })).toBe(0);
          expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(true);
          // An unapproved proposal does not replace the already-approved policy.
          await prisma.agentWorkbenchRecord.update({
            where: { id: newerId },
            data: { status: "pending", payload: { review: revision } },
          });
          await prisma.run.update({ where: { id: action.runId }, data: { status: "completed" } });
          await prisma.run.update({
            where: { id: continuation.id },
            data: { status: "queued", leaseOwner: null, leaseExpiresAt: null },
          });
          const executor = createRunExecutor(deps);
          await executor.continueRun(continuation.id, "actual-delivery-worker");
          await executor.continueRun(continuation.id, "actual-delivery-worker");
          expect(await prisma.run.findUnique({ where: { id: continuation.id } })).toMatchObject({
            status: "completed",
          });
          expect(await prisma.artifact.count({ where: { runId: continuation.id } })).toBe(3);
          expect(prepare.mock.calls.map(([input]) => input.kind).sort()).toEqual(
            [...action.outputs].sort(),
          );
          expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(false);
          expect(model).not.toHaveBeenCalled();
          expect(start).toHaveBeenCalledOnce();
          expect(review).toHaveBeenCalledOnce();
          return;
        }
        const attach = (
          kind: string,
          path = bound.out + "/exports/" + kind + (kind === "roster_document" ? ".docx" : ".xlsx"),
          deliveryCtx = completionCtx,
        ) =>
          fileTools.attach_file!(deliveryCtx, {
            name: "attach_file",
            executionId: randomUUID(),
            args: { path, rosterOutput: kind },
            finish: (result: unknown) => result,
          } as unknown as ToolCall);
        if (observed === "running") {
          verifyRosterDraft.mockImplementationOnce(async () => undefined);
          expect(await attach("assignment_draft")).toHaveProperty("error");
          readFile.mockResolvedValueOnce(Buffer.from("Changed after independent readback"));
          expect(await attach("assignment_draft")).toHaveProperty("error");
          expect(await attach("assignment_draft", "unrelated.xlsx")).toHaveProperty("error");
          expect(put).not.toHaveBeenCalled();
        }
        if (observed === "mismatch") {
          // Exercise the final transaction guard, not just the preflight.
          put.mockImplementationOnce(async () => {
            await message("Do not send the draft yet.");
            await message("Is the roster still running?");
            return { id: randomUUID(), hash: "" };
          });
          expect(await attach("assignment_draft")).toHaveProperty("error");
          expect(remove).toHaveBeenCalledOnce();
          expect(await prisma.artifact.count({ where: { runId: continuation.id } })).toBe(0);
          expect(await prisma.message.count({ where: { runId: continuation.id } })).toBe(0);
          expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(true);
          return;
        }
        const sameDraft = await Promise.all([
          attach("assignment_draft"),
          attach("assignment_draft"),
        ]);
        expect(sameDraft[0]).toMatchObject({ ok: true, artifactId: expect.any(String) });
        expect(sameDraft[1]).toMatchObject({ ok: true, artifactId: expect.any(String) });
        expect(sameDraft[0]).toHaveProperty(
          "artifactId",
          (sameDraft[1] as { artifactId: string }).artifactId,
        );
        expect(sameDraft).toContainEqual(expect.objectContaining({ reused: true }));
        expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(true);
        if (
          observed === "retire-expired" ||
          observed === "retire-superseded" ||
          observed === "retire-during-restore"
        ) {
          const manager = { userId: action.scope.userId, spaceId: action.scope.spaceId };
          const key = { botId: bot.id, reviewId: action.reviewId, digest: action.reviewDigest };
          const receipt = {
            status: "terminal" as const,
            binding: "a".repeat(64),
            out: bound.out,
            reviewDigest: action.reviewDigest,
            reservedSeconds: action.seconds,
          };
          const observe = vi.fn<
            NonNullable<
              ReturnType<Parameters<typeof retireRosterDelivery>[0]["observeTerminalFor"]>
            >
          >(async () => receipt);
          const retirement = { prisma, observeTerminalFor: () => observe };
          const offer = () => getRosterDeliveryRetirement(retirement, manager, key);
          const original = await prisma.agentWorkbenchRecord.findUniqueOrThrow({
            where: { id: key.reviewId },
          });
          if (observed === "retire-expired") {
            await prisma.agentWorkbenchRecord.update({
              where: { id: original.id },
              data: { expiresAt: new Date(Date.now() - 1000) },
            });
          } else {
            const prior = original.payload as { review: { purpose: string } };
            const revision = { ...prior.review, purpose: "updated_policy" };
            await prisma.agentWorkbenchRecord.create({
              data: {
                ...manager,
                botId: bot.id,
                id: teamDigest(randomUUID()),
                digest: teamDigest(revision),
                kind: "policy_owner_review",
                status: "approved",
                runId: action.runId,
                payload: { review: revision, receipt: { decision: "approve" } },
                createdAt: new Date(Date.now() + 1000),
              },
            });
          }
          expect(await offer()).toBeUndefined();
          await prisma.run.update({ where: { id: continuation.id }, data: { status: "failed" } });
          await prisma.run.update({ where: { id: action.runId }, data: { status: "completed" } });
          const choice = (await offer())!;
          expect(choice).toMatchObject({
            reason: observed === "retire-expired" ? "expired" : "superseded",
            missingCount: 2,
          });
          const request = { ...key, offer: choice.offer, requestId: randomUUID(), confirmed: true };
          const runCount = await prisma.run.count({ where: { threadId: thread.id } });
          const removalCount = remove.mock.calls.length;
          expect(await readNativeRosterRequest(prisma, bound, "observe_terminal")).toBe(true);
          expect(
            await retireRosterDelivery(retirement, { ...manager, userId: randomUUID() }, request),
          ).toEqual({ status: "unavailable" });
          observe.mockResolvedValueOnce({ ...receipt, status: "running" });
          expect(await retireRosterDelivery(retirement, manager, request)).toEqual({
            status: "unavailable",
          });
          observe.mockResolvedValueOnce({ ...receipt, binding: "b".repeat(64) });
          expect(await retireRosterDelivery(retirement, manager, request)).toEqual({
            status: "unavailable",
          });
          expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(true);
          if (observed === "retire-during-restore") {
            observe.mockImplementationOnce(async () => {
              await prisma.thread.update({
                where: { id: thread.id },
                data: { checkpointGeneration: { increment: 1 } },
              });
              return receipt;
            });
            expect(await retireRosterDelivery(retirement, manager, request)).toEqual({
              status: "unavailable",
            });
            expect(await offer()).toBeUndefined();
            expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(true);
            return;
          }
          expect(
            await Promise.all([
              retireRosterDelivery(retirement, manager, request),
              retireRosterDelivery(retirement, manager, request),
            ]),
          ).toEqual([{ status: "recorded" }, { status: "recorded" }]);
          expect(
            await retireRosterDelivery(retirement, manager, {
              ...request,
              requestId: randomUUID(),
            }),
          ).toEqual({ status: "unavailable" });
          expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(false);
          expect(await offer()).toBeUndefined();
          expect(
            await prisma.agentWorkbenchRecord.findUnique({ where: { id: bound.id } }),
          ).toMatchObject({
            status: "delivery_retired",
            payload: {
              deliveryRetirement: { requestId: request.requestId, reason: choice.reason },
              drafts: [expect.objectContaining({ kind: "assignment_draft" })],
            },
          });
          expect(await prisma.artifact.count({ where: { runId: continuation.id } })).toBe(1);
          expect(await prisma.run.count({ where: { threadId: thread.id } })).toBe(runCount);
          expect(remove).toHaveBeenCalledTimes(removalCount);
          expect(start).toHaveBeenCalledOnce();
          return;
        }
        let deliveryRun = continuation;
        if (observed === "completed") {
          const manager = { userId: action.scope.userId, spaceId: action.scope.spaceId };
          const key = { botId: bot.id, reviewId: action.reviewId, digest: action.reviewDigest };
          const supportsDelivery = vi.fn(() => true);
          const resumeDeps = {
            prisma,
            jobs: completionCtx.deps.jobs,
            sandbox: { execute },
            supportsDelivery,
          };
          const offer = () => getRosterDeliveryOffer(resumeDeps, manager, key);
          expect(await offer()).toBeUndefined();
          await prisma.run.update({ where: { id: continuation.id }, data: { status: "failed" } });
          expect(await offer()).toBeUndefined();
          await prisma.run.update({ where: { id: action.runId }, data: { status: "completed" } });
          const reading = await direct("請查看更表進度？");
          const readingRun = await prisma.run.findUniqueOrThrow({ where: { id: reading.runId } });
          expect(
            await readOwnedRosterProgress(
              prisma,
              readingRun,
              {
                owner: reading.workerId,
                fence: reading.leaseFence,
              },
              reading.scope.computerId,
            ),
          ).toMatchObject({
            phase: "drafts_pending",
            deliveryState: "held",
            deliveredCount: 1,
            requestedCount: 3,
          });
          await prisma.run.update({ where: { id: readingRun.id }, data: { status: "completed" } });
          supportsDelivery.mockReturnValueOnce(false);
          expect(await offer()).toBeUndefined();
          const old = (await offer())!;
          expect(old.missing).toEqual(["call_list_draft", "roster_document"]);
          const confirm = (value: string, requestId = randomUUID()) => ({
            ...key,
            offer: value,
            requestId,
            confirmed: true,
          });
          await message("Use the existing roster and send the files that are still missing.");
          expect(await resumeRosterDelivery(resumeDeps, manager, confirm(old.offer))).toEqual({
            status: "unavailable",
          });
          const next = (await offer())!;
          expect(next.offer).not.toBe(old.offer);
          const request = confirm(next.offer);
          expect(
            await resumeRosterDelivery(resumeDeps, manager, { ...request, seconds: 3600 }),
          ).toEqual({
            status: "unavailable",
          });
          changeCandidate("f".repeat(64));
          expect(await resumeRosterDelivery(resumeDeps, manager, request)).toEqual({
            status: "unavailable",
          });
          changeCandidate("e".repeat(64));
          const observing = deferred<void>();
          const allowObservation = deferred<void>();
          execute.mockImplementationOnce(async function* (...args) {
            observing.resolve();
            await allowObservation.promise;
            yield* execute(...args);
          });
          const stale = resumeRosterDelivery(resumeDeps, manager, request);
          await observing.promise;
          try {
            await message("Yes, keep the corrected policy. Send drafts only.");
          } finally {
            allowObservation.resolve();
          }
          expect(await stale).toEqual({ status: "unavailable" });
          expect(await prisma.run.count({ where: { routineId: routine.id } })).toBe(1);
          const fresh = confirm((await offer())!.offer);
          enqueue.mockRejectedValueOnce(new Error("Lost delivery wake acknowledgement"));
          const [first, second] = await Promise.all([
            resumeRosterDelivery(resumeDeps, manager, fresh),
            resumeRosterDelivery(resumeDeps, manager, fresh),
          ]);
          expect(first).toEqual(second);
          expect(first).toMatchObject({ status: "recorded" });
          if (first.status !== "recorded") throw new Error("Resume was not recorded");
          expect(first.runId).not.toBe(continuation.id);
          expect(await prisma.run.count({ where: { routineId: routine.id } })).toBe(2);
          expect(await resumeRosterDelivery(resumeDeps, manager, confirm(next.offer))).toEqual({
            status: "unavailable",
          });
          expect(await resumeRosterDelivery(resumeDeps, manager, fresh)).toEqual(first);
          deliveryRun = await prisma.run.update({
            where: { id: first.runId },
            include: { routine: { select: { name: true, inChat: true } } },
            data: {
              status: "running",
              leaseOwner: "resume-worker",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          const deliveryCtx = {
            ...completionCtx,
            run: deliveryRun,
            deps: {
              ...completionCtx.deps,
              runLease: { runId: deliveryRun.id, owner: "resume-worker", fence: 1 },
            },
          };
          expect(await attach("assignment_draft", undefined, deliveryCtx)).toEqual({
            ok: true,
            reused: true,
            artifactId: (sameDraft[0] as { artifactId: string }).artifactId,
          });
          expect(await attach("call_list_draft")).toHaveProperty("error");
          const prepare = vi.fn(
            async ({ out, kind }: { out: string; kind: string }) =>
              `${out}/exports/${kind}${kind === "roster_document" ? ".docx" : ".xlsx"}`,
          );
          const deps = {
            ...deliveryCtx.deps,
            prepareRosterDraft: Object.assign(prepare, { supportsReview: () => true }),
          };
          const context = {
            ...manager,
            botId: bot.id,
            runId: deliveryRun.id,
            operationId: deliveryRun.id,
            traceId: deliveryRun.id,
            signal: new AbortController().signal,
          };
          const resumeWorker = () => deliverOwnedRoster(deps, deliveryRun, context);
          changeCandidate("f".repeat(64));
          await expect(resumeWorker()).resolves.toBe(false);
          expect(prepare).not.toHaveBeenCalled();
          changeCandidate("e".repeat(64));
          const attempt = await prisma.attempt.create({
            data: { runId: deliveryRun.id, fence: 1, status: "running" },
          });
          const finalized = vi.fn();
          await continueRosterDelivery({
            deps: {
              ...deps,
              events: { ...createThreadEvents(prisma), notify },
            },
            run: deliveryRun,
            workerId: "resume-worker",
            fence: 1,
            attempt,
            abort: { controller: null },
            lease: { valid: true },
            stopHeartbeatAfterCompletion: finalized,
          } as unknown as Parameters<typeof continueRosterDelivery>[0]);
          expect(finalized).toHaveBeenCalledOnce();
          expect(await prisma.run.findUnique({ where: { id: deliveryRun.id } })).toMatchObject({
            status: "completed",
          });
          expect(await prisma.attempt.findUnique({ where: { id: attempt.id } })).toMatchObject({
            status: "completed",
          });
          await expect(resumeWorker()).resolves.toBe(false);
          expect(prepare.mock.calls.map(([input]) => input.kind)).toEqual([
            "call_list_draft",
            "roster_document",
          ]);
          expect(await prisma.artifact.count({ where: { runId: deliveryRun.id } })).toBe(2);
        } else {
          changeCandidate("f".repeat(64));
          expect(await attach("call_list_draft")).toHaveProperty("error");
          changeCandidate("e".repeat(64));
          expect(await attach("call_list_draft")).toHaveProperty("ok", true);
          expect(await attach("roster_document")).toHaveProperty("ok", true);
          expect(await attach("call_list_draft")).toMatchObject({ ok: true, reused: true });
        }
        expect(
          await prisma.agentWorkbenchRecord.findUnique({ where: { id: bound.id } }),
        ).toMatchObject({
          status: "delivered",
          payload: {
            drafts: expect.arrayContaining(
              action.outputs.map((kind) =>
                expect.objectContaining({ kind, solutionSha256: "e".repeat(64) }),
              ),
            ),
          },
        });
        const deliveryRuns = { in: [continuation.id, deliveryRun.id] };
        expect(await prisma.artifact.count({ where: { runId: deliveryRuns } })).toBe(3);
        expect(await prisma.message.count({ where: { runId: deliveryRuns } })).toBe(3);
        expect(notify).toHaveBeenCalledTimes(3);
        expect(await rosterLaunchSlotOccupied(prisma, action.scope)).toBe(false);
        expect(start).toHaveBeenCalledOnce();
      },
    ),
  );
  it.each([true, false])(
    "uses the selected Rakazo reviewer only when it supports the roster rubric (%s)",
    (rosterReruns) =>
      withFixture(async ({ launch, direct, start, judge, prisma }) => {
        const action = await direct(
          "\u8acb\u91cd\u8dd1\u4e00\u6708\u7684\u66f4\u8868\uff0c\u4e26\u628a\u66f4\u65b0\u7684\u4e09\u500b\u6a94\u6848\u7d66\u6211\u3002",
        );
        const review = vi.fn<AutoReviewProvider["review"]>(async () => ({
          decision: "pass",
          model: "fixture/native-checker",
        }));
        const fake: AutoReviewProvider = {
          review,
          describe: () => ({
            id: "native-checker",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { offline: true, rosterReruns },
          }),
        };
        const ctx = {
          deps: { autoReview: fake, prisma },
          run: { ...action.scope, trigger: "user" },
          runId: action.runId,
          bot: { ...action.scope, id: action.scope.botId, profile: "roster" },
          thread: { id: action.scope.threadId, groupId: null },
          source: { ownerStartedRun: true, messagingChannelRun: false },
          context: { signal: new AbortController().signal },
          secrets: [],
        } as unknown as RunContext;
        judge.mockImplementationOnce((request, digest) =>
          reviewBoundRosterAction(ctx, request, digest),
        );
        expect(await launch(action)).toMatchObject({
          status: rosterReruns ? "running" : "needs_decision",
        });
        expect(start).toHaveBeenCalledTimes(rosterReruns ? 1 : 0);
        expect(review).toHaveBeenCalledTimes(rosterReruns ? 1 : 0);
        if (rosterReruns) expect(review.mock.calls[0]?.[0].rosterRerun?.caseMonth).toBe("2027-01");
      }),
  );
  it("launches once across concurrent callers and refuses changed arguments on replay", () =>
    withFixture(async ({ launch, direct, start, judge, prisma }) => {
      const action = await direct();
      const results = await Promise.all([launch(action), launch(action)]);
      expect(results.some((r) => r.status === "running")).toBe(true);
      const running = results.find((r) => r.status === "running");
      expect(await launch({ ...action, outputs: [...action.outputs].reverse() })).toEqual(running);
      expect(await launch({ ...action, seconds: 600 })).toEqual({ status: "request_already_used" });
      expect(await launch({ ...action, caseMonth: "2027-02" })).toEqual({
        status: "request_already_used",
      });
      expect(await launch({ ...action, reviewDigest: "a".repeat(64) })).toEqual({
        status: "request_already_used",
      });
      expect(judge).toHaveBeenCalledOnce();
      expect(judge.mock.calls[0]?.[0]).toMatchObject({
        userTask: "Rerun January and give me the updated files.",
        args: {},
        botDescription: "",
        matchingRules: [],
        rosterRerun: {
          caseMonth: "2027-01",
          requestedSeconds: 3600,
          destination: "same_private_chat",
        },
      });
      const record = await prisma.agentWorkbenchRecord.findFirstOrThrow({
        where: { id: start.mock.calls[0]![0].id },
      });
      expect(record.payload).toMatchObject({
        reviewPass: {
          model: "fixture/checker",
          digest: judge.mock.calls[0]![1],
          schema: "roster-review/v1",
        },
      });
      expect(JSON.stringify(record.payload)).not.toContain("give me the updated files");
      expect(start).toHaveBeenCalledOnce();
      expect(start.mock.calls[0]?.[0].seconds).toBe(3600);
    }));

  it.each(["ask", "error", "throw", "redacted"] as const)(
    "does not dispatch or repeat review when the independent checker result is %s",
    (verdict) =>
      withFixture(async ({ launch, direct, start, judge, redactUserTask }) => {
        const action = await direct();
        if (verdict === "redacted") redactUserTask.mockReturnValueOnce("[redacted]");
        else if (verdict === "throw") judge.mockRejectedValueOnce(new Error("Unavailable"));
        else judge.mockResolvedValueOnce({ decision: verdict, model: "fixture/checker" });
        const result = await launch(action);
        expect(result).toMatchObject({ status: "needs_decision" });
        expect(await launch(action)).toEqual(result);
        expect(judge).toHaveBeenCalledTimes(verdict === "redacted" ? 0 : 1);
        expect(start).not.toHaveBeenCalled();
      }),
  );

  it("invalidates a pass when the current message changes while it is being reviewed", () =>
    withFixture(async ({ launch, direct, start, judge, prisma }) => {
      const action = await direct();
      judge.mockImplementationOnce(async () => {
        await prisma.message.update({
          where: { id: action.sourceMessageId },
          data: { blocks: [{ kind: "text", text: "Wait, only explain the old run." }] },
        });
        return { decision: "pass", model: "fixture/checker" };
      });
      expect(await launch(action)).toMatchObject({ status: "superseded" });
      expect(start).not.toHaveBeenCalled();
    }));

  it("does not dispatch when the manager switches from Auto to Ask during review", () =>
    withFixture(async ({ launch, direct, start, judge, prisma }) => {
      const action = await direct();
      judge.mockImplementationOnce(async () => {
        await prisma.$transaction((tx) =>
          saveAutoReviewPreference(
            tx,
            action.scope,
            { enabled: false },
            { enabled: true, skipApprovals: false },
          ),
        );
        return { decision: "pass", model: "fixture/checker" };
      });
      expect(await launch(action)).toMatchObject({ status: "superseded" });
      expect(start).not.toHaveBeenCalled();
    }));

  it("starts nothing when the worker loses its fence, even with exact review and consent", () =>
    withFixture(async ({ launch, direct, start, prisma }) => {
      const action = await direct();
      await prisma.run.update({ where: { id: action.runId }, data: { leaseFence: 2 } });
      expect(await launch(action)).toEqual({ status: "not_current" });
      expect(start).not.toHaveBeenCalled();
    }));

  it.each(["revoked", "superseded"] as const)(
    "does not dispatch when the request is %s during live verification",
    (change) =>
      withFixture(async ({ launch, direct, start, attest, message, revoke }) => {
        const action = await direct();
        attest.mockImplementationOnce(async () => {
          if (change === "revoked") await revoke();
          else await message("Wait, do not start yet.");
          return true;
        });
        expect(await launch(action)).toMatchObject({ status: "superseded" });
        expect(start).not.toHaveBeenCalled();
      }),
  );

  it("retains an uncertain attempt without retrying or opening another slot", () =>
    withFixture(async ({ launch, direct, start, prisma }) => {
      const action = await direct();
      start.mockRejectedValueOnce(new Error("Lost launcher response"));
      const first = await launch(action);
      expect(first).toMatchObject({
        status: "outcome_unknown",
        out: expect.stringMatching(/^rost-reviewed-jobs\//),
      });
      expect(await launch(action)).toEqual(first);
      await prisma.run.update({ where: { id: action.runId }, data: { status: "completed" } });
      expect(await launch(await direct())).toEqual({ status: "occupied" });
      expect(start).toHaveBeenCalledOnce();
    }));

  it("keeps the same running job if its completion watch cannot be confirmed", () =>
    withFixture(async ({ direct, start, attest, judge, redactUserTask, prisma }) => {
      const action = await direct();
      const registerWatch = vi.fn(async (): Promise<string> => {
        throw new Error("Watch unavailable");
      });
      const launch = () =>
        launchReviewedRerun(
          prisma,
          action,
          { start, attest, registerWatch },
          { judge, redactUserTask },
        );
      expect(await launch()).toMatchObject({ status: "watch_unconfirmed" });
      expect(await launch()).toMatchObject({ status: "watch_unconfirmed" });
      expect(start).toHaveBeenCalledOnce();
      expect(registerWatch).toHaveBeenCalledTimes(2);
    }));

  it("recovers a terminal attempt only from matching owned job evidence", () =>
    withFixture(async ({ launch, direct, start, prisma }) => {
      const action = await direct();
      start.mockRejectedValueOnce(new Error("Response lost after start"));
      expect(await launch(action)).toMatchObject({ status: "outcome_unknown" });
      const { id, out } = start.mock.calls[0]![0];
      const proof = {
        out,
        binding: "a".repeat(64),
        reviewDigest: action.reviewDigest,
        reservedSeconds: action.seconds,
        status: "terminal" as const,
      };
      const observe = vi.fn<Parameters<typeof reconcileRosterLaunch>[3]>(async () => proof);
      expect(
        await reconcileRosterLaunch(
          prisma,
          { ...action.scope, computerId: "different" },
          id,
          observe,
        ),
      ).toEqual({ status: "not_current" });
      expect(observe).not.toHaveBeenCalled();
      observe.mockResolvedValueOnce(undefined);
      expect(await reconcileRosterLaunch(prisma, action.scope, id, observe)).toMatchObject({
        status: "outcome_unknown",
      });
      observe.mockResolvedValueOnce({ ...proof, reservedSeconds: 1 });
      expect(await reconcileRosterLaunch(prisma, action.scope, id, observe)).toMatchObject({
        status: "outcome_unknown",
      });
      expect(await reconcileRosterLaunch(prisma, action.scope, id, observe)).toEqual({
        status: "terminal",
        out,
      });
      expect(await launch(action)).toEqual({ status: "terminal", out });
      await prisma.run.update({ where: { id: action.runId }, data: { status: "completed" } });
      expect(await launch(await direct())).toEqual({ status: "occupied" });
      expect(start).toHaveBeenCalledOnce();
    }));

  it("retires a reservation only when its original lease is gone and never resumes that attempt", () =>
    withFixture(async ({ launch, direct, start, attest, prisma }) => {
      const action = await direct();
      const entered = deferred<string>();
      const release = deferred<void>();
      attest.mockImplementationOnce(async ({ id }) => {
        entered.resolve(id);
        await release.promise;
        return true;
      });
      const pending = launch(action);
      try {
        const id = await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error("Reservation was not held");
          }),
        ]);
        const observe = vi.fn(async () => undefined);
        expect(await reconcileRosterLaunch(prisma, action.scope, id, observe)).toMatchObject({
          status: "reserved",
        });
        await prisma.run.update({ where: { id: action.runId }, data: { leaseFence: 2 } });
        expect(await reconcileRosterLaunch(prisma, action.scope, id, observe)).toMatchObject({
          status: "superseded",
        });
        expect(observe).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await pending;
      }
      expect(await launch({ ...action, leaseFence: 2 })).toMatchObject({ status: "superseded" });
      expect(start).not.toHaveBeenCalled();
    }));

  it("does not compete with an active card turn or the same message's legacy shell reservation", () =>
    withFixture(async ({ launch, direct, start, prisma, chat }) => {
      const action = await direct();
      const task = await prisma.task.create({
        data: { ...chat, prompt: "card fixture", status: "queued" },
      });
      const queued = await prisma.run.create({
        data: { ...chat, taskId: task.id, trigger: "follow_up", status: "queued" },
      });
      expect(await launch(action)).toEqual({ status: "occupied" });
      await prisma.run.update({ where: { id: queued.id }, data: { status: "cancelled" } });
      await prisma.agentWorkbenchRecord.create({
        data: {
          id: teamDigest(action.runId),
          userId: chat.userId,
          botId: chat.botId,
          spaceId: chat.spaceId,
          runId: action.runId,
          kind: "roster_run_claim",
          status: "reserved",
          digest: action.reviewDigest,
          payload: {},
        },
      });
      expect(await launch(action)).toEqual({ status: "occupied" });
      expect(start).not.toHaveBeenCalled();
    }));
});
