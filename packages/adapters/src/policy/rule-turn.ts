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
  ruleRevisionLimit,
  ruleTarget,
  ruleTaskBranch,
  ruleTaskId,
  ruleTaskScope,
  statusForMonth,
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
  const current = ctx.state.ruleTurn;
  if (
    current?.intent === "edit" &&
    (current.messageId === messageId || current.task?.revisions?.includes(messageId))
  )
    return;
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
  if (current?.intent === "edit") {
    if (intent === "notes" || (intent === "other" && stopsRuleEdit(text))) {
      ctx.state.ruleTurn = {
        intent,
        messageId: current.messageId,
        readOnlyRequested: true,
        storedTask: current.storedTask,
        // Resume from any earlier correction must see the withdrawal as well.
        task: { revisions: current.task?.revisions },
      };
      await saveTask(ctx, "withdrawn");
      return;
    }
    // Steering can change the requested rules after a review was prepared.
    // Keep the original task open until the revised draft has been checked.
    const monthOnly = /this month only|only this month|只限本月|僅限本月/iu.test(text);
    if (intent === "edit" || monthOnly) {
      // A resumed stream can replay a message already filed on a different
      // task (including one explicitly withdrawn by the manager).
      const replay = await readRuleTasks(ctx.deps.prisma, run, messageId);
      if (ctx.state.ruleTurn !== current) return;
      if (replay.incomplete)
        return "Policy tasks need reconciliation before any new roster launch.";
      if (
        replay.tasks.some(
          ({ payload }) =>
            payload.messageId === messageId || payload.revisions?.includes(messageId),
        )
      )
        return;
      const timing = ruleTiming(text);
      const revisions = [...(current.task?.revisions ?? []), messageId];
      // Don't turn an unresolved monthly rule into an unrelated ward edit
      // or drop the oldest correction when the bounded record is full.
      const differentTarget =
        timing.target && timing.target !== (current.task?.target ?? "monthly_roster");
      const separate = differentTarget || revisions.length > ruleRevisionLimit;
      const caseMonth = anotherMonth
        ? undefined
        : (month ?? (differentTarget ? undefined : current.caseMonth));
      const scope = differentTarget ? undefined : current.task;
      ctx.state.ruleTurn = {
        intent: "edit",
        messageId: separate ? messageId : current.messageId,
        storedTask: separate ? undefined : current.storedTask,
        task: {
          target: scope?.target,
          from: scope?.from,
          through: timing.from ? timing.through : scope?.through,
          ...timing,
          ...(monthOnly && caseMonth ? { from: caseMonth, through: caseMonth } : {}),
          revisions: separate ? undefined : revisions,
          review: null,
        },
        caseMonth,
      };
      await saveTask(ctx, "draft");
    }
    return;
  }
  if (intent === "edit" || intent === "unknown") {
    // Codex can resume from either the source message or a later correction.
    // Recover the scoped request, never a cached decision or solve permission.
    const { tasks, incomplete } = await readRuleTasks(ctx.deps.prisma, run, messageId);
    if (ctx.state.ruleTurn !== current) return;
    const matching = tasks.filter(
      ({ payload }) => payload.messageId === messageId || payload.revisions?.includes(messageId),
    );
    const open = matching.filter(({ status }) => status !== "withdrawn");
    if (incomplete || open.length > 1 || (matching.length && !open.length)) {
      ctx.state.ruleTurn = { messageId, intent: "other", readOnlyRequested: true };
      if (incomplete || open.length > 1)
        return "Policy tasks need reconciliation before any new roster launch.";
      return;
    }
    const saved = open[0];
    if (saved) {
      const { payload, status } = saved;
      ctx.state.ruleTurn = {
        messageId: payload.messageId,
        intent: "edit",
        task: payload,
        storedTask: { digest: saved.digest, status: saved.storedStatus },
        caseMonth:
          payload.from === payload.through || (!anotherMonth && payload.from === month)
            ? payload.from
            : undefined,
        draft: status === "draft",
        recorded: status === "recorded",
      };
      return payload.evidence ? undefined : pendingEditReminder;
    }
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
  const open = tasks.filter((task) => {
    const { payload } = task;
    return (
      (!month || appliesTo(payload, month)) &&
      (resume ||
        (payload.target !== "export" && (payload.target !== "ward_allocation" || includeWard))) &&
      ["draft", "scheduled", "recorded", "requested"].includes(statusForMonth(task, month))
    );
  });
  if (!open.length) return;
  const [task] = open;
  if (resume && task && open.length === 1) {
    ctx.state.ruleTurn = {
      messageId: task.payload.messageId,
      intent: "edit",
      task: task.payload,
      storedTask: { digest: task.digest, status: task.storedStatus },
      caseMonth: month,
      draft: statusForMonth(task, month) === "draft",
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
  if (status !== "approved" && status !== "checked" && edit.task?.evidence) {
    const { evidence, earlierEvidence = [] } = edit.task;
    const month = edit.caseMonth ?? evidence.month;
    // A draft invalidates its own month only. Keep independent proofs for
    // other months of a standing request, without promoting any to current.
    const earlier = [...earlierEvidence, evidence].filter((proof) => proof.month !== month);
    if (earlier.length > 35) return false;
    edit.task = { ...edit.task, review: null, evidence: undefined, earlierEvidence: earlier };
  }
  const payload = taskPayload.parse({
    ...edit.task,
    branch: ruleTaskBranch(ctx.run),
    messageId: edit.messageId,
    review: edit.review?.id ?? null,
  });
  const digest = teamDigest(payload);
  const data = { status, payload, digest };
  const records = ctx.deps.prisma.agentWorkbenchRecord;
  // A second worker can resume the same task while this turn is finishing.
  // Never replace a newer scope or recreate a task that has been withdrawn.
  const written = edit.storedTask
    ? await records.updateMany({
        where: { ...ruleTaskScope(ctx.run), id, ...edit.storedTask },
        data,
      })
    : await records.createMany({
        data: [{ ...ruleTaskScope(ctx.run), id, runId: ctx.runId, ...data }],
        skipDuplicates: true,
      });
  if (edit !== ctx.state.ruleTurn) return false;
  if (written.count !== 1) {
    ctx.state.reviewJob = undefined;
    ctx.state.ruleTurn = {
      intent: "other",
      messageId: edit.messageId,
      readOnlyRequested: true,
      taskChanged: true,
    };
    return false;
  }
  edit.storedTask = { digest, status };
  return true;
}

function matchesStoredTask(edit: RuleTurn, row?: { digest: string; storedStatus: string }) {
  return (
    !!row && edit.storedTask?.digest === row.digest && edit.storedTask.status === row.storedStatus
  );
}

export async function recordRuleNote(ctx: RunContext) {
  const edit = ctx.state.ruleTurn;
  if (
    edit?.intent === "edit" &&
    !edit.review &&
    !edit.task?.waitingInputs &&
    (edit.draft || (edit.recorded && !edit.task?.evidence))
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
    const records = request.taskId ? await readRuleTasks(ctx.deps.prisma, ctx.run) : undefined;
    if (records?.incomplete) return { status: "task_history_needs_reconciliation" };
    const prior = records?.tasks.find(
      ({ id, status }) => id === request.taskId && status !== "checked" && status !== "approved",
    );
    if (request.taskId && !prior) return { status: "open_task_not_found" };
    if (edit !== ctx.state.ruleTurn) return { status: "rule_task_changed" };
    const existing = prior?.payload ?? edit.task;
    const joining = prior && prior.payload.messageId !== edit.messageId;
    const followUp = joining
      ? records?.tasks.find(({ payload }) => payload.messageId === edit.messageId)
      : undefined;
    if (prior && edit.storedTask && !matchesStoredTask(edit, joining ? followUp : prior))
      return { status: "rule_task_changed" };
    if (
      followUp &&
      (followUp.payload.review ||
        followUp.payload.evidence ||
        !["requested", "draft", "scheduled", "recorded"].includes(followUp.storedStatus))
    )
      return { status: "rule_task_changed" };
    // A replay can supply the original task ID. It still has to honor
    // the manager's most recent scope, including a one-month end date.
    const scope = edit.task;
    if (
      (prior?.payload.target && prior.payload.target !== request.target) ||
      (scope?.target && scope.target !== request.target) ||
      (scope?.from && scope.from !== request.from) ||
      (scope?.through && scope.through !== request.through)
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
            edit.messageId,
            ...(edit.task?.revisions ?? []),
          ]),
        ].filter((id) => id !== messageId)
      : existing?.revisions;
    if (revisions && revisions.length > ruleRevisionLimit)
      return { status: "task_history_needs_reconciliation" };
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
      const changed = new Error("Rule follow-up changed during merge");
      const updated = await ctx.deps.prisma
        .$transaction(async (tx) => {
          const saved = await tx.agentWorkbenchRecord.updateMany({
            where: {
              ...ruleTaskScope(ctx.run),
              id: prior.id,
              status: prior.storedStatus,
              digest: prior.digest,
            },
            data: { status, payload, digest: teamDigest(payload) },
          });
          if (saved.count !== 1) return false;
          if (followUp) {
            const merged = await tx.agentWorkbenchRecord.updateMany({
              where: {
                ...ruleTaskScope(ctx.run),
                id: followUp.id,
                digest: followUp.digest,
                status: followUp.storedStatus,
                runId: ctx.runId,
              },
              data: { status: "withdrawn" },
            });
            // Roll back the prior edit too if another turn changed this message.
            if (merged.count !== 1) throw changed;
          }
          return true;
        })
        .catch((error: unknown) => {
          if (error === changed) return false;
          throw error;
        });
      if (!updated || edit !== ctx.state.ruleTurn) return { status: "rule_task_changed" };
      edit.storedTask = { digest: teamDigest(payload), status };
    }
    edit.messageId = messageId;
    edit.intent = "edit";
    edit.task = value.data;
    if (!prior && !(await saveTask(ctx, status))) return { status: "rule_task_changed" };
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
    if (task.payload.messageId === edit.messageId && !matchesStoredTask(edit, task))
      return { status: "rule_task_changed" };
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
    const status = live.status === "approved" ? "approved" : "checked";
    const digest = teamDigest(payload);
    const updated = await ctx.deps.prisma.agentWorkbenchRecord.updateMany({
      where: {
        ...ruleTaskScope(ctx.run),
        id: task.id,
        digest: task.digest,
        status: task.storedStatus,
      },
      data: { payload, digest, status },
    });
    if (updated.count !== 1 || edit !== ctx.state.ruleTurn) return { status: "rule_task_changed" };
    if (task.payload.messageId === edit.messageId) {
      edit.task = payload;
      edit.storedTask = { digest, status };
    }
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
    tasks: selected.map((task) => {
      const { id, payload } = task;
      return {
        id,
        status: statusForMonth(task, request.month),
        instruction: texts.get(payload.messageId) ?? null,
        followUps: payload.revisions?.flatMap((id) => texts.get(id) ?? []),
        target: payload.target ?? "unspecified",
        from: payload.from,
        through: payload.through,
        verifiedMonth: (request.month ? taskEvidenceFor(payload, request.month) : payload.evidence)
          ?.month,
      };
    }),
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
  if (incomplete || !record || edit !== ctx.state.ruleTurn || !matchesStoredTask(edit, record))
    return false;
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
  // Only a live decision may mark this revision rejected, never a replayed tool result.
  if (value?.id === id && value.status === "rejected")
    return { id, status: "rejected" as const, revisionEvidence: undefined };
  const checked = reviewResult.safeParse(value);
  return checked.success && checked.data.id === id ? checked.data : undefined;
}

function jobSummary(evidence?: string) {
  if (evidence === "validated")
    return "**Roster validated.** The saved draft passed an independent check against the reviewed rules.";
  if (evidence === "applied")
    return "**Revised rules used.** Roster validation has not been confirmed.";
  return "**Run not verified.** Rakazo could not confirm that this run used the reviewed rules.";
}

const taskChangedSummary = "**Rule change still open.** The request changed during review.";

export async function ruleTurnSummary(ctx: RunContext) {
  const edit = ctx.state.ruleTurn;
  if (ctx.state.handedOff) return;
  if (edit?.taskChanged) return taskChangedSummary;
  if (edit?.intent === "notes" && edit.recorded)
    return "**Note saved.** A change to the roster rules has not been verified.";
  const watched = ctx.state.reviewJob;
  if (edit?.intent !== "edit") {
    if (edit?.storageRefused && !watched)
      return "**Rule not saved.** The change needs to be made and checked in the roster policy, not in notes.";
    if (!watched) return;
    if (watched === "unverified") return jobSummary();
    return jobSummary((await currentReview(ctx, watched.id, watched.jobOut))?.revisionEvidence);
  }
  if (edit.caseMonth && edit.task?.evidence && edit.caseMonth !== edit.task.evidence.month)
    return "**Rule change still open.** The checked draft is for another month.";
  if (edit.review) {
    const jobOut =
      watched && watched !== "unverified" && watched.id === edit.review.id
        ? watched.jobOut
        : undefined;
    const expected = edit.review;
    const live = await currentReview(ctx, expected.id, jobOut);
    if (ctx.state.ruleTurn !== edit || edit.review !== expected) return taskChangedSummary;
    if (live?.status === "rejected") {
      edit.review = undefined;
      edit.draft = true;
      if (!(await saveTask(ctx, "draft"))) return taskChangedSummary;
      return "**Revision rejected.** The rule change is still open.";
    }
    if (!live || !sameRuleSet(live.ruleIds, edit.review.ruleIds)) {
      edit.review = undefined;
      edit.draft = true;
      if (edit.task?.evidence) edit.task = { ...edit.task, review: null, evidence: undefined };
    } else {
      if (edit.task?.evidence?.review !== live.id) {
        edit.draft = true;
        if (!(await saveTask(ctx, "draft"))) return taskChangedSummary;
        return "**Draft checked.** Rakazo could not confirm that this draft covers your requested change.";
      }
      if (!(await saveTask(ctx, live.status === "approved" ? "approved" : "checked")))
        return taskChangedSummary;
      if (jobOut && live.status !== "pending") return jobSummary(live.revisionEvidence);
      if (live.status === "approved") return "**Policy checked and approved.**";
      return live.status === "pending"
        ? "**Policy checked.** The revised rules are ready for owner review."
        : "**Policy checked.** This does not authorize a roster run.";
    }
  }
  if (edit.task?.evidence) {
    const evidence = edit.task.evidence;
    const live = await bestEffort(
      "recheck the linked executable rule change",
      new PolicyWorkflow(ctx.deps).ruleTaskEvidence(ctx.run, evidence.review, evidence.ruleIds),
    );
    if (ctx.state.ruleTurn !== edit || edit.task?.evidence !== evidence) return taskChangedSummary;
    if (live?.month === evidence.month && live.fingerprint === evidence.fingerprint) {
      const { tasks, incomplete } = await readRuleTasks(ctx.deps.prisma, ctx.run, edit.messageId);
      const record = tasks.find(({ payload }) => payload.messageId === edit.messageId);
      if (
        incomplete ||
        ctx.state.ruleTurn !== edit ||
        edit.task?.evidence !== evidence ||
        !matchesStoredTask(edit, record) ||
        record?.payload.evidence?.review !== evidence.review
      )
        return taskChangedSummary;
      return "**Request linked to a checked draft.** This does not approve the policy or authorize a run.";
    }
    edit.task = { ...edit.task, evidence: undefined };
    edit.draft = true;
    if (!(await saveTask(ctx, "draft"))) return taskChangedSummary;
    return "**Rule change still open.** Rakazo could not confirm that the earlier review still applies.";
  }
  if (edit.task?.target === "ward_allocation" || edit.task?.target === "export") {
    if (
      !(await saveTask(
        ctx,
        edit.task.waitingInputs ? "scheduled" : edit.recorded ? "recorded" : "requested",
      ))
    )
      return taskChangedSummary;
    return edit.task.target === "ward_allocation"
      ? "**Change still open.** Rakazo could not verify the change in the ward assignment rules."
      : "**Change still open.** The file export still needs to be checked.";
  }
  if (edit.task?.waitingInputs || (edit.task?.from && !edit.draft && !edit.recorded)) {
    if (!(await saveTask(ctx, "scheduled"))) return taskChangedSummary;
    const from = edit.task.from ? ` for ${edit.task.from}` : "";
    return `**Policy change queued${from}.** The change still needs to be checked in the roster rules.`;
  }
  if (!(await saveTask(ctx, edit.draft ? "draft" : edit.recorded ? "recorded" : "requested")))
    return taskChangedSummary;
  if (edit.draft) return "**Draft only.** The latest rule changes still need to be checked.";
  if (edit.recorded)
    return "**Recorded only.** The note was saved, but the rule change is still open.";
  return "**Rule change still open.** No checked version of the new rules is on record.";
}
