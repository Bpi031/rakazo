import {
  formTools,
  leadershipTools,
  nativeReadTools,
  rosterActionToolName,
  workbenchTools,
  workflowTools,
} from "@rakazo/contracts";
import { reportTools } from "../../agent-report.js";
import { AgentWorkbench, workbenchEnabled } from "../../agent-workbench.js";
import { nativeEnabled } from "../../native-control.js";
import { PriorityService, priorityTools } from "../../policy/policy-priorities.js";
import {
  managerChatPolicy,
  PolicyWorkflow,
  policyWorkflowTools,
} from "../../policy/policy-workflow.js";
import { ruleReviewTool } from "../../policy/policy-workflow.tool-definition.js";
import { handleRuleTask, ruleTaskTool, ruleTaskToolName } from "../../policy/rule-turn.js";
import { TeamLeadershipService } from "../../teams/team-leadership.js";
import { observeTeamComputers } from "../../teams/team-observer.js";
import { teamMessagingEnabled, teamTools } from "../../teams/team-policy.js";
import { TeamService } from "../../teams/team-service.js";
import { TeamWorkflowService } from "../../teams/team-workflows.js";
import { publishMessage } from "../assembly/run-messages.js";
import type { ToolHandler, ToolHandlers } from "./run-tool-gate.js";
import { handleRosterAction, rosterActionTool } from "./run-tools-roster.js";

const team = [...teamTools, ...workflowTools, ...leadershipTools];
const roster = [...priorityTools, ...policyWorkflowTools, ...reportTools];
export const MANAGED_TOOL_NAMES: ReadonlySet<string> = new Set(
  [
    ...team,
    ...roster,
    rosterActionTool,
    ruleTaskTool,
    ...workbenchTools,
    ...formTools,
    ...nativeReadTools,
  ].map(({ name }) => name),
);

export function managedTools(input: {
  runtime: string;
  roster: boolean;
  privateRoster?: boolean;
  legacyRuleTracking?: boolean;
  rosterAction?: boolean;
  direct: boolean;
  completion: boolean;
}) {
  const { runtime, roster: rosterEnabled, direct, completion } = input;
  if (!direct && !completion) return [];
  const codex = runtime === "codex";
  return [
    ...(direct && teamMessagingEnabled() ? team : []),
    ...(codex && rosterEnabled ? roster : []),
    ...(codex && input.direct && input.privateRoster && input.rosterAction && !managerChatPolicy()
      ? [rosterActionTool]
      : []),
    ...(runtime === "pi" && direct && rosterEnabled && input.privateRoster ? [ruleReviewTool] : []),
    ...(direct &&
    rosterEnabled &&
    ((input.privateRoster && (codex || runtime === "pi")) || (codex && input.legacyRuleTracking))
      ? [ruleTaskTool]
      : []),
    ...(codex && direct && workbenchEnabled() ? [...workbenchTools, ...formTools] : []),
    ...(codex && direct && workbenchEnabled() && nativeEnabled() ? nativeReadTools : []),
  ];
}

function owned(handler: ToolHandler): ToolHandler {
  return async (ctx, call) => {
    if (
      !ctx.tools.offered.some(({ name }) => name === call.name) ||
      ctx.run.userId !== ctx.bot.userId ||
      (await ctx.trust.receivedOutsideMessage())
    )
      return call.finish({
        error: "This action requires the bot owner's private chat.",
      });
    return handler(ctx, call);
  };
}

export const managedToolHandlers: ToolHandlers = {
  [rosterActionToolName]: owned(handleRosterAction),
  [ruleTaskToolName]: owned(async (ctx, call) => call.finish(await handleRuleTask(ctx, call.args))),
  team_management: owned(async (ctx, call) =>
    call.finish(
      await new TeamService({
        ...ctx.deps,
        observe: observeTeamComputers,
      }).agent(ctx.runId, call.effectKey, call.args),
    ),
  ),
  team_workflows: owned(async (ctx, call) =>
    call.finish(
      await new TeamWorkflowService(ctx.deps.prisma, ctx.deps.jobs).agent(
        ctx.runId,
        call.effectKey,
        call.args,
      ),
    ),
  ),
  team_leadership: owned(async (ctx, call) =>
    call.finish(
      await new TeamLeadershipService(ctx.deps.prisma).agent(ctx.runId, call.effectKey, call.args),
    ),
  ),
  workspace_control: owned(async (ctx, call) =>
    call.finish(
      await new AgentWorkbench({
        prisma: ctx.deps.prisma,
        sandbox: ctx.deps.sandbox,
      }).agent(ctx.runId, call.effectKey, call.args),
    ),
  ),
  rule_priorities: owned(async (ctx, call) => {
    const { deps, run } = ctx;
    const result = await new PriorityService({
      prisma: deps.prisma,
      sandbox: deps.sandbox,
      dataDir: deps.dataDir ?? "/data",
    }).agent(run.id, call.args);
    if (call.args.operation === "review" && "id" in result && typeof result.id === "string") {
      const message = await publishMessage(
        deps,
        run,
        "bot",
        [{ kind: "policy_review", reviewId: result.id, botId: run.botId }],
        undefined,
        `policy-review:${call.effectKey}`,
      );
      if (message) ctx.state.reply.publishedMidTurnUserMessage = true;
    }
    return call.finish(result);
  }),
  policy_workflow: owned(async (ctx, call) => {
    const { deps, run } = ctx;
    const edit = ctx.state.ruleTurn;
    if (
      call.args.operation === "review" &&
      call.args.purpose === "rule_change" &&
      (!edit || edit.intent === "notes" || edit.intent === "other")
    )
      return call.finish({
        error:
          "No current rule edit requested. Do not submit a draft for an explanation or notes-only request.",
        solveStarted: false,
      });
    if (
      deps.runtime.describe().id !== "codex" &&
      (ctx.bot.profile !== "roster" ||
        call.args.operation !== "review" ||
        call.args.purpose !== "rule_change")
    )
      return call.finish({
        error: "Only private roster rule review is available.",
      });
    if (
      call.args.operation === "review" &&
      call.args.purpose === "rule_change" &&
      (edit?.task?.target === "ward_allocation" || edit?.task?.target === "export")
    )
      return call.finish({
        status: "wrong_executable_target",
        solveStarted: false,
      });
    const result = await new PolicyWorkflow({
      prisma: deps.prisma,
      sandbox: deps.sandbox,
    }).agent(run.id, call.effectKey, call.args, edit?.task);
    if (call.args.operation === "review" && call.args.purpose === "rule_change") {
      if (!edit || edit !== ctx.state.ruleTurn)
        return call.finish({
          status: "revision_required",
          action:
            "The request changed during review. Reconcile the latest message before submitting a new revision. Do not launch the earlier draft.",
          solveStarted: false,
        });
    }
    if (
      !managerChatPolicy() &&
      ["review", "amendment_review", "relaxation_review"].includes(String(call.args.operation)) &&
      "id" in result &&
      typeof result.id === "string" &&
      "status" in result &&
      result.status === "pending"
    ) {
      const message = await publishMessage(
        deps,
        run,
        "bot",
        [{ kind: "policy_approval", reviewId: result.id, botId: run.botId }],
        undefined,
        `policy-owner:${call.effectKey}`,
      );
      if (message) ctx.state.reply.publishedMidTurnUserMessage = true;
    }
    return call.finish(result);
  }),
};
