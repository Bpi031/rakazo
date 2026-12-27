import { randomUUID } from "node:crypto";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { Actor, RosterRequestedDuration, RosterRerunSettings } from "@rakazo/contracts";
import { rosterCaseMonth } from "@rakazo/contracts";
import { isOwnedTimedRosterRun } from "@rakazo/core";
import type { Prisma, PrismaClient, Run } from "@rakazo/db";
import { checkpointThreadLock, readJsonColumn, readMessageBlocks } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { toComputerRef } from "../computers/screens/computer-support.js";
import { readRostConflictStatus } from "../rost-conflict-status.js";
import { managerRole, teamDigest } from "../teams/team-policy.js";
import { memberScope } from "../teams/team-storage.js";
import { PolicyFileRejection, policyFileRejection } from "./policy-file-rejection.js";
import type { rosterPreferenceRequest, rosterRunRequest } from "./policy-workflow-input.js";
import {
  cwd,
  hex,
  name,
  policyWorkflowInput,
  relative,
  rosterDelegationRequest,
  rosterMinutes,
  timedRosterRequestFor,
} from "./policy-workflow-input.js";
import { managerChatPolicy } from "./policy-workflow-tool.js";
import type { QualifiedRosterDraftVerifier, RosterDraftReview } from "./roster-delivery.js";
import { rosterCardProgress } from "./roster-launch.js";
import { rosterLaunchSlotOccupied } from "./roster-launch-slot.js";
import {
  changedRules,
  reviewedRuleFingerprint,
  ruleComparison,
  sameRuleSet,
} from "./rule-delta.js";
import type { RuleTurn } from "./rule-intent.js";
import {
  appliesTo,
  hasMonthlyTasks,
  readRuleTasks,
  ruleTasksBlockRun,
} from "./rule-task-records.js";
import {
  claimChatRerun,
  delegatedDuration,
  maximumMinutes,
  readRosterRerunDelegation,
  reviewScope,
  runHints,
  setRerunDefault,
  writeRosterRerunDelegation,
} from "./solve-memory.js";
import { jobReport } from "./verified-job.js";

export {
  managerChatPolicy,
  policyWorkflowInstruction,
  policyWorkflowTools,
} from "./policy-workflow-tool.js";

import {
  amendmentDigest,
  amendmentHelper,
  applicationId,
  helperDigest,
  latestReview,
  priorityHelper,
  relaxationDigest,
  relaxationHelper,
  reviewHelperMatches,
  reviewStatus,
  rosterCalendarHelper,
  sourceReviewHelper,
} from "./policy-workflow-helpers.js";

export {
  policyOwnerDecision,
  policyWorkflowInput,
  rosterDelegationRequest,
  rosterPreferenceRequest,
  rosterRunRequest,
} from "./policy-workflow-input.js";

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const workflowResult = z.record(z.string(), z.unknown());
const appliedException = z.object({
  status: z.literal("applied"),
  decisionId: z.string().regex(/^decision_[a-f0-9]{24}$/),
  ledgerSha256: hex,
  policy: relative,
  workingDirectory: cwd,
  solveStarted: z.literal(false),
  backgroundLedgerSupported: z.literal(false),
  action: z.string().optional(),
});
type Data = z.infer<typeof workflowResult>;
const reviewPayload = z.looseObject({
  review: z.looseObject({
    kind: z.enum(["amendment", "relaxation"]).optional(),
    helperDigest: z.string(),
    computerId: z.string().nullable(),
    capture: z.looseObject({ policy: relative, workingDirectory: cwd }),
    snapshot: z.looseObject({
      candidate: z.looseObject({ sourceSha256: z.string() }),
    }),
    author: z.string(),
    purpose: z.string(),
    ruleIds: z.array(name).optional(),
    suggestedMinutes: rosterMinutes.optional(),
    deadlineUtc: z.number().optional(),
    managerRequest: z
      .object({
        subject: z.string(),
        messageId: z.string(),
        runId: z.string(),
        mode: z.literal("manager_chat"),
      })
      .optional(),
  }),
  receipt: z.looseObject({ decision: z.enum(["approve", "reject"]) }).optional(),
});
const diagnosisPayload = z.looseObject({
  status: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  policyModelStatus: z.string().nullable().optional(),
  snapshot: z.unknown().optional(),
  requestDigest: hex.optional(),
  request: z.unknown().optional(),
});
// Older receipts omit the proof summary. Never override contrary evidence.
function provedDiagnosis(evidence: z.infer<typeof diagnosisPayload>) {
  return (
    evidence.status === "infeasible" &&
    (evidence.exitCode === undefined || evidence.exitCode === 0) &&
    (evidence.policyModelStatus === undefined || evidence.policyModelStatus === "infeasible")
  );
}
const conflictReviewPayload = z.looseObject({
  diagnosisId: z.string(),
  deadlineUtc: z.number().finite(),
  diagnosis: z.looseObject({
    status: z.literal("infeasible"),
    policy: relative,
    workingDirectory: cwd,
    evidenceSha256: hex,
  }),
});
function storedPayload<T extends z.ZodType>(schema: T, row: { id: string; payload: unknown }) {
  return readJsonColumn(
    schema,
    row.payload,
    { table: "agent_workbench_records", column: "payload", id: row.id },
    "reject",
  );
}

function applicationState(id: string, status: string) {
  return {
    id,
    status,
    solveStarted: false,
    computeAllowanceGranted: false,
    relaxationAuthorityGranted: false,
    action:
      status === "applied"
        ? "The approved exception was applied. Do not apply it again."
        : "Application already claimed; inspect its ledger and receipt. Never retry after an uncertain result.",
  };
}

function staleTurn(id: string) {
  return {
    status: "stale",
    id,
    policyApprovalGranted: false,
    relaxationAuthorityGranted: false,
    computeAllowanceGranted: false,
    backgroundSupported: false,
    solveStarted: false,
  } as const;
}

function sameCheckpoint(run: Run, context: Awaited<ReturnType<typeof reviewScope>>) {
  return (
    !!context &&
    context.scope.threadId === run.threadId &&
    context.scope.branchId === run.branchId &&
    context.scope.checkpointGeneration === run.checkpointGeneration
  );
}

function activeBranch(run: Run) {
  return {
    userId: run.userId,
    spaceId: run.spaceId,
    botId: run.botId,
    threadId: run.threadId,
    branchId: run.branchId,
    checkpointGeneration: run.checkpointGeneration,
    thread: {
      activeBranchId: run.branchId,
      checkpointGeneration: run.checkpointGeneration,
      checkpointBlocked: false,
    },
  };
}

async function lockCurrentTurn(tx: Prisma.TransactionClient, run: Run) {
  await checkpointThreadLock(tx, run.threadId);
  return tx.run.findFirst({
    where: { id: run.id, ...activeBranch(run), status: "running" },
    select: { id: true },
  });
}

export class PolicyWorkflow {
  constructor(
    private deps: {
      prisma: PrismaClient;
      sandbox: Pick<SandboxProvider, "execute">;
      supportsOwnedRerun?: QualifiedRosterDraftVerifier["supportsReview"];
      ownsRosterBoundary?: (scope: Omit<RosterDraftReview, "reviewDigest">) => boolean;
    },
  ) {}
  private allowsDelegation(scope: Omit<RosterDraftReview, "reviewDigest">, digest: string) {
    return this.deps.supportsOwnedRerun?.({ ...scope, reviewDigest: digest }) ?? true;
  }
  private async owned(
    actor: Actor,
    botId: string,
    db: Prisma.TransactionClient = this.deps.prisma,
  ) {
    const scope = await memberScope(db, actor.userId, actor.spaceId);
    if (!managerRole(scope.role)) throw new Error("Policy-owner manager role required");
    const bot = await db.bot.findFirstOrThrow({
      where: {
        id: botId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        archivedAt: null,
      },
      include: { computer: true },
    });
    if (
      bot.profile === "general" ||
      bot.computer?.scope !== "dedicated" ||
      bot.computer.state !== "running" ||
      !bot.computer.providerRef
    )
      throw new Error("An existing private manager computer is required");
    return { bot, scope };
  }
  private async execute(
    actor: Actor,
    botId: string,
    input: Data,
    expectedComputerId?: string | null,
  ) {
    const { bot } = await this.owned(actor, botId);
    if (
      expectedComputerId !== undefined &&
      (!expectedComputerId || expectedComputerId !== bot.computerId || bot.computerSwitching)
    )
      throw new Error("Reviewed computer changed");
    const operation = z.string().parse(input.operation);
    const timeout =
      input.operation === "capture_amendment"
        ? 240_000
        : ["diagnose", "capture_relaxation"].includes(operation)
          ? (z.number().positive().parse(input.seconds) + 240) * 1000
          : 100_000;
    const codeSource =
      operation === "capture_roster_month"
        ? rosterCalendarHelper()
        : input.operation === "capture_amendment"
          ? amendmentHelper()
          : operation.endsWith("_relaxation")
            ? relaxationHelper()
            : sourceReviewHelper();
    let stdout = "";
    let code: number | undefined;
    for await (const event of this.deps.sandbox.execute(
      toComputerRef(bot.computer!),
      {
        argv: [
          "/opt/office-python/bin/python3",
          "-I",
          "-c",
          codeSource,
          Buffer.from(JSON.stringify(input)).toString("base64"),
          Buffer.from(priorityHelper()).toString("base64"),
          ...(input.operation === "capture_amendment"
            ? [Buffer.from(sourceReviewHelper()).toString("base64")]
            : []),
        ],
        cwd: "/home/rakazo",
        timeoutMs: timeout,
        unsetEnv: ["PYTHONPATH", "PYTHONHOME", "LD_PRELOAD"],
      },
      {
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId,
        operationId: "policy-workflow:" + randomUUID(),
        traceId: "policy-workflow",
        signal: AbortSignal.timeout(timeout + 5000),
      },
    )) {
      if (event.type === "stdout") {
        stdout += event.data;
        if (Buffer.byteLength(stdout) > 4 * 1024 ** 2) throw new Error("Policy review output cap");
      }
      if (event.type === "exit") code = event.code;
    }
    const value = workflowResult.parse(JSON.parse(stdout));
    if (code !== 0 || value.error) {
      if (operation === "capture" || operation === "capture_amendment") {
        const rejected = policyFileRejection(code, value.error);
        if (rejected) throw rejected;
      }
      throw new Error(typeof value.error === "string" ? value.error : "Policy workflow failed");
    }
    return { value, computerId: bot.computerId };
  }
  private async load(
    actor: Actor,
    id: string,
    allowHistory = false,
    db: Prisma.TransactionClient = this.deps.prisma,
  ) {
    hex.parse(id);
    const row = await db.agentWorkbenchRecord.findFirstOrThrow({
      where: {
        id,
        userId: actor.userId,
        spaceId: actor.spaceId,
        kind: "policy_owner_review",
      },
    });
    const { bot, scope: membership } = await this.owned(actor, row.botId, db);
    const payload = storedPayload(reviewPayload, row);
    if (row.digest !== teamDigest(payload.review))
      throw new Error("Review identity/version changed");
    const helperCurrent = reviewHelperMatches(
      payload.review.helperDigest,
      payload.review.kind === "relaxation"
        ? relaxationDigest()
        : payload.review.kind === "amendment"
          ? amendmentDigest()
          : helperDigest(),
    );
    const context = helperCurrent
      ? await this.currentContext(db, actor, row, payload.review)
      : undefined;
    const current = !!context;
    if (!current && !allowHistory) throw new Error("Review identity/version changed");
    return { row, payload, current, context, bot, membership };
  }
  private async currentContext(
    db: Prisma.TransactionClient,
    actor: Actor,
    row: Parameters<typeof reviewScope>[1],
    review: z.infer<typeof reviewPayload>["review"],
  ) {
    const latest = await latestReview(
      db,
      actor,
      row.botId,
      review.capture,
      review.kind === "relaxation",
    );
    if (latest?.id !== row.id || latest.digest !== row.digest || latest.status !== row.status)
      return;
    return reviewScope(db, row, review.computerId);
  }
  private async requireConflictBranch(
    run: Run,
    evidenceRunId: string | null,
    db: Prisma.TransactionClient = this.deps.prisma,
  ) {
    if (
      !evidenceRunId ||
      !(await db.run.findFirst({
        where: { id: evidenceRunId, ...activeBranch(run) },
        select: { id: true },
      }))
    )
      throw new Error("Conflict evidence is not current on this checkpoint branch");
  }
  private async publishReview(
    run: Run,
    id: string,
    review: Data,
    status: "pending" | "checked",
    expiresAt: Date | null,
    reservation?: { claimId: string; flowId: string },
  ) {
    await this.deps.prisma.$transaction(async (tx) => {
      if (!(await lockCurrentTurn(tx, run)))
        throw new Error("Review belongs to an inactive checkpoint or turn");
      if (reservation) {
        const claimed = await tx.agentWorkbenchRecord.updateMany({
          where: { id: reservation.claimId, runId: run.id, status: "running" },
          data: { status: "completed" },
        });
        const flow = await tx.agentWorkbenchRecord.updateMany({
          where: { id: reservation.flowId, status: "reviewing" },
          data: { status: "reviewed" },
        });
        if (claimed.count !== 1 || flow.count !== 1)
          throw new Error("Conflict reservation changed");
      }
      await tx.agentWorkbenchRecord.create({
        data: {
          id,
          userId: run.userId,
          spaceId: run.spaceId,
          botId: run.botId,
          runId: run.id,
          kind: "policy_owner_review",
          status,
          digest: teamDigest(review),
          payload: json({ review }),
          expiresAt,
        },
      });
    });
  }
  async get(actor: Actor, id: string, includeDelegation = false) {
    const { row, payload, current, context, bot } = await this.load(actor, id, true);
    const approvalMode = managerChatPolicy() ? "manager_chat" : "owner_review";
    if (!current)
      return {
        id,
        botId: row.botId,
        digest: row.digest,
        expiresAt: row.expiresAt,
        approvalMode,
        historical: true as const,
        status: "historical",
        recordedStatus: row.status,
        policyApprovalGranted: false,
        solveStarted: false,
      };
    const canRequestRun =
      approvalMode === "owner_review" &&
      maximumMinutes() > 0 &&
      payload.review.kind !== "relaxation" &&
      bot.profile === "roster" &&
      !!context;
    const timedRunAvailable =
      canRequestRun &&
      !!context &&
      this.deps.supportsOwnedRerun?.({ ...context.scope, reviewDigest: row.digest }) === true;
    const hints =
      timedRunAvailable && ["pending", "approved"].includes(row.status)
        ? await bestEffort(
            "load optional roster timing hints",
            runHints(
              this.deps.prisma,
              row,
              payload.review.computerId,
              payload.review.snapshot.candidate,
              undefined,
              context,
            ),
          )
        : undefined;
    const runOffered =
      timedRunAvailable && (row.status !== "pending" || hints?.currentForReruns !== false);
    const delegateHere =
      includeDelegation &&
      runOffered &&
      context &&
      this.allowsDelegation(context.scope, row.digest) &&
      bot.profile === "roster" &&
      (row.status === "pending" || (row.status === "approved" && hints?.currentForReruns === true));
    const grant =
      delegateHere && row.status === "approved"
        ? await readRosterRerunDelegation(this.deps.prisma, context.scope, row)
        : undefined;
    const status = await reviewStatus(this.deps.prisma, row, payload.review.kind === "relaxation");
    return {
      id,
      botId: row.botId,
      digest: row.digest,
      status,
      expiresAt: row.expiresAt,
      approvalMode,
      historical: false as const,
      review: payload.review,
      ...(payload.review.purpose === "rule_change"
        ? { ruleChanges: ruleComparison(payload.review.snapshot, payload.review.ruleIds) }
        : {}),
      timedRunAvailable: runOffered && (status === "approved" || status === "pending"),
      runUnavailable: canRequestRun && !runOffered,
      runPhase:
        context && row.status === "approved" && bot.profile === "roster"
          ? await bestEffort(
              "read the reviewed run receipt",
              rosterCardProgress(this.deps.prisma, context.scope, row.digest),
            )
          : undefined,
      maximumMinutes: maximumMinutes(),
      hints,
      ...(delegateHere && (status === "approved" || status === "pending")
        ? {
            rerunConsent: {
              grant: grant
                ? {
                    caseMonth: grant.caseMonth,
                    preferredSeconds: grant.preferredSeconds,
                    maximumSeconds: grant.maximumSeconds,
                    expiresAt: grant.expiresAt,
                  }
                : null,
            },
          }
        : {}),
      // The stored decision is history, not a fresh grant to apply an exception.
      receipt:
        payload.receipt && (status !== "approved" || payload.receipt.decision === "reject")
          ? { ...payload.receipt, relaxationAuthorityGranted: false }
          : (payload.receipt ?? null),
      solveStarted: false,
    };
  }
  async prepareRosterRun(actor: Actor, input: z.infer<typeof rosterRunRequest>) {
    if (managerChatPolicy()) throw new Error("Policy review is disabled");
    if (input.minutes > maximumMinutes()) throw new Error("Deployment time limit exceeded");
    const loaded = await this.load(actor, input.id);
    const { row, payload } = loaded;
    if (
      row.botId !== input.botId ||
      row.digest !== input.digest ||
      !loaded.context ||
      payload.review.kind === "relaxation"
    )
      throw new Error("An exact native source review is required");
    const current = await this.checkedStatus(actor, input.id, loaded);
    const approving = input.approve?.confirmed && current.status === "pending";
    if (!approving && (!current.policyApprovalGranted || !current.backgroundSupported))
      throw new Error("Review the current source and inputs first");
    const grant =
      approving && input.approve?.delegation
        ? await this.captureRosterConsent(actor, loaded, input.approve.delegation)
        : undefined;
    const { threadId, branchId, checkpointGeneration } = loaded.context.scope;
    // The native month check needs the computer. Keep it outside the queue
    // transaction, then check the latest tasks inside the checkpoint lock.
    const tasks = await readRuleTasks(this.deps.prisma, loaded.context.scope);
    const month =
      hasMonthlyTasks(tasks) && !tasks.incomplete
        ? (grant?.caseMonth ?? (await this.captureReviewedMonth(actor, loaded, true)))
        : undefined;
    return {
      ...(month ? { ruleCheck: { month, candidate: payload.review.snapshot.candidate } } : {}),
      reviewBranch: { threadId, branchId, checkpointGeneration },
      reviewRunId: row.runId,
      // A fresh queue entry and its approval commit together.
      recordApproval: approving ? this.decisionWriter(actor, loaded, "approve", grant) : undefined,
      policy: current.policy,
      workingDirectory: current.workingDirectory,
      computerId: payload.review.computerId,
    };
  }
  async setPreference(actor: Actor, input: z.infer<typeof rosterPreferenceRequest>) {
    const loaded = await this.load(actor, input.id);
    const { row, payload } = loaded;
    if (
      managerChatPolicy() ||
      row.digest !== input.digest ||
      row.botId !== input.botId ||
      payload.review.kind === "relaxation" ||
      row.status !== "approved"
    )
      throw new Error("Approved revision required");
    const current = loaded.context;
    if (!current) throw new Error("Review belongs to a different branch");
    if (
      input.minutes !== null &&
      !(await this.checkedStatus(actor, input.id, loaded)).backgroundSupported
    )
      throw new Error("Review is not current");
    await setRerunDefault(this.deps.prisma, current.scope, row, input.minutes);
    return { id: input.id, digest: input.digest, minutes: input.minutes };
  }
  /** Only the authenticated browser route can write this consent, never the agent tool. */
  async setDelegation(actor: Actor, raw: z.infer<typeof rosterDelegationRequest>) {
    const input = rosterDelegationRequest.parse(raw);
    const loaded = await this.load(actor, input.id);
    const { row, payload, context, bot } = loaded;
    if (
      managerChatPolicy() ||
      bot.profile !== "roster" ||
      !context ||
      row.botId !== input.botId ||
      row.digest !== input.digest ||
      row.status !== "approved" ||
      payload.review.kind === "relaxation" ||
      bot.computerId !== context.scope.computerId
    )
      throw new Error("Exact approved roster revision required");
    if (input.settings === null) {
      await this.deps.prisma.$transaction((tx) =>
        writeRosterRerunDelegation(tx, context.scope, row, null),
      );
      return {
        id: row.id,
        digest: row.digest,
        settings: null,
        rerunConsent: { grant: null },
      };
    }
    if (!this.allowsDelegation(context.scope, row.digest))
      throw new Error("Conversational roster reruns are unavailable for this review");
    if (!(await this.checkedStatus(actor, row.id, loaded)).policyApprovalGranted)
      throw new Error("Review is no longer current");
    const prepared = await this.captureRosterConsent(actor, loaded, input.settings);
    const grant = await this.deps.prisma.$transaction((tx) =>
      writeRosterRerunDelegation(tx, context.scope, row, prepared),
    );
    if (!grant) throw new Error("Roster consent not recorded");
    return {
      id: row.id,
      digest: row.digest,
      caseMonth: prepared.caseMonth,
      settings: input.settings,
      rerunConsent: {
        grant: {
          caseMonth: grant.caseMonth,
          expiresAt: grant.expiresAt,
          preferredSeconds: grant.preferredSeconds,
          maximumSeconds: grant.maximumSeconds,
        },
      },
    };
  }
  private async captureRosterConsent(
    actor: Actor,
    loaded: Awaited<ReturnType<PolicyWorkflow["load"]>>,
    settings: RosterRerunSettings,
  ) {
    if (settings.maximumSeconds > maximumMinutes() * 60)
      throw new Error("A finite consent within the deployment limit is required");
    if (!loaded.context || !this.allowsDelegation(loaded.context.scope, loaded.row.digest))
      throw new Error("Conversational roster reruns are unavailable for this review");
    return {
      caseMonth: await this.captureReviewedMonth(actor, loaded),
      settings,
      expiresAt: new Date(Date.now() + 30 * 86400_000),
    };
  }

  private async captureReviewedMonth(
    actor: Actor,
    { row, payload, context, bot }: Awaited<ReturnType<PolicyWorkflow["load"]>>,
    forTask = false,
  ) {
    if (
      (!forTask && (managerChatPolicy() || !context)) ||
      bot.profile !== "roster" ||
      payload.review.kind === "relaxation"
    )
      throw new Error("An eligible native roster review is required");
    return this.captureNativeMonth(
      actor,
      row.botId,
      payload.review.capture,
      payload.review.snapshot.candidate,
      context?.scope.computerId ?? bot.computerId,
    );
  }

  private async captureNativeMonth(
    actor: Actor,
    botId: string,
    capture: { policy: string; workingDirectory: string },
    candidate: unknown,
    computerId: string | null,
  ) {
    const expected = z
      .object({
        sourceSha256: hex,
        compilerSha256: hex,
        inputs: z
          .array(
            z.object({
              path: relative,
              sha256: hex,
              kind: z.string().optional(),
            }),
          )
          .max(65),
      })
      .parse(candidate);
    const observed = await this.execute(actor, botId, {
      operation: "capture_roster_month",
      policy: capture.policy,
      workingDirectory: capture.workingDirectory,
      expected,
    });
    if (!computerId || observed.computerId !== computerId)
      throw new Error("Reviewed computer changed");
    return rosterCaseMonth.parse(observed.value.month);
  }

  private async stillCurrent(
    run: Run,
    actor: Actor,
    { row, payload }: Awaited<ReturnType<PolicyWorkflow["load"]>>,
  ) {
    const context = await this.currentContext(this.deps.prisma, actor, row, payload.review);
    return sameCheckpoint(run, context) && (!row.expiresAt || row.expiresAt.getTime() > Date.now());
  }

  async ruleTaskEvidence(run: Run, id: string, ruleIds: string[]) {
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    const loaded = await this.load(actor, id);
    const { row, payload } = loaded;
    if (row.botId !== run.botId || !row.runId || payload.review.purpose !== "rule_change") return;
    if (!sameCheckpoint(run, loaded.context)) return;
    const live = await this.checkedStatus(actor, id, loaded);
    if (
      !["pending", "checked", "approved"].includes(live.status) ||
      !live.ruleIds?.length ||
      !sameRuleSet(live.ruleIds, changedRules(payload.review.snapshot)) ||
      !ruleIds.every((ruleId) => live.ruleIds?.includes(ruleId))
    )
      return;
    const fingerprint = reviewedRuleFingerprint(payload.review.snapshot.candidate, ruleIds);
    if (!fingerprint) return;
    const month = await this.captureReviewedMonth(actor, loaded, true);
    if (!(await this.stillCurrent(run, actor, loaded))) return;
    return {
      month,
      ruleIds: live.ruleIds,
      status: live.status,
      fingerprint,
    };
  }

  private async delegatedCase(run: Run) {
    if (
      managerChatPolicy() ||
      run.trigger !== "user" ||
      !run.sourceMessageId ||
      run.routineId ||
      run.retryOfRunId ||
      run.delegatedFromRunId
    )
      return;
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    const { bot } = await this.owned(actor, run.botId);
    if (bot.profile !== "roster" || !bot.computerId) return;
    const row = await this.deps.prisma.agentWorkbenchRecord.findFirst({
      where: {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        kind: "policy_owner_review",
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        digest: true,
        runId: true,
        status: true,
        spaceId: true,
        userId: true,
        botId: true,
      },
    });
    if (!row) return;
    const scope = {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      threadId: run.threadId,
      branchId: run.branchId,
      checkpointGeneration: run.checkpointGeneration,
      computerId: bot.computerId,
    };
    const grant = await readRosterRerunDelegation(this.deps.prisma, scope, row);
    if (!grant || grant.consentAt > run.createdAt) return;
    return { actor, scope, row, grant };
  }

  async listDelegatedReruns(
    run: Run,
    supportsReview: QualifiedRosterDraftVerifier["supportsReview"],
    includeTiming = false,
  ) {
    const selected = await this.delegatedCase(run);
    if (!selected || !supportsReview({ ...selected.scope, reviewDigest: selected.row.digest }))
      return { months: [] };
    const months = [selected.grant.caseMonth];
    // Discovery runs on every turn. Read timing only on an explicit tool call.
    if (!includeTiming) return { months };
    const loaded = await this.load(selected.actor, selected.row.id);
    if (loaded.row.digest !== selected.row.digest) return { months: [] };
    const timingHistory = await this.timingHistory(run, loaded);
    return timingHistory ? { months, timingHistory } : { months };
  }

  private async timingHistory(run: Run, loaded: Awaited<ReturnType<PolicyWorkflow["load"]>>) {
    const { row, payload, context } = loaded;
    const hints = await bestEffort(
      "read optional roster timing history",
      runHints(
        this.deps.prisma,
        row,
        payload.review.computerId,
        payload.review.snapshot.candidate,
        run,
        context,
      ),
    );
    // Never expose the saved automatic limit as model-readable approval evidence.
    if (!hints || !(hints.lastMinutes || hints.lastElapsedSeconds)) return;
    const { lastMinutes, lastElapsedSeconds, medianSeconds, sampleCount } = hints;
    return {
      advisoryOnly: true,
      lastRequestedMinutes: lastMinutes,
      lastElapsedSeconds,
      ...(sampleCount && sampleCount >= 3 ? { medianSeconds, sampleCount } : {}),
    };
  }

  async prepareDelegatedRerun(run: Run, month: string, duration: RosterRequestedDuration) {
    const selected = await this.delegatedCase(run);
    if (!selected || selected.grant.caseMonth !== month)
      return { status: "no_matching_delegation" } as const;
    const { actor, scope, row, grant } = selected;
    const selectedDuration = delegatedDuration(duration, grant);
    if (selectedDuration.status !== "ready") return selectedDuration;
    const loaded = await this.load(actor, row.id);
    const current = await this.checkedStatus(actor, row.id, loaded);
    if (
      !current.policyApprovalGranted ||
      !current.backgroundSupported ||
      loaded.row.digest !== row.digest ||
      loaded.payload.review.computerId !== scope.computerId
    )
      return { status: "review_not_current" } as const;
    if (
      await ruleTasksBlockRun(
        this.deps.prisma,
        run,
        month,
        row.id,
        loaded.payload.review.snapshot.candidate,
      )
    )
      return { status: "rule_changes_pending" } as const;
    return {
      ...selectedDuration,
      scope,
      caseMonth: month,
      reviewId: row.id,
      reviewDigest: row.digest,
      grantVersion: grant.version,
    } as const;
  }
  async chatRerun(run: Run) {
    if (managerChatPolicy() || run.trigger !== "user") return;
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    const { bot } = await this.owned(actor, run.botId);
    if (!bot.computerId) return;
    return claimChatRerun(this.deps.prisma, run, bot.computerId, async (id, digest, minutes) => {
      await this.prepareRosterRun(actor, {
        id,
        digest,
        botId: run.botId,
        minutes,
        requestId: randomUUID(),
      });
      if (!(await this.reviewIncludesRuleTasks(run, actor, id))) return false;
      return this.canStart(run);
    });
  }
  /** Recheck after waiting: the authoring turn could have started a job or changed the draft. */
  async verifyQueuedRun(run: Run) {
    const input = timedRosterRequestFor(run);
    if (!input || !run.sourceMessageId || run.retryOfRunId) return false;
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    try {
      const { reviewBranch } = await this.prepareRosterRun(actor, input);
      if (!(await this.reviewIncludesRuleTasks(run, actor, input.id))) return false;
      if (
        reviewBranch.threadId !== run.threadId ||
        reviewBranch.branchId !== run.branchId ||
        reviewBranch.checkpointGeneration !== run.checkpointGeneration
      )
        return false;
      // The owned launcher arbitrates against competing work while holding the thread lock,
      // and can recognize a replay of its own receipt. The legacy path still checks here.
      if (!isOwnedTimedRosterRun(run) && !(await this.canStart(run))) return false;
      // A timed card can wait behind the turn that created it. Do not treat an
      // older launch as current after the manager has sent another instruction.
      const newest = await this.deps.prisma.message.findFirst({
        where: {
          threadId: run.threadId,
          branchId: run.branchId,
          role: "user",
          thread: {
            activeBranchId: run.branchId,
            checkpointGeneration: run.checkpointGeneration,
            checkpointBlocked: false,
            runs: {
              some: {
                id: run.id,
                status: "running",
                sourceMessageId: run.sourceMessageId,
                clientNonce: run.clientNonce,
                botId: run.botId,
                userId: run.userId,
              },
            },
          },
        },
        orderBy: { seq: "desc" },
        select: { id: true, authorUserId: true, clientNonce: true, blocks: true },
      });
      if (input.anchorDigest) {
        if (!newest || newest.id !== run.sourceMessageId || newest.authorUserId !== run.userId)
          return false;
        const read = readMessageBlocks(newest);
        return read.intact && teamDigest(read.blocks) === input.anchorDigest;
      }
      return (
        newest?.id === run.sourceMessageId &&
        newest.authorUserId === run.userId &&
        newest.clientNonce === `roster-run:${input.requestId}`
      );
    } catch {
      return false;
    }
  }
  async prepareOwnedTimedRerun(run: Run) {
    if (!isOwnedTimedRosterRun(run) || !(await this.verifyQueuedRun(run))) return;
    const input = timedRosterRequestFor(run);
    if (!input) return;
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    const loaded = await this.load(actor, input.id);
    const scope = loaded.context?.scope;
    if (
      !scope ||
      loaded.row.botId !== run.botId ||
      loaded.row.digest !== input.digest ||
      scope.branchId !== run.branchId ||
      scope.checkpointGeneration !== run.checkpointGeneration ||
      scope.threadId !== run.threadId ||
      loaded.row.status !== "approved"
    )
      return;
    const seconds = input.minutes * 60;
    const caseMonth = await this.captureReviewedMonth(actor, loaded);
    if (
      await ruleTasksBlockRun(
        this.deps.prisma,
        run,
        caseMonth,
        input.id,
        loaded.payload.review.snapshot.candidate,
      )
    )
      return;
    return {
      scope,
      seconds,
      caseMonth,
      reviewId: input.id,
      reviewDigest: input.digest,
      cardRequestId: input.requestId,
      ...(input.anchorDigest ? { cardAnchorDigest: input.anchorDigest } : {}),
      durationSource: "explicit_request" as const,
    };
  }
  private async canStart(run: Run) {
    const { threadId, botId } = run;
    if (await rosterLaunchSlotOccupied(this.deps.prisma, run)) return false;
    const pending = await this.deps.prisma.run.findFirst({
      where: {
        threadId,
        botId,
        id: { not: run.id },
        status: {
          in: ["waiting_input", "waiting_takeover", "leased", "running"],
        },
      },
      select: { id: true },
    });
    if (pending) return false;
    return !(await this.deps.prisma.routine.findFirst({
      where: {
        threadId,
        botId,
        active: true,
        jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" },
      },
      select: { id: true },
    }));
  }
  async status(actor: Actor, id: string) {
    return this.checkedStatus(actor, id, await this.load(actor, id));
  }
  private async checkedStatus(
    actor: Actor,
    id: string,
    { row, payload }: Awaited<ReturnType<PolicyWorkflow["load"]>>,
  ) {
    let status = await reviewStatus(this.deps.prisma, row, payload.review.kind === "relaxation");
    let fileRejection: PolicyFileRejection | undefined;
    if (status === "checked" && !managerChatPolicy()) status = "review_required";
    if (status === "approved" || status === "pending" || status === "checked") {
      try {
        const fresh = await this.execute(
          actor,
          row.botId,
          payload.review.kind === "relaxation"
            ? {
                ...payload.review.capture,
                operation: "check_relaxation",
                snapshot: payload.review.snapshot,
              }
            : payload.review.capture,
        );
        if (
          fresh.computerId !== payload.review.computerId ||
          teamDigest(fresh.value) !== teamDigest(payload.review.snapshot) ||
          (payload.review.purpose === "rule_change" &&
            !sameRuleSet(changedRules(fresh.value), payload.review.ruleIds))
        )
          status = "stale";
        else if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) status = "expired";
        else if (!(await this.currentContext(this.deps.prisma, actor, row, payload.review)))
          status = "stale";
      } catch (error) {
        if (!(error instanceof PolicyFileRejection)) throw error;
        fileRejection = error;
        status = error.code === "ROST_POLICY_FILES_CHANGED" ? "stale" : "verification_unavailable";
      }
    }
    return {
      id,
      digest: row.digest,
      status,
      policy: payload.review.capture.policy,
      workingDirectory: payload.review.capture.workingDirectory,
      sourceSha256: payload.review.snapshot.candidate.sourceSha256,
      ...(payload.review.ruleIds ? { ruleIds: payload.review.ruleIds } : {}),
      policyApprovalGranted: status === "approved",
      approvalScope:
        payload.review.kind === "relaxation"
          ? "exact_native_relaxation"
          : "exact_native_source_revision",
      contractApprovalGranted: false,
      relaxationAuthorityGranted: status === "approved" && payload.review.kind === "relaxation",
      computeAllowanceGranted: false,
      receipt: status === "approved" ? payload.receipt : null,
      solveStarted: false,
      separateApprovalRequired: !managerChatPolicy() || payload.review.kind === "relaxation",
      backgroundSupported:
        (status === "approved" || status === "checked") && payload.review.kind !== "relaxation",
      action:
        status === "checked"
          ? "Exact source/input evidence checked. No separate approval card in manager-chat mode. Follow the manager request and unused finite allowance; check ownership, use a fresh background job, then validate and read back both workbooks. This is not independent policy approval."
          : status === "approved"
            ? payload.review.kind === "relaxation"
              ? "Exact native relaxation approved. Use policy_workflow apply with this ID; never manufacture a decision JSON. No added runtime or roster delivery authority."
              : "Exact source/input revision approved. Recheck this receipt before use; preserve any separately confirmed policy contract. Run only if the manager requested a solve, using its authorized, unused allowance. Never reuse this receipt for altered bytes or a relaxation ledger."
            : status === "rejected"
              ? "The manager rejected this revision. Do not use it or start a solve. Prepare a revised draft only when requested."
              : status === "stale"
                ? "The exact source, inputs or runtime changed. Check the current revision; do not adopt stale evidence or restart a solve."
                : "Use the authenticated manager review card; do not ask for repeated chat consent or invent approval.",
      ...(status === "expired"
        ? { action: "This review expired. Do not apply it or start a solve." }
        : {}),
      ...(["applying", "needs_attention", "applied"].includes(status)
        ? applicationState(id, status)
        : {}),
      ...fileRejection?.agentResult(),
    };
  }
  /** Browser-only authenticated boundary. Never offered as a model tool. */
  async decide(
    actor: Actor,
    id: string,
    digest: string,
    decision: "approve" | "reject",
    consent?: RosterRerunSettings,
  ) {
    if (managerChatPolicy())
      throw new Error("Separate approval cards are disabled for this manager-chat deployment");
    if (consent && decision !== "approve") throw new Error("Only approval can delegate reruns");
    const initial = await this.load(actor, id);
    if (initial.row.digest !== digest) throw new Error("Review digest changed");
    const live = await this.checkedStatus(actor, id, initial);
    if (
      live.status !== "pending" &&
      live.status !== (decision === "approve" ? "approved" : "rejected")
    )
      throw new Error("Review expired, stale or already decided");
    if (live.status !== "pending") {
      if (consent) {
        const existing =
          initial.context &&
          (await readRosterRerunDelegation(this.deps.prisma, initial.context.scope, initial.row));
        if (
          existing?.preferredSeconds !== consent.preferredSeconds ||
          existing.maximumSeconds !== consent.maximumSeconds
        )
          throw new Error("The earlier decision did not record this consent");
      }
      return live;
    }
    const prepared = consent ? await this.captureRosterConsent(actor, initial, consent) : undefined;
    await this.deps.prisma.$transaction(this.decisionWriter(actor, initial, decision, prepared));
    return this.status(actor, id);
  }
  // File checks run outside the transaction. A restore or a new review
  // during that wait must invalidate the write, not just its response.
  private async lockReview(
    tx: Prisma.TransactionClient,
    actor: Actor,
    initial: Awaited<ReturnType<PolicyWorkflow["load"]>>,
  ) {
    if (!initial.context) throw new Error("Exact roster branch required");
    const { threadId } = initial.context.scope;
    await checkpointThreadLock(tx, threadId);
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    const live = await this.load(actor, initial.row.id, false, tx);
    if (
      !live.context ||
      teamDigest(live.context.scope) !== teamDigest(initial.context.scope) ||
      live.bot.computerId !== initial.payload.review.computerId ||
      live.bot.computerSwitching ||
      live.row.runId !== initial.row.runId ||
      live.row.digest !== initial.row.digest ||
      live.row.status !== initial.row.status ||
      (live.row.expiresAt && live.row.expiresAt.getTime() <= Date.now())
    )
      throw new Error("Review changed; refresh");
    return live;
  }
  private decisionWriter(
    actor: Actor,
    initial: Awaited<ReturnType<PolicyWorkflow["load"]>>,
    decision: "approve" | "reject",
    delegation?: Awaited<ReturnType<PolicyWorkflow["captureRosterConsent"]>>,
  ) {
    const { id, digest } = initial.row;
    return async (tx: Prisma.TransactionClient) => {
      const { membership: scope } = await this.lockReview(tx, actor, initial);
      const receipt = {
        schema: "rakazo/policy-owner-receipt/v1",
        id: randomUUID(),
        reviewId: id,
        reviewDigest: digest,
        subject: actor.userId,
        author: initial.payload.review.author,
        decidedAt: new Date().toISOString(),
        decision,
        scope:
          initial.payload.review.kind === "relaxation"
            ? "exact_native_relaxation"
            : "exact_native_source_revision",
        contractApprovalGranted: false,
        relaxationAuthorityGranted:
          decision === "approve" && initial.payload.review.kind === "relaxation",
        computeAllowanceGranted: false,
      };
      const changed = await tx.agentWorkbenchRecord.updateMany({
        where: {
          id,
          userId: actor.userId,
          spaceId: actor.spaceId,
          status: "pending",
          digest,
          expiresAt: { gt: new Date() },
        },
        data: {
          status: decision === "approve" ? "approved" : "rejected",
          payload: json({ ...initial.payload, receipt }),
          ...(decision === "approve" && initial.payload.review.kind !== "relaxation"
            ? { expiresAt: null }
            : {}),
        },
      });
      if (changed.count !== 1) throw new Error("Review changed; refresh");
      if (delegation && initial.context)
        await writeRosterRerunDelegation(tx, initial.context.scope, initial.row, delegation);
      await tx.teamAudit.create({
        data: {
          organizationId: scope.organizationId,
          actorUserId: actor.userId,
          operation: "policy_owner_" + decision,
          targetId: id,
          outcome: "recorded",
        },
      });
    };
  }
  async current(actor: Actor, botId: string, policy: string, workingDirectory: string, run?: Run) {
    await this.owned(actor, botId);
    if (managerChatPolicy())
      return {
        status: "not_required",
        approvalMode: "manager_chat",
        separateApprovalRequired: false,
        policyApprovalGranted: false,
        computeAllowanceGranted: false,
        solveStarted: false,
        action:
          "No separate policy approval is required for a manager-directed native run. Follow the recorded business request and finite allowance; run live readiness/check/CNL and ownership checks, then one bounded background job. This lookup is not a source check, feasibility proof or independent approval.",
      };
    const row = await latestReview(this.deps.prisma, actor, botId, { policy, workingDirectory });
    if (row) {
      try {
        const loaded = await this.load(actor, row.id, true);
        if (loaded.current) {
          if (run && !sameCheckpoint(run, loaded.context)) return staleTurn(row.id);
          const status = await this.checkedStatus(actor, row.id, loaded);
          return status.status === "approved" ? { ...status, reusedApproval: true } : status;
        }
      } catch {
        return {
          status: "verification_unavailable",
          id: row.id,
          policyApprovalGranted: false,
          solveStarted: false,
          action:
            "The existing approval could not be verified. Inspect runtime/path/ownership evidence; another approval will not fix a technical verification failure. No solve or retry occurred.",
        };
      }
    }
    return {
      status: "review_required",
      policyApprovalGranted: false,
      solveStarted: false,
      action:
        "No current exact source/input approval found. Review a new or changed revision once; a run request alone is not a policy change.",
    };
  }
  async turnStatus(run: Run, id: string, jobOut?: string, expected?: RuleTurn["review"]) {
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    const loaded = await this.load(actor, id);
    const { row, payload } = loaded;
    if (row.botId !== run.botId) throw new Error("Exact owned policy required");
    if (!sameCheckpoint(run, loaded.context)) return staleTurn(id);
    if (
      expected &&
      (id !== expected.id ||
        payload.review.purpose !== "rule_change" ||
        teamDigest(payload.review.capture) !== teamDigest(expected.capture) ||
        !sameRuleSet(payload.review.ruleIds, expected.ruleIds))
    )
      return { status: "stale", id };
    const live = await this.checkedStatus(actor, id, loaded);
    if (
      !jobOut &&
      live.backgroundSupported &&
      live.policyApprovalGranted &&
      run.trigger === "user"
    ) {
      const timingHistory = await this.timingHistory(run, loaded);
      if (!(await this.stillCurrent(run, actor, loaded))) return staleTurn(id);
      if (timingHistory) return { ...live, timingHistory };
    }
    if (!jobOut || !live.backgroundSupported) return live;
    const { computerId, snapshot } = payload.review;
    const report = await jobReport(this.deps, run, jobOut, computerId, snapshot.candidate);
    if (!(await this.stillCurrent(run, actor, loaded))) return staleTurn(id);
    return { ...live, ...report };
  }

  private async reviewIncludesRuleTasks(run: Run, actor: Actor, id: string) {
    const tasks = await readRuleTasks(this.deps.prisma, run);
    if (tasks.incomplete) return false;
    if (!hasMonthlyTasks(tasks)) return true;
    const loaded = await this.load(actor, id);
    const month = await this.captureReviewedMonth(actor, loaded, true);
    return !(await ruleTasksBlockRun(
      this.deps.prisma,
      run,
      month,
      id,
      loaded.payload.review.snapshot.candidate,
    ));
  }

  async agent(runId: string, effectKey: string, raw: unknown, task?: RuleTurn["task"]) {
    try {
      return await this.agentOperation(runId, effectKey, raw, task);
    } catch (error) {
      if (error instanceof PolicyFileRejection) return error.agentResult();
      throw error;
    }
  }

  private async agentOperation(
    runId: string,
    effectKey: string,
    raw: unknown,
    task?: RuleTurn["task"],
  ) {
    const parsed = policyWorkflowInput.safeParse(raw);
    if (!parsed.success)
      return {
        error: "Invalid policy workflow arguments",
        fields: parsed.error.issues.map((i) => i.path.join(".")),
        action:
          "Review needs baseline/candidate paths, both working directories, purpose and reason. Diagnose needs an explicit 1-300 second allowance. Status needs the review ID; conflict_status is read-only and takes no other fields. Follow the deployment approval mode; invalid arguments do not authorize a retry or another solve.",
      };
    const input = parsed.data;
    const run = await this.deps.prisma.run.findUniqueOrThrow({
      where: { id: runId },
    });
    if (run.status !== "running") throw new Error("Live owned turn required");
    const actor = {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    };
    await this.owned(actor, run.botId);
    if (input.operation === "conflict_status") return readRostConflictStatus(this.deps, run);
    if (input.operation === "status") return this.turnStatus(run, input.id, input.jobOut);
    if (input.operation === "current")
      return this.current(actor, run.botId, input.policy, input.workingDirectory, run);
    if (!["user", "follow_up"].includes(run.trigger))
      throw new Error("Diagnosis/review requires a direct user request, not a timer");
    if (
      (input.operation === "review" || input.operation === "amendment_review") &&
      input.baseline === input.policy
    )
      return {
        status: "candidate_required",
        error: "Baseline and candidate must be separate files.",
        action:
          "Keep the baseline unchanged. For an unchanged policy, use policy_workflow current. For a policy change, save the proposed changes in a separate .rost file and submit both paths for review. No solve was started.",
        policyApprovalGranted: false,
        computeAllowanceGranted: false,
        solveStarted: false,
      };
    if (input.operation === "apply") {
      const loaded = await this.load(actor, input.id);
      const { row, payload } = loaded;
      if (row.botId !== run.botId) throw new Error("Exact owned policy required");
      if (!sameCheckpoint(run, loaded.context))
        throw new Error("Exact owned policy branch required");
      const live = await this.checkedStatus(actor, input.id, loaded);
      if (["rejected", "expired", "stale", "verification_unavailable"].includes(live.status))
        return { ...live, adopted: false, backgroundSupported: false };
      if (payload.review.kind !== "relaxation") {
        const checked =
          managerChatPolicy() && live.status === "checked" && payload.review.managerRequest;
        if (!checked && (live.status !== "approved" || payload.receipt?.decision !== "approve"))
          throw new Error("Manager decision required");
        const coversTasks = await this.reviewIncludesRuleTasks(run, actor, input.id);
        if (!(await this.stillCurrent(run, actor, loaded)))
          return { ...staleTurn(input.id), adopted: false };
        if (!coversTasks)
          return {
            ...staleTurn(input.id),
            status: "rule_changes_pending",
            adopted: false,
            action:
              "Resolve outstanding rule changes before using this draft. No solve was started.",
          };
        // Source revisions are already separate drafts. Adoption never overwrites a baseline or active job.
        return {
          ...live,
          adopted: true,
          backgroundSupported: true,
          action:
            "Use this exact checked .rost revision with its working directory for rost job start --background in a fresh output directory. Use only the manager-authorized unused allowance; register its token-free completion watch. Never copy or strip an existing relaxation ledger.",
        };
      }
      const applyId = applicationId(row.id);
      if (["applying", "needs_attention", "applied"].includes(live.status))
        return applicationState(input.id, live.status);
      if (live.status !== "approved" || payload.receipt?.decision !== "approve")
        throw new Error("Manager decision required");
      const turn = { ...run, id: runId };
      await this.deps.prisma.$transaction(async (tx) => {
        if (!(await lockCurrentTurn(tx, turn))) throw new Error("Inactive exception turn");
        await this.lockReview(tx, actor, loaded);
        const claimed = await tx.agentWorkbenchRecord.updateMany({
          where: {
            id: row.id,
            digest: row.digest,
            status: "approved",
            expiresAt: { gt: new Date() },
          },
          data: { status: "applying" },
        });
        if (claimed.count !== 1) throw new Error("Exception review changed");
        await tx.agentWorkbenchRecord.create({
          data: {
            id: applyId,
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: run.botId,
            runId,
            kind: "policy_relaxation_apply",
            status: "applying",
            digest: row.digest,
            payload: json({ reviewId: row.id }),
          },
        });
      });
      let result: z.infer<typeof appliedException> | undefined;
      try {
        const { value } = await this.execute(
          actor,
          run.botId,
          {
            ...payload.review.capture,
            operation: "apply_relaxation",
            snapshot: payload.review.snapshot,
            receipt: payload.receipt,
          },
          payload.review.computerId,
        );
        const confirmed = appliedException.parse(value);
        if (
          confirmed.policy === payload.review.capture.policy &&
          confirmed.workingDirectory === payload.review.capture.workingDirectory
        )
          result = confirmed;
      } catch {
        // The ledger could already exist. Keep the claim even without a receipt.
      }
      const state = await this.deps.prisma.$transaction(async (tx) => {
        const active = await lockCurrentTurn(tx, turn);
        const current =
          active &&
          (await this.currentContext(tx, actor, { ...row, status: "applying" }, payload.review));
        const saved = await tx.agentWorkbenchRecord.updateMany({
          where: { id: applyId, runId, digest: row.digest, status: "applying" },
          data: result
            ? { status: "applied", payload: json(result) }
            : { status: "needs_attention" },
        });
        const status = result && saved.count === 1 ? "applied" : "needs_attention";
        const settled = await tx.agentWorkbenchRecord.updateMany({
          where: { id: row.id, digest: row.digest, status: "applying" },
          data: { status },
        });
        if (settled.count !== 1) throw new Error("Exception application changed");
        return current && sameCheckpoint(turn, current) ? status : "stale";
      });
      if (state === "stale") return staleTurn(input.id);
      if (!result || state !== "applied") return applicationState(input.id, "needs_attention");
      return {
        id: row.id,
        ...result,
        deadlineUtc: payload.review.deadlineUtc,
        computeAllowanceGranted: false,
      };
    }
    const id = teamDigest({ runId, effectKey, kind: "policy-workflow" });
    if (input.operation === "amendment_review") {
      const capture = {
        operation: "capture_amendment",
        baseline: input.baseline,
        baselineWorkingDirectory: input.baselineWorkingDirectory,
        policy: input.policy,
        workingDirectory: input.workingDirectory,
        changes: input.changes,
      };
      const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
      if (input.diagnosisId) {
        const diagnosis = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({
          where: {
            id: input.diagnosisId,
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: run.botId,
            kind: "policy_diagnosis",
            status: "completed",
          },
        });
        const evidence = storedPayload(diagnosisPayload, diagnosis);
        if (
          diagnosis.digest !== teamDigest(evidence) ||
          !provedDiagnosis(evidence) ||
          teamDigest(evidence.snapshot) !== teamDigest(snapshot.baseline)
        )
          throw new Error("Amendment baseline must match the exact server-held diagnosis");
        await this.requireConflictBranch(run, diagnosis.runId);
      } else if (!managerChatPolicy()) {
        const baseline = await this.current(
          actor,
          run.botId,
          input.baseline,
          input.baselineWorkingDirectory,
          run,
        );
        if (baseline.status !== "approved" || !("id" in baseline) || !baseline.id)
          throw new Error(
            "Use the approved baseline or its exact server-held diagnosis; do not fabricate a baseline",
          );
        const approved = await this.load(actor, baseline.id);
        if (
          teamDigest(approved.payload.review.snapshot.candidate) !== teamDigest(snapshot.baseline)
        )
          throw new Error("Amendment baseline differs from the approved source/input revision");
      }
      return this.sourceReview(
        actor,
        { ...run, id: runId },
        id,
        capture,
        snapshot,
        computerId,
        input.reason,
        "person_amendment",
        {
          kind: "amendment",
          helperDigest: amendmentDigest(),
          diagnosisId: input.diagnosisId ?? null,
          ...(!managerChatPolicy() && input.suggestedMinutes
            ? { suggestedMinutes: input.suggestedMinutes }
            : {}),
        },
      );
    }
    if (input.operation === "relaxation_review") {
      if (managerChatPolicy())
        return {
          status: "source_revision_required",
          policyApprovalGranted: false,
          solveStarted: false,
          action:
            "This deployment uses manager-directed source revisions, not approval cards. Keep a baseline and prepare only the explicitly selected source change; check/CNL it before a bounded run. Existing formal contracts and relaxation ledgers are not bypassed or stripped.",
        };
      const flow = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({
        where: {
          id: input.flowId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          botId: run.botId,
          kind: "rost_conflict_loop",
        },
      });
      const value = storedPayload(conflictReviewPayload, flow);
      if (
        flow.digest !== teamDigest(value) ||
        value.diagnosis?.status !== "infeasible" ||
        input.policy !== value.diagnosis.policy ||
        input.workingDirectory !== value.diagnosis.workingDirectory ||
        Date.now() / 1000 + input.seconds + 240 >= value.deadlineUtc
      )
        throw new Error("Current diagnosed policy and unused review allowance required");
      const claimId = teamDigest({
        flowId: input.flowId,
        proposal: input.proposal,
        kind: "relaxation_review",
      });
      const reserved = await this.deps.prisma.$transaction(async (tx) => {
        if (!(await lockCurrentTurn(tx, { ...run, id: runId })))
          throw new Error("Inactive conflict checkpoint branch");
        await this.requireConflictBranch(run, flow.runId, tx);
        if (await tx.agentWorkbenchRecord.findUnique({ where: { id: claimId } })) return false;
        const claim = await tx.agentWorkbenchRecord.updateMany({
          where: {
            id: flow.id,
            digest: flow.digest,
            status: { in: ["needs_choice", "waiting_decision"] },
          },
          data: { status: "reviewing" },
        });
        if (claim.count !== 1)
          throw new Error(
            "This conflict already has a review reservation; inspect it before further work",
          );
        await tx.agentWorkbenchRecord.create({
          data: {
            id: claimId,
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: run.botId,
            runId,
            kind: "policy_review_reservation",
            status: "running",
            digest: teamDigest(input),
            payload: json(input),
          },
        });
        return true;
      });
      if (!reserved)
        return {
          status: "already_attempted",
          action: "Inspect existing review evidence; never automatically repeat numerical review.",
        };
      const capture = {
        operation: "capture_relaxation",
        policy: input.policy,
        workingDirectory: input.workingDirectory,
        proposal: input.proposal,
        seconds: input.seconds,
        diagnosisSha256: value.diagnosis.evidenceSha256,
        deadlineUtc: value.deadlineUtc,
      };
      try {
        const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
        const review = {
          kind: "relaxation",
          capture,
          snapshot,
          computerId,
          helperDigest: relaxationDigest(),
          reason: input.reason,
          purpose: "bounded_exception",
          author: "agent:" + run.botId + ":" + runId,
          flowId: flow.id,
          diagnosisId: value.diagnosisId,
          deadlineUtc: value.deadlineUtc,
          createdAt: new Date().toISOString(),
        };
        await this.publishReview(
          { ...run, id: runId },
          id,
          review,
          "pending",
          new Date(
            Math.min(Date.parse(z.string().parse(snapshot.expiresAt)), Date.now() + 86400_000),
          ),
          { claimId, flowId: flow.id },
        );
        return {
          id,
          status: "pending",
          action:
            "Exact bounded exception review posted. Wait for the signed-in manager; no password re-entry or solve.",
        };
      } catch {
        await this.deps.prisma.$transaction(async (tx) => {
          const failed = await tx.agentWorkbenchRecord.updateMany({
            where: { id: claimId, runId, status: "running" },
            data: { status: "failed" },
          });
          if (failed.count === 1)
            await tx.agentWorkbenchRecord.updateMany({
              where: { id: flow.id, digest: flow.digest, status: "reviewing" },
              data: { status: "needs_attention" },
            });
        });
        return {
          status: "needs_attention",
          action:
            "Native bounded review was not approval-ready or unsupported. Inspect evidence. Do not request approval for an unproved repair or edit rules instead.",
        };
      }
    }
    if (input.operation === "diagnose") {
      // Serialize duplicate effects with restore, never hold a lock during numerical work.
      const requestDigest = teamDigest(input);
      const marker = { requestDigest };
      const existing = await this.deps.prisma.$transaction(async (tx) => {
        if (!(await lockCurrentTurn(tx, { ...run, id: runId })))
          throw new Error("Diagnosis belongs to an inactive checkpoint or turn");
        const prior = await tx.agentWorkbenchRecord.findUnique({ where: { id } });
        if (prior) return prior;
        await tx.agentWorkbenchRecord.create({
          data: {
            id,
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: run.botId,
            runId,
            kind: "policy_diagnosis",
            status: "running",
            digest: teamDigest(marker),
            payload: json(marker),
          },
        });
      });
      if (existing) {
        const {
          snapshot: _snapshot,
          request,
          requestDigest: original,
          ...summary
        } = storedPayload(diagnosisPayload, existing);
        // Older interrupted claims stored {request} but hashed the inner input.
        const legacyClaim =
          request !== undefined &&
          original === undefined &&
          (existing.status === "running" || existing.status === "failed") &&
          existing.digest === requestDigest &&
          teamDigest(request) === requestDigest;
        if (
          existing.userId !== run.userId ||
          existing.spaceId !== run.spaceId ||
          existing.botId !== run.botId ||
          existing.runId !== runId ||
          existing.kind !== "policy_diagnosis" ||
          (!legacyClaim &&
            (existing.digest !== teamDigest(existing.payload) ||
              (original !== undefined && original !== requestDigest)))
        )
          throw new Error("Diagnosis checkpoint identity changed");
        // An unbound historical result is still a spent attempt, not proof for this request.
        const result = original && existing.status === "completed" ? summary : undefined;
        return {
          ...result,
          id,
          status: existing.status,
          diagnosisStatus:
            result?.status === "infeasible" && !provedDiagnosis(result)
              ? "diagnosis_indeterminate"
              : result?.status,
          solveStarted: false,
          computeAllowanceGranted: false,
          action: "Diagnosis already attempted. Read its saved evidence; no automatic retry.",
        };
      }
      let value: Data;
      try {
        value = (await this.execute(actor, run.botId, { ...input, id })).value;
      } catch {
        await this.deps.prisma.agentWorkbenchRecord.updateMany({
          where: { id, runId, digest: teamDigest(marker), status: "running" },
          data: { status: "failed" },
        });
        return {
          id,
          status: "failed",
          solveStarted: false,
          computeAllowanceGranted: false,
          action:
            "Inspect the owned diagnosis evidence. Failure is not infeasibility; no automatic retry.",
        };
      }
      const completed = await this.deps.prisma.$transaction(async (tx) => {
        const live = await lockCurrentTurn(tx, { ...run, id: runId });
        const payload = { ...value, requestDigest };
        const changed = await tx.agentWorkbenchRecord.updateMany({
          where: { id, runId, status: "running", digest: teamDigest(marker) },
          data: live
            ? { status: "completed", payload: json(payload), digest: teamDigest(payload) }
            : { status: "stale" },
        });
        return !!live && changed.count === 1;
      });
      if (!completed)
        return { id, status: "stale", solveStarted: false, computeAllowanceGranted: false };
      const { snapshot: _snapshot, ...summary } = value;
      return {
        ...summary,
        id,
        action:
          value.status === "infeasible"
            ? "Read the saved conflict evidence. It grants no policy or compute authority and does not prove a minimum-cost repair."
            : "Inspect bounded diagnosis evidence. Unknown/failure is not infeasibility and does not authorize a rule change or automatic retry.",
      };
    }
    const capture = {
      operation: "capture",
      baseline: input.baseline,
      baselineWorkingDirectory: input.baselineWorkingDirectory,
      policy: input.policy,
      workingDirectory: input.workingDirectory,
    };
    const existing = await this.deps.prisma.agentWorkbenchRecord.findUnique({
      where: { id },
    });
    if (existing) {
      const {
        row,
        context,
        payload: { review },
      } = await this.load(actor, id);
      if (!sameCheckpoint(run, context)) return staleTurn(id);
      if (
        row.botId !== run.botId ||
        review.purpose !== input.purpose ||
        (review.diagnosisId ?? null) !== (input.diagnosisId ?? null) ||
        teamDigest(review.capture) !== teamDigest(capture) ||
        (input.purpose === "rule_change" && !sameRuleSet(review.ruleIds, input.ruleIds))
      )
        return {
          status: "revision_required",
          error: "The previous review belongs to a different request.",
          solveStarted: false,
          policyApprovalGranted: false,
        };
      if (task?.target === "monthly_roster" && task.from) {
        const month = await this.captureReviewedMonth(actor, await this.load(actor, id), true);
        if (!appliesTo(task, month))
          return {
            status: "outside_rule_effective_month",
            solveStarted: false,
          };
      }
      return { ...(await this.status(actor, id)), reusedReview: true };
    }
    const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
    if (task?.target === "monthly_roster" && task.from) {
      const month = await this.captureNativeMonth(
        actor,
        run.botId,
        capture,
        snapshot.candidate,
        computerId,
      );
      if (!appliesTo(task, month))
        return { status: "outside_rule_effective_month", solveStarted: false };
    }
    const ruleIds = input.purpose === "rule_change" ? changedRules(snapshot) : undefined;
    if (input.purpose === "rule_change" && !sameRuleSet(ruleIds, input.ruleIds)) {
      return {
        status: "revision_required",
        error: ruleIds
          ? "The verified rule changes do not match the proposed rule list."
          : "Rule-only review needs comparable verified policies with unchanged calendar, definitions, objective, inputs and compiler.",
        changedRuleIds: ruleIds?.slice(0, 128) ?? [],
        action:
          "Compare the full draft with the manager request. Review other policy or input changes separately. Notes and comment-only changes are not a rule revision.",
        solveStarted: false,
        policyApprovalGranted: false,
      };
    }
    if (input.purpose === "model_correction" && (!managerChatPolicy() || input.diagnosisId)) {
      if (!input.diagnosisId)
        throw new Error(
          "A current bounded Rost diagnosis is required for an infeasibility correction",
        );
      const diagnosis = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({
        where: {
          id: input.diagnosisId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          botId: run.botId,
          kind: "policy_diagnosis",
          status: "completed",
        },
      });
      const evidence = storedPayload(diagnosisPayload, diagnosis);
      if (
        diagnosis.digest !== teamDigest(evidence) ||
        !provedDiagnosis(evidence) ||
        teamDigest(evidence.snapshot) !== teamDigest(snapshot.baseline)
      )
        throw new Error("Diagnosis is not current proved-infeasible baseline evidence");
      await this.requireConflictBranch(run, diagnosis.runId);
    }
    return this.sourceReview(
      actor,
      { ...run, id: runId },
      id,
      capture,
      snapshot,
      computerId,
      input.reason,
      input.purpose,
      {
        helperDigest: helperDigest(),
        diagnosisId: input.diagnosisId ?? null,
        ...(!managerChatPolicy() && input.suggestedMinutes
          ? { suggestedMinutes: input.suggestedMinutes }
          : {}),
        ...(ruleIds ? { ruleIds } : {}),
      },
    );
  }
  private async sourceReview(
    actor: Actor,
    run: Run,
    id: string,
    capture: { policy: string; workingDirectory: string } & Data,
    snapshot: Data,
    computerId: string | null,
    reason: string,
    purpose: string,
    extra: Data,
  ) {
    const chat = managerChatPolicy();
    let managerRequest: Data | undefined;
    if (chat) {
      if (!run.sourceMessageId || !run.threadId)
        throw new Error("A direct signed-in manager message is required for a source revision");
      const message = await this.deps.prisma.message.findFirstOrThrow({
        where: {
          id: run.sourceMessageId,
          threadId: run.threadId,
          role: "user",
          thread: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: run.botId,
          },
        },
        select: { id: true },
      });
      managerRequest = {
        subject: actor.userId,
        messageId: message.id,
        runId: run.id,
        mode: "manager_chat",
      };
    }
    const row = await latestReview(this.deps.prisma, actor, run.botId, capture);
    if (
      row &&
      (chat ? row.status === "checked" : ["approved", "pending", "rejected"].includes(row.status))
    ) {
      const loaded = await this.load(actor, row.id, true);
      const prior = loaded.payload.review;
      if (
        loaded.current &&
        typeof extra.helperDigest === "string" &&
        reviewHelperMatches(prior.helperDigest, extra.helperDigest) &&
        prior.computerId === computerId &&
        prior.purpose === purpose &&
        teamDigest(prior.capture) === teamDigest(capture) &&
        teamDigest(prior.snapshot) === teamDigest(snapshot)
      ) {
        if (!sameCheckpoint(run, loaded.context)) return staleTurn(row.id);
        const live = await this.checkedStatus(actor, row.id, loaded);
        if (live.status !== "expired")
          return { ...live, reusedApproval: live.status === "approved", reusedReview: true };
      }
    }
    const review = {
      capture,
      snapshot,
      computerId,
      reason,
      purpose,
      ...extra,
      ...(managerRequest ? { managerRequest } : {}),
      author: "agent:" + run.botId + ":" + run.id,
      createdAt: new Date().toISOString(),
    };
    await this.publishReview(
      run,
      id,
      review,
      chat ? "checked" : "pending",
      chat ? null : new Date(Date.now() + 86400_000),
    );
    if (chat) return this.status(actor, id);
    return {
      id,
      status: "pending",
      ...(purpose === "rule_change" ? { ruleIds: extra.ruleIds } : {}),
      policyApprovalGranted: false,
      solveStarted: false,
      action:
        "Authenticated policy-owner review card posted in chat. Wait quietly for the manager. Do not use rule_priorities as an approval check. This grants no numerical allowance or formal relaxation authority.",
    };
  }
}
