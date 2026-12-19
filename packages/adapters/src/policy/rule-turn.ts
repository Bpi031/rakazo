import { rosterActionToolName } from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import { readMessageBlocks } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { RunContext } from "../runs/assembly/run-context.js";
import { teamDigest } from "../teams/team-policy.js";
import { PolicyWorkflow } from "./policy-workflow.js";
import { policyWorkflowInput } from "./policy-workflow-input.js";
import { noteOnlyReminder, pendingEditReminder } from "./roster-edit.prompt.js";
import { sameRuleSet } from "./rule-delta.js";
import type { RuleTurn } from "./rule-intent.js";
import {
  asksToResumeEdit,
  noteRuleTool,
  ruleIntent,
  ruleTiming,
  stopsRuleEdit,
} from "./rule-intent.js";
import { usesRosterStorage } from "./rule-storage.js";
import {
  appliesTo,
  explicitlyNamedMonths,
  readRuleTasks,
  reviewId,
  ruleIds,
  ruleMonth,
  ruleTarget,
  ruleTaskBranch,
  ruleTaskId,
  ruleTaskScope,
  taskEvidenceFor,
  taskPayload,
} from "./rule-task-records.js";
import { isRerun } from "./solve-memory.js";

export const ruleTaskToolName = "roster_rule_tasks";

function canTrackRules(ctx: RunContext) {
  return (
    usesRosterStorage(ctx) &&
    (ctx.bot.profile === "roster" ||
      ctx.tools.offered.some((tool) => tool.name === ruleTaskToolName))
  );
}

export async function beginRuleTurn(ctx: RunContext, messageId: string, text: string) {
  const { run, bot } = ctx;
  if (
    !canTrackRules(ctx) ||
    bot.userId !== run.userId ||
    ctx.thread.groupId ||
    ctx.source.messagingChannelRun ||
    !["user", "follow_up"].includes(run.trigger) ||
    !ctx.tools.offered.some((tool) => tool.name === "policy_workflow")
  )
    return;
  const intent = ruleIntent(text);
  const [month, anotherMonth] = explicitlyNamedMonths(text);
  ctx.state.reviewJob = undefined;
  if (
    bot.profile === "roster" &&
    run.trigger === "user" &&
    run.sourceMessageId === messageId &&
    isRerun(text) &&
    !ctx.tools.offered.some((tool) => tool.name === rosterActionToolName) &&
    !ctx.state.ruleTurn
  ) {
    const blocked = await pendingTaskReminder(ctx, anotherMonth ? undefined : month);
    if (blocked) return blocked;
    if (
      bot.computerId &&
      (ctx.deps.hasOwnedRosterBoundary?.({
        spaceId: run.spaceId,
        userId: run.userId,
        botId: bot.id,
        computerId: bot.computerId,
      }) ||
        ctx.deps.rosterReruns?.({
          spaceId: run.spaceId,
          userId: run.userId,
          botId: bot.id,
          computerId: bot.computerId,
        }))
    )
      return "No delegated roster action is available for this request. Inspect the approved review and any existing job, then use the managed run card if needed. Do not start from the shell or retry through another route.";
    const grant = await bestEffort(
      "check the manager's saved rerun limit",
      new PolicyWorkflow(ctx.deps).chatRerun(run),
    );
    if (grant)
      return `The manager requested one rerun of the approved review ${grant.reviewId}, up to ${grant.minutes * 60} seconds total. Recheck policy_workflow status, job ownership and active watches. Only if unchanged and idle, start one fresh bounded job, register its completion watch, validate and read back deliverables. Do not retry or add time.`;
    return "No saved rerun permission was confirmed for this request. Inspect the current policy and job first. Do not launch from history; ask for any missing permission.";
  }
  const current = ctx.state.ruleTurn;
  if (current?.intent === "edit") {
    if (intent === "notes" || (intent === "other" && stopsRuleEdit(text))) {
      ctx.state.ruleTurn = { intent, messageId: current.messageId, readOnlyRequested: true };
      await saveTask(ctx, "withdrawn");
      return;
    }
    // Steering can change the requested rules after a review was prepared.
    // Keep the original task open until the revised draft has been checked.
    if (intent === "edit" || /this month only|only this month|只限本月|僅限本月/iu.test(text)) {
      const revisions = [...new Set([...(current.task?.revisions ?? []), messageId])]
        .filter((id) => id !== current.messageId)
        .slice(-24);
      ctx.state.ruleTurn = {
        ...current,
        task: {
          ...current.task,
          ...ruleTiming(text),
          revisions,
          evidence: undefined,
          earlierEvidence: undefined,
        },
        ...(month && !anotherMonth ? { caseMonth: month } : {}),
        review: undefined,
      };
      await saveTask(ctx, "draft");
    }
    return;
  }
  ctx.state.ruleTurn = {
    messageId,
    intent,
    ...(intent === "other" && stopsRuleEdit(text) ? { readOnlyRequested: true } : {}),
    task: ruleTiming(text),
    caseMonth: anotherMonth ? undefined : month,
  };
  if (intent === "notes" || intent === "other") return;
  if (asksToResumeEdit(text))
    return pendingTaskReminder(ctx, anotherMonth ? undefined : month, true);
  if (intent === "edit") {
    await saveTask(ctx, "requested");
    if (ctx.state.ruleTurn.task?.from)
      return "This is a dated policy change, not a reminder. Leave earlier months intact. If the target model or inputs are missing, use roster_rule_tasks plan to record it as scheduled; do not guess inputs or edit a different month.";
    return;
  }
  return pendingTaskReminder(
    ctx,
    anotherMonth ? undefined : month,
    false,
    ctx.state.ruleTurn.task?.target === "ward_allocation" || /\bward assignments?\b/iu.test(text),
  );
}

async function pendingTaskReminder(
  ctx: RunContext,
  month?: string,
  resume = false,
  includeWard = false,
) {
  const { tasks, incomplete } = await readRuleTasks(ctx.deps.prisma, ctx.run);
  if (incomplete) return "Policy tasks need reconciliation before any new roster launch.";
  const open = tasks.filter(
    ({ status, payload }) =>
      (!month || appliesTo(payload, month)) &&
      (resume ||
        (payload.target !== "export" && (payload.target !== "ward_allocation" || includeWard))) &&
      (["draft", "scheduled", "recorded", "requested"].includes(status) ||
        (month != null && payload.target === "monthly_roster" && !taskEvidenceFor(payload, month))),
  );
  if (!open.length) return;
  const [task] = open;
  if (resume && task && open.length === 1) {
    ctx.state.ruleTurn = {
      messageId: task.payload.messageId,
      intent: "edit",
      task: task.payload,
      caseMonth: month,
      draft: task.status === "draft",
      recorded: task.status === "recorded",
    };
  }
  return `${pendingEditReminder} Use roster_rule_tasks list and reconcile all applicable requests before modeling or launching. Open rule tasks: ${open.length}.`;
}

// Store only scope, message and review references. Never copy the request,
// assignments or generated policy into the tracking record.
async function saveTask(ctx: RunContext, status: string) {
  const edit = ctx.state.ruleTurn;
  if (!edit) return;
  const id = ruleTaskId(ctx.run, edit.messageId);
  const payload = taskPayload.parse({
    ...edit.task,
    branch: ruleTaskBranch(ctx.run),
    messageId: edit.messageId,
    review: edit.review?.id ?? null,
  });
  const data = { status, payload, digest: teamDigest(payload) };
  await ctx.deps.prisma.agentWorkbenchRecord.upsert({
    where: { id },
    create: { ...ruleTaskScope(ctx.run), id, runId: ctx.runId, ...data },
    update: status === "requested" && !edit.task?.from ? {} : data,
  });
}

export async function recordRuleNote(ctx: RunContext) {
  const edit = ctx.state.ruleTurn;
  if (
    edit?.intent === "edit" &&
    !edit.review &&
    !edit.task?.waitingInputs &&
    (edit.draft || edit.recorded)
  )
    await saveTask(ctx, edit.draft ? "draft" : "recorded");
}

const taskRequest = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list"), month: ruleMonth.optional() }),
  z.strictObject({
    operation: z.literal("plan"),
    taskId: reviewId.optional(),
    target: ruleTarget.exclude(["unspecified"]),
    from: ruleMonth.optional(),
    through: ruleMonth.optional(),
    waitingInputs: z.boolean(),
  }),
  z.strictObject({
    operation: z.literal("verify"),
    taskId: reviewId,
    review: reviewId,
    ruleIds,
  }),
]);

export const ruleTaskTool = {
  name: ruleTaskToolName,
  description:
    "Track an actual rule change. Plan with its target and effective months (YYYY-MM; omit through for standing scope). Pass taskId for a manager follow-up to an open task. Use waitingInputs if the case is not ready. List before a rerun. Link the task to a checked Rost review with verify after comparing CNL to the request. Does not approve or launch.",
  inputSchema: {
    type: "object",
    properties: {
      operation: { type: "string", enum: ["list", "plan", "verify"] },
      month: { type: "string" },
      target: {
        type: "string",
        enum: ["monthly_roster", "ward_allocation", "export"],
      },
      from: { type: "string" },
      through: { type: "string" },
      waitingInputs: { type: "boolean" },
      taskId: { type: "string" },
      review: { type: "string" },
      ruleIds: { type: "array", items: { type: "string" } },
    },
    required: ["operation"],
    additionalProperties: false,
  },
};

export async function handleRuleTask(ctx: RunContext, raw: unknown) {
  const request = taskRequest.safeParse(raw).data;
  const edit = ctx.state.ruleTurn;
  if (!request || !edit || !canTrackRules(ctx)) return { status: "unavailable" };
  if (request.operation === "plan") {
    if (edit.intent === "notes" || edit.readOnlyRequested || edit.review)
      return { status: "not_a_new_policy_request" };
    const prior = request.taskId
      ? await readRuleTasks(ctx.deps.prisma, ctx.run).then(({ tasks, incomplete }) =>
          !incomplete
            ? tasks.find(
                ({ id, status }) =>
                  id === request.taskId && status !== "checked" && status !== "approved",
              )
            : undefined,
        )
      : undefined;
    if (request.taskId && !prior) return { status: "open_task_not_found" };
    if (edit !== ctx.state.ruleTurn) return { status: "rule_task_changed" };
    const existing = prior?.payload ?? edit.task;
    if (
      (existing?.target && existing.target !== request.target) ||
      (!prior && existing?.from && existing.from !== request.from) ||
      (!prior && existing?.through && existing.through !== request.through)
    )
      return {
        status: "scope_conflict",
        action: "Use the effective scope in the manager's message; clarify if it is ambiguous.",
      };
    const { operation: _operation, taskId: _taskId, ...metadata } = request;
    const messageId = prior?.payload.messageId ?? edit.messageId;
    const revisions = prior
      ? [
          ...new Set([
            ...(existing?.revisions ?? []),
            ...(edit.task?.revisions ?? []),
            edit.messageId,
          ]),
        ].filter((id) => id !== messageId)
      : existing?.revisions;
    if (revisions && revisions.length > 24) return { status: "task_history_needs_reconciliation" };
    const value = taskPayload.safeParse({
      // A manager follow-up replaces the proposed scope and clears earlier evidence.
      ...(prior ? {} : existing),
      ...metadata,
      ...(revisions ? { revisions } : {}),
      review: null,
      messageId,
      branch: ruleTaskBranch(ctx.run),
    });
    if (!value.success) return { status: "invalid_scope" };
    const status = request.waitingInputs ? "scheduled" : "draft";
    if (prior) {
      const payload = value.data;
      const updated = await ctx.deps.prisma.$transaction(async (tx) => {
        const saved = await tx.agentWorkbenchRecord.updateMany({
          where: {
            ...ruleTaskScope(ctx.run),
            id: prior.id,
            status: prior.status,
            digest: prior.digest,
          },
          data: { status, payload, digest: teamDigest(payload) },
        });
        if (saved.count !== 1) return false;
        if (messageId !== edit.messageId)
          await tx.agentWorkbenchRecord.updateMany({
            where: {
              ...ruleTaskScope(ctx.run),
              id: ruleTaskId(ctx.run, edit.messageId),
              status: "requested",
              runId: ctx.runId,
            },
            data: { status: "withdrawn" },
          });
        return true;
      });
      if (!updated || edit !== ctx.state.ruleTurn) return { status: "rule_task_changed" };
    }
    edit.messageId = messageId;
    edit.intent = "edit";
    edit.task = value.data;
    if (!prior) await saveTask(ctx, status);
    return {
      status: request.waitingInputs ? "scheduled" : "open",
      taskId: ruleTaskId(ctx.run, edit.messageId),
    };
  }
  const { tasks, incomplete } = await readRuleTasks(ctx.deps.prisma, ctx.run);
  if (incomplete) return { status: "task_history_needs_reconciliation" };
  if (request.operation === "verify") {
    const task = tasks.find(({ id }) => id === request.taskId);
    if (
      task?.payload.target !== "monthly_roster" ||
      edit.intent === "notes" ||
      edit.intent === "other"
    )
      return { status: "not_a_monthly_rule_task" };
    const live = await new PolicyWorkflow(ctx.deps).ruleTaskEvidence(
      ctx.run,
      request.review,
      request.ruleIds,
    );
    if (
      !live ||
      !appliesTo(task.payload, live.month) ||
      !request.ruleIds.every((id) => live.ruleIds.includes(id)) ||
      edit !== ctx.state.ruleTurn
    )
      return { status: "rule_change_not_verified" };
    const earlier = [
      ...(task.payload.earlierEvidence ?? []),
      ...(task.payload.evidence ? [task.payload.evidence] : []),
    ].filter((evidence) => evidence.month !== live.month);
    if (earlier.length > 35) return { status: "task_evidence_needs_review" };
    const payload = {
      ...task.payload,
      review: request.review,
      waitingInputs: false,
      earlierEvidence: earlier,
      evidence: {
        review: request.review,
        month: live.month,
        ruleIds: request.ruleIds,
        fingerprint: live.fingerprint,
      },
    };
    const updated = await ctx.deps.prisma.agentWorkbenchRecord.updateMany({
      where: { ...ruleTaskScope(ctx.run), id: task.id, digest: task.digest },
      data: {
        payload,
        digest: teamDigest(payload),
        status: live.status === "approved" ? "approved" : "checked",
      },
    });
    if (updated.count !== 1) return { status: "rule_task_changed" };
    if (task.payload.messageId === edit.messageId) edit.task = payload;
    return {
      status: "linked_to_checked_revision",
      month: live.month,
      policyApprovalGranted: live.status === "approved",
    };
  }
  const selected = tasks.filter(
    ({ payload }) => !request.month || appliesTo(payload, request.month),
  );
  const messages = selected.length
    ? await ctx.deps.prisma.message.findMany({
        where: {
          id: {
            in: selected.flatMap(({ payload }) => [
              payload.messageId,
              ...(payload.revisions ?? []),
            ]),
          },
          threadId: ctx.run.threadId,
          branchId: ctx.run.branchId,
          role: "user",
          authorUserId: ctx.run.userId,
        },
        select: { id: true, blocks: true },
      })
    : [];
  const texts = new Map(
    messages.map((message) => {
      const read = readMessageBlocks(message);
      return [
        message.id,
        read.intact
          ? redactSecrets(
              read.blocks
                .flatMap((block) => (block.kind === "text" ? [block.text] : []))
                .join("\n")
                .slice(0, 3_000),
              ctx.secrets,
            )
          : null,
      ] as const;
    }),
  );
  return {
    status: "recorded_tasks",
    tasks: selected.map(({ id, status, payload }) => ({
      id,
      status,
      instruction: texts.get(payload.messageId) ?? null,
      followUps: payload.revisions?.flatMap((id) => texts.get(id) ?? []),
      target: payload.target ?? "unspecified",
      from: payload.from,
      through: payload.through,
      verifiedMonth: payload.evidence?.month,
    })),
  };
}

export async function claimRuleCorrection(ctx: RunContext) {
  const edit = ctx.state.ruleTurn;
  if (
    edit?.intent !== "edit" ||
    (!edit.recorded && !edit.storageRefused) ||
    edit.review ||
    edit.task?.evidence ||
    (edit.task?.from && edit.task.waitingInputs !== false) ||
    edit.task?.waitingInputs ||
    edit.task?.target === "ward_allocation" ||
    edit.task?.target === "export" ||
    ctx.state.handedOff ||
    ctx.state.approval.pausePending
  )
    return false;
  const { tasks, incomplete } = await readRuleTasks(ctx.deps.prisma, ctx.run);
  const record = tasks.find(({ payload }) => payload.messageId === edit.messageId);
  if (incomplete || !record || edit !== ctx.state.ruleTurn) return false;
  // An independent unique claim survives a worker restart and subsequent
  // writes to the task's draft/status. It never records compute permission.
  const kind = "roster_rule_correction";
  const payload = { ruleTaskId: record.id };
  const claim = await ctx.deps.prisma.agentWorkbenchRecord.createMany({
    data: [
      {
        ...ruleTaskScope(ctx.run),
        kind,
        id: teamDigest({ ...payload, kind }),
        runId: ctx.runId,
        status: "claimed",
        payload,
        digest: teamDigest(payload),
      },
    ],
    skipDuplicates: true,
  });
  return claim.count === 1 && edit === ctx.state.ruleTurn;
}

const reviewResult = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["pending", "approved", "checked"]),
  ruleIds: z.array(z.string()).optional(),
  revisionEvidence: z.enum(["validated", "applied", "unverified"]).optional(),
});

// Observe both newly executed and replayed tools. Keep references only; tool
// output is not a current proof after a pause, file change or checkpoint restore.
export async function trackRuleResult(
  ctx: RunContext,
  started: RuleTurn | undefined,
  name: string,
  args: Record<string, unknown>,
  result: unknown,
) {
  const edit = ctx.state.ruleTurn;
  if (started !== edit) return result;
  if (name === "policy_workflow") {
    if (args.operation === "status" && args.jobOut) {
      const checked = reviewResult.safeParse(result);
      ctx.state.reviewJob =
        checked.success &&
        checked.data.id === args.id &&
        typeof args.jobOut === "string" &&
        (checked.data.revisionEvidence === "applied" ||
          checked.data.revisionEvidence === "validated")
          ? { id: checked.data.id, jobOut: args.jobOut }
          : "unverified";
    }
    if (
      edit &&
      args.operation === "review" &&
      args.purpose === "rule_change" &&
      edit.intent !== "notes" &&
      edit.intent !== "other"
    ) {
      const checked = reviewResult.safeParse(result);
      edit.intent = "edit";
      edit.review = undefined;
      const request = policyWorkflowInput.safeParse(args);
      if (
        checked.success &&
        request.success &&
        request.data.operation === "review" &&
        request.data.ruleIds &&
        sameRuleSet(checked.data.ruleIds, request.data.ruleIds)
      ) {
        const { baseline, baselineWorkingDirectory, policy, workingDirectory, ruleIds } =
          request.data;
        edit.review = {
          id: checked.data.id,
          ruleIds,
          capture: {
            operation: "capture",
            baseline,
            baselineWorkingDirectory,
            policy,
            workingDirectory,
          },
        };
      }
      ctx.state.reviewJob = undefined;
    }
  }
  if (edit && (name === "write_file" || name === "remember")) {
    const needsReview = noteRuleTool(edit, name, result);
    if (edit.draft && !edit.review) ctx.state.reviewJob = undefined;
    await recordRuleNote(ctx);
    if (needsReview && result && typeof result === "object")
      return {
        ...result,
        policyChange: edit.draft ? "draft_only" : "recorded_only",
        nextAction: noteOnlyReminder,
      };
  }
  return result;
}

async function currentReview(ctx: RunContext, id: string, jobOut?: string) {
  const { run, deps } = ctx;
  const service = new PolicyWorkflow({
    prisma: deps.prisma,
    sandbox: deps.sandbox,
  });
  const value = await bestEffort(
    "recheck the roster revision before reporting its status",
    service.turnStatus(run, id, jobOut, ctx.state.ruleTurn?.review),
  );
  const checked = reviewResult.safeParse(value);
  return checked.success && checked.data.id === id ? checked.data : undefined;
}

function jobSummary(evidence?: string) {
  if (evidence === "validated")
    return "**Roster validated.** The saved candidate passed independent checks against the reviewed rules.";
  if (evidence === "applied")
    return "**Policy applied.** The job used this revision. A validated roster has not been confirmed.";
  return "**Job not verified.** No current evidence links a checked result to this revision.";
}

export async function ruleTurnSummary(ctx: RunContext) {
  const edit = ctx.state.ruleTurn;
  if (ctx.state.handedOff) return;
  if (edit?.intent === "notes" && edit.recorded)
    return "**Note saved.** No current policy change was verified.";
  const watched = ctx.state.reviewJob;
  if (edit?.intent !== "edit") {
    if (edit?.storageRefused && !watched)
      return "**Not saved.** Scheduling rules need a checked Rost policy. No policy change was verified.";
    if (!watched) return;
    if (watched === "unverified") return jobSummary();
    return jobSummary((await currentReview(ctx, watched.id, watched.jobOut))?.revisionEvidence);
  }
  if (edit.review) {
    const jobOut =
      watched && watched !== "unverified" && watched.id === edit.review.id
        ? watched.jobOut
        : undefined;
    const live = await currentReview(ctx, edit.review.id, jobOut);
    if (!live || !sameRuleSet(live.ruleIds, edit.review.ruleIds)) {
      edit.review = undefined;
      edit.draft = true;
    } else {
      if (edit.task?.evidence?.review !== live.id) {
        edit.draft = true;
        await saveTask(ctx, "draft");
        return "**Policy draft checked.** The manager's rule change has not been linked to that revision.";
      }
      await saveTask(ctx, live.status === "approved" ? "approved" : "checked");
      if (jobOut && live.status !== "pending") return jobSummary(live.revisionEvidence);
      if (live.status === "approved")
        return "**Policy checked and approved.** The exact revision matches the saved decision.";
      return live.status === "pending"
        ? "**Policy checked.** The revised rules are ready for owner review."
        : "**Policy checked.** The revised rules passed source and controlled-language checks. This is not approval to run.";
    }
  }
  if (edit.task?.evidence) {
    const evidence = edit.task.evidence;
    const live = await bestEffort(
      "recheck the linked executable rule change",
      new PolicyWorkflow(ctx.deps).ruleTaskEvidence(ctx.run, evidence.review, evidence.ruleIds),
    );
    if (live?.month === evidence.month && live.fingerprint === evidence.fingerprint)
      return "**Linked to a checked policy revision.** Approval and run authorization are separate.";
    edit.task = { ...edit.task, evidence: undefined };
    edit.draft = true;
    await saveTask(ctx, "draft");
    return "**Policy task still open.** Its linked review could not be reverified.";
  }
  if (edit.task?.target === "ward_allocation" || edit.task?.target === "export") {
    await saveTask(
      ctx,
      edit.task.waitingInputs ? "scheduled" : edit.recorded ? "recorded" : "requested",
    );
    return edit.task.target === "ward_allocation"
      ? "**Change still open.** No executable ward allocation rule was verified in Rost."
      : "**Change still open.** The export logic still needs verification.";
  }
  if (edit.task?.waitingInputs || edit.task?.from) {
    await saveTask(ctx, "scheduled");
    const from = edit.task.from ? ` for ${edit.task.from}` : "";
    return `**Policy change queued${from}.** No executable change has been verified.`;
  }
  await saveTask(ctx, edit.draft ? "draft" : edit.recorded ? "recorded" : "requested");
  if (edit.draft)
    return "**Draft only.** The policy change still needs a current, verified rule review.";
  if (edit.recorded)
    return "**Recorded only.** Notes were saved, but no revised roster policy was verified. The rule change is still open.";
  return "**Rule change still open.** No checked policy revision was recorded.";
}
