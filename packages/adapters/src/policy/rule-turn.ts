import { readJsonColumn } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { RunContext } from "../runs/assembly/run-context.js";
import { teamDigest } from "../teams/team-policy.js";
import { PolicyWorkflow } from "./policy-workflow.js";
import { policyWorkflowInput } from "./policy-workflow-input.js";
import { noteOnlyReminder, pendingEditReminder } from "./roster-edit.prompt.js";
import { sameRuleSet } from "./rule-delta.js";
import type { RuleTurn } from "./rule-intent.js";
import { asksToResumeEdit, noteRuleTool, ruleIntent, stopsRuleEdit } from "./rule-intent.js";
import { isRerun } from "./solve-memory.js";

const kind = "roster_rule_task";

function scope({ run }: RunContext) {
  return { kind, spaceId: run.spaceId, userId: run.userId, botId: run.botId };
}

function branch({ run }: RunContext) {
  return teamDigest({
    thread: run.threadId,
    branch: run.branchId,
    generation: run.checkpointGeneration,
  });
}

function taskId(ctx: RunContext, messageId: string) {
  return teamDigest({ ...scope(ctx), branch: branch(ctx), messageId });
}

export async function beginRuleTurn(ctx: RunContext, messageId: string, text: string) {
  const { run, bot } = ctx;
  if (
    bot.profile === "general" ||
    bot.userId !== run.userId ||
    ctx.thread.groupId ||
    ctx.source.messagingChannelRun ||
    !["user", "follow_up"].includes(run.trigger) ||
    !ctx.tools.offered.some((tool) => tool.name === "policy_workflow")
  )
    return;
  const intent = ruleIntent(text);
  ctx.state.reviewJob = undefined;
  if (
    run.trigger === "user" &&
    run.sourceMessageId === messageId &&
    isRerun(text) &&
    !ctx.state.ruleTurn
  ) {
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
      ctx.state.ruleTurn = { intent, messageId: current.messageId };
      await saveTask(ctx, "withdrawn");
      return;
    }
    // Steering can change the requested rules after a review was prepared.
    // Keep the original task open until the revised draft has been checked.
    if (intent === "edit" || /this month only|only this month|只限本月|僅限本月/iu.test(text))
      ctx.state.ruleTurn = { ...current, review: undefined };
    return;
  }
  ctx.state.ruleTurn = { messageId, intent };
  if (!asksToResumeEdit(text) || intent === "notes" || intent === "other") {
    if (intent === "edit") await saveTask(ctx, "requested");
    return;
  }
  const open = await ctx.deps.prisma.agentWorkbenchRecord.findMany({
    where: {
      ...scope(ctx),
      status: { in: ["requested", "recorded", "draft"] },
      payload: { path: ["branch"], equals: branch(ctx) },
    },
    select: { id: true, payload: true, status: true },
    take: 2,
  });
  if (!open.length) return;
  const [task] = open;
  if (task && open.length === 1) {
    const pending = readJsonColumn(
      z.object({ messageId: z.string(), branch: z.string() }),
      task.payload,
      { table: "agent_workbench_records", column: "payload", id: task.id },
      "reject",
    );
    if (pending.branch === branch(ctx) && task.id === taskId(ctx, pending.messageId)) {
      ctx.state.ruleTurn = {
        messageId: pending.messageId,
        intent: "edit",
        draft: task.status === "draft",
        recorded: task.status === "recorded",
      };
    }
  }
  return pendingEditReminder;
}

// Store only scope, message and review references. Never copy the request,
// assignments or generated policy into the tracking record.
async function saveTask(ctx: RunContext, status: string) {
  const edit = ctx.state.ruleTurn;
  if (!edit) return;
  const id = taskId(ctx, edit.messageId);
  const payload = {
    branch: branch(ctx),
    messageId: edit.messageId,
    review: edit.review?.id ?? null,
  };
  const data = { status, payload, digest: teamDigest(payload) };
  await ctx.deps.prisma.agentWorkbenchRecord.upsert({
    where: { id },
    create: { ...scope(ctx), id, runId: ctx.runId, ...data },
    update: status === "requested" ? {} : data,
  });
}

export async function recordRuleNote(ctx: RunContext) {
  const edit = ctx.state.ruleTurn;
  if (edit?.intent === "edit" && !edit.review && (edit.draft || edit.recorded))
    await saveTask(ctx, edit.draft ? "draft" : "recorded");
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
  const service = new PolicyWorkflow({ prisma: deps.prisma, sandbox: deps.sandbox });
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
      await saveTask(ctx, live.status === "approved" ? "approved" : "checked");
      if (jobOut && live.status !== "pending") return jobSummary(live.revisionEvidence);
      if (live.status === "approved")
        return "**Policy checked and approved.** The exact revision matches the saved decision.";
      return live.status === "pending"
        ? "**Policy checked.** The revised rules are ready for owner review."
        : "**Policy checked.** The revised rules passed source and controlled-language checks. This is not approval to run.";
    }
  }
  await saveTask(ctx, edit.draft ? "draft" : edit.recorded ? "recorded" : "requested");
  if (edit.draft)
    return "**Draft only.** The policy change still needs a current, verified rule review.";
  if (edit.recorded)
    return "**Recorded only.** Notes were saved, but no revised roster policy was verified. The rule change is still open.";
  return "**Rule change still open.** No checked policy revision was recorded.";
}
