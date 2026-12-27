import { rosterActionRequest, rosterActionToolName, rosterRerunRequest } from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import type { Run } from "@rakazo/db";
import { z } from "zod";
import { managerChatPolicy, PolicyWorkflow } from "../../policy/policy-workflow.js";
import type { RosterDraftReview } from "../../policy/roster-delivery.js";
import {
  currentOwnedRosterScope,
  launchReviewedRerun,
  readOwnedRosterProgress,
} from "../../policy/roster-launch.js";
import { scheduleOwnedRosterWatch } from "../../schedule-tools.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import type { ToolHandler } from "./run-tool-gate.js";
import { reviewBoundRosterAction } from "./run-tool-review.js";

export const rosterActionTool = {
  name: rosterActionToolName,
  description:
    "For a status question, use status to read the owned job or draft delivery; it never starts a solve. For a current owner's request to rerun an unchanged approved roster, use list_reruns then request_rerun with its exact YYYY-MM and desired drafts. Use explicit seconds only for a manager-specified limit. Otherwise choose adaptive seconds for a shorter run using comparable timingHistory and the requested quality, or usual when uncertain. The host caps adaptive time. Past timing is not permission. Do not ask for more approval when a job is already owned, its status is uncertain, or drafts are pending. Never substitute a shell launch.",
  inputSchema: {
    type: "object",
    properties: {
      ...z.toJSONSchema(rosterRerunRequest, { io: "input" }).properties,
      operation: { type: "string", enum: ["list_reruns", "request_rerun", "status"] },
    },
    required: ["operation"],
    additionalProperties: false,
  },
};
// Keep one top-level object for runtimes that require it. The server parser
// enforces the operation-specific required properties and forbids extras.

export async function delegatedRosterToolAvailable(deps: ExecutorDeps, run: Run) {
  if (deps.runtime.describe().id !== "codex" || run.trigger !== "user") return false;
  if (deps.hasOwnedRosterBoundary && !managerChatPolicy()) {
    const bot = await deps.prisma.bot.findFirst({
      where: {
        id: run.botId,
        userId: run.userId,
        spaceId: run.spaceId,
        profile: "roster",
        archivedAt: null,
      },
      select: { computerId: true },
    });
    if (bot?.computerId) {
      const scope = {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        computerId: bot.computerId,
        threadId: run.threadId,
        branchId: run.branchId,
        checkpointGeneration: run.checkpointGeneration,
      };
      if (deps.hasOwnedRosterBoundary(scope) && (await currentOwnedRosterScope(deps.prisma, scope)))
        return true;
    }
  }
  const verifier = deps.verifyRosterDraft;
  if (!deps.rosterReruns || !verifier) return false;
  const { months } = await new PolicyWorkflow(deps)
    .listDelegatedReruns(
      run,
      (review) => !!deps.rosterReruns?.(review) && verifier.supportsReview(review),
    )
    .catch(() => ({ months: [] }));
  return months.length === 1;
}

export const handleRosterAction: ToolHandler = async (ctx, call) => {
  const { deps, run, bot } = ctx;
  const verifier = deps.verifyRosterDraft;
  const input = rosterActionRequest.safeParse(call.args).data;
  if (!input) return call.finish({ error: "Invalid roster action." });
  if (
    managerChatPolicy() ||
    !ctx.source.ownerStartedRun ||
    ctx.source.ownerComputerRoutine ||
    ctx.source.messagingChannelRun ||
    ctx.thread.groupId ||
    ctx.thread.externalConversationId ||
    ctx.thread.id !== run.threadId ||
    run.trigger !== "user" ||
    !run.sourceMessageId ||
    ctx.state.ruleTurn?.intent === "edit" ||
    bot.profile !== "roster" ||
    bot.userId !== run.userId ||
    bot.computer?.scope !== "dedicated" ||
    bot.computer.state !== "running" ||
    bot.computerId !== bot.computer.id ||
    ctx.context.signal.aborted
  )
    return call.finish({ status: "unavailable", solveStarted: false });
  try {
    const progress = (caseMonth?: string, competingOnly?: boolean) =>
      readOwnedRosterProgress(
        deps.prisma,
        run,
        { owner: ctx.workerId, fence: ctx.fence },
        bot.computer!.id,
        { caseMonth, competingOnly },
      );
    if (input.operation === "status") {
      const result = await progress(input.case);
      return call.finish(
        result
          ? {
              status: "recorded_status",
              progress: result,
              recordedOnly: true,
              solveStarted: false,
            }
          : { status: "unavailable", solveStarted: false },
      );
    }
    if (input.operation === "request_rerun") {
      const existing = await progress(input.case, true);
      if (existing)
        return call.finish({
          status: "occupied",
          progress: existing,
          recordedOnly: true,
          solveStarted: false,
          action:
            "No new solve started. Report the existing job or pending drafts, without asking for another run approval.",
        });
    }
    const launcher = deps.rosterReruns?.({
      spaceId: run.spaceId,
      userId: run.userId,
      botId: bot.id,
      computerId: bot.computer.id,
    });
    if (!launcher || !verifier) return call.finish({ status: "unavailable", solveStarted: false });
    const workflow = new PolicyWorkflow(deps);
    const supportsReview = (review: RosterDraftReview) => verifier.supportsReview(review);
    if (input.operation === "list_reruns")
      return call.finish({
        ...(await workflow.listDelegatedReruns(run, supportsReview, true)),
        solveStarted: false,
      });

    const prepared = await workflow.prepareDelegatedRerun(run, input.case, input.duration);
    if (prepared.status !== "ready") return call.finish({ ...prepared, solveStarted: false });
    if (!supportsReview({ ...prepared.scope, reviewDigest: prepared.reviewDigest }))
      return call.finish({ status: "delivery_unavailable", solveStarted: false });
    const { status: _ready, ...admission } = prepared;
    const result = await launchReviewedRerun(
      deps.prisma,
      {
        ...admission,
        runId: run.id,
        sourceMessageId: run.sourceMessageId,
        workerId: ctx.workerId,
        leaseFence: ctx.fence,
        outputs: input.outputs,
      },
      {
        attest: (request) => launcher.attest(request),
        start: (request) => launcher.start(request),
        registerWatch: (request, receipt) => scheduleOwnedRosterWatch(deps, request, receipt),
      },
      {
        redactUserTask: (text) => redactSecrets(text, ctx.secrets),
        judge: (request, digest) => reviewBoundRosterAction(ctx, request, digest),
      },
    );
    if (result.status === "below_minimum") return call.finish({ ...result, solveStarted: false });
    return call.finish({
      status: result.status,
      solveStarted: [
        "running",
        "watching",
        "watch_unconfirmed",
        "terminal",
        "failed",
        "no_candidate",
        "validating",
        "delivered",
      ].includes(result.status)
        ? true
        : result.status === "dispatching" || result.status === "outcome_unknown"
          ? null
          : false,
      ...(["running", "watching"].includes(result.status) ? { seconds: prepared.seconds } : {}),
      ...(result.status === "occupied"
        ? {
            progress: await progress(input.case, true),
            recordedOnly: true,
            action:
              "No new solve started. Another job or request needs attention; do not ask for another run approval.",
          }
        : {}),
    });
  } catch {
    if (input.operation === "status")
      return call.finish({ status: "status_unavailable", solveStarted: false });
    // An exception could follow dispatch. Do not describe it as proof nothing was started.
    return call.finish({
      status: "unconfirmed",
      solveStarted: null,
      action: "Inspect the same owned job. Do not retry.",
    });
  }
};
