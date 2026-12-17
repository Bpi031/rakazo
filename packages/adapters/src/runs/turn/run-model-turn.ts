import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { modelRoleConnectionId } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, isAppConnectionFollowUp, redactSecrets } from "@rakazo/core";
import {
  assertCheckpointGeneration,
  CheckpointConflictError,
  deferSteering,
  isDatabaseUnavailable,
  protectSteering,
  recordUsage,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { AgentWorkbench, workbenchEnabled } from "../../agent-workbench.js";
import { ComputerBusyError } from "../../computers/computer-lifecycle.js";
import { managedWorkspace } from "../../managed-workspace.js";
import {
  NativeAttemptLostError,
  NativeControl,
  NativeSessionBusyError,
  nativeEnabled,
} from "../../native-control.js";
import { nativeHelper } from "../../native-helper.js";
import { policyWorkflowInstruction } from "../../policy/policy-workflow.js";
import { rosterMemoryGuidance, rosterStorageOnly } from "../../policy/roster-edit.prompt.js";
import { rosterMemoryContext, usesRosterStorage } from "../../policy/rule-storage.js";
import {
  beginRuleTurn,
  claimRuleCorrection,
  ruleTaskToolName,
  trackRuleResult,
} from "../../policy/rule-turn.js";
import { isStrategicInitiativeRun } from "../../routines/strategic-initiative.js";
import { personSpeaker } from "../../runtime/context/history-speakers.js";
import { backgroundHelpersAllowed } from "../../tasks/background-helpers.js";
import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import { promptVersion } from "../assembly/prompt-version.js";
import type { AssembledTurn } from "../assembly/run-assembly.js";
import {
  botEmailInstruction,
  currentTurnDataPrompt,
  runIdentityInstruction,
  userTurnInstructions,
} from "../assembly/run-instructions.prompt.js";
import {
  GROUP_UNADDRESSED_REPLY_GUIDANCE,
  runReplyGuidance,
} from "../assembly/run-replies.prompt.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { completeRun } from "../lifecycle/run-complete.js";
import { failRun, handoffEndedTurn, requeueRunAfterDatabaseOutage } from "../lifecycle/run-fail.js";
import { renewRunLease } from "../lifecycle/run-lifecycle.js";
import { searchRunTools } from "../tools/run-tool-search.js";
import { followUpsOffered, offeredFleetTools } from "../tools/run-tool-selection.js";
import { applyTool } from "../tools/run-tools.js";
import { consumeRunEvents } from "./run-turn.js";
import { claimRunSteering } from "./run-turn-images.js";
import { appendToolCompletionAudit, toolCompletionOutcome } from "./tool-completion-audit.js";
import { toolResultFingerprint } from "./tool-loop.js";
import { keepToolStepResult } from "./tool-step-calls.js";

export async function runModelTurn(
  services: RunExecutorServices,
  hold: RunHold,
  turn: AssembledTurn,
) {
  const { deps, runId, workerId, fence } = hold;
  const { checkpointLoadError } = turn.saved;
  const { context } = turn.connected;
  const { resolved } = turn.model;
  const { activeModel } = turn.fallbacks;
  const { ctx } = turn;
  const { state } = turn.ctx;
  // Shutdown must not finalize the attempt. The finally block queues the run
  // when this worker still owns it.
  const interruptedByShutdown = async () => {
    if (!deps.shutdownSignal?.aborted) return false;
    if (!ctx.state.terminalCheckpointComplete) {
      await ctx.computer.checkpoint.flush().catch(() => undefined);
    }
    return true;
  };
  try {
    if (checkpointLoadError) throw checkpointLoadError;
    if (typeof hold.run.checkpointGeneration === "number")
      await assertCheckpointGeneration(
        deps.prisma,
        hold.run.threadId,
        hold.run.checkpointGeneration,
      );
    // Recorded only once setup is done, so a setup failure is not charged to the prompt.
    // A label for comparing releases: failing to record it never fails the run.
    await Promise.resolve()
      .then(() =>
        deps.prisma.run.updateMany({
          where: {
            id: runId,
            status: "running",
            leaseOwner: workerId,
            leaseFence: fence,
          },
          data: { promptVersion: promptVersion() },
        }),
      )
      .catch((error: unknown) => getLogger().warn("run.prompt_version_failed", { error }));
    const request = await modelTurnRequest(services, hold, turn);
    const runtimeContext = {
      ...context,
      signal: AbortSignal.any([context.signal, ctx.runtimeAbortController.signal]),
    };
    const events = deps.runtime.run(request, runtimeContext);
    let completed = false;
    async function* observeTerminal(): AsyncGenerator<AgentRuntimeEvent> {
      for await (const event of events) {
        if (event.type === "done") completed = true;
        yield event;
      }
    }
    if (await consumeRunEvents(ctx, observeTerminal())) return;
    if (await interruptedByShutdown()) return;
    if (typeof hold.run.checkpointGeneration === "number")
      await assertCheckpointGeneration(
        deps.prisma,
        hold.run.threadId,
        hold.run.checkpointGeneration,
      );
    if (
      completed &&
      !runtimeContext.signal.aborted &&
      request.tools.some(({ name }) => name === ruleTaskToolName) &&
      !request.resumeFromCheckpoint &&
      !request.turnCheckpoint &&
      (await renewRunLease(deps, runId, workerId, fence)) &&
      (await claimRuleCorrection(ctx))
    ) {
      const suffix = `rule-correction-${randomUUID()}.rost`;
      const correction = policyCorrectionRequest(request, suffix);
      state.reply.assistantTurnBreakPending = true;
      const correctionContext = {
        ...runtimeContext,
        signal: AbortSignal.any([runtimeContext.signal, AbortSignal.timeout(120_000)]),
      };
      try {
        if (await consumeRunEvents(ctx, deps.runtime.run(correction, correctionContext))) return;
      } catch (error) {
        if (
          runtimeContext.signal.aborted ||
          error instanceof CheckpointConflictError ||
          error instanceof NativeAttemptLostError ||
          isDatabaseUnavailable(error)
        )
          throw error;
        // The original turn completed. A failed correction leaves the task
        // open; it is not a provider retry or permission to start a job.
        getLogger().warn("roster.rule_correction_unfinished", { runId });
      }
      if (await interruptedByShutdown()) return;
      if (typeof hold.run.checkpointGeneration === "number")
        await assertCheckpointGeneration(
          deps.prisma,
          hold.run.threadId,
          hold.run.checkpointGeneration,
        );
    }
    if (
      turn.capabilities.ownerStartedRun &&
      deps.runtime.describe().id === "codex" &&
      workbenchEnabled()
    ) {
      await new AgentWorkbench({
        prisma: deps.prisma,
        sandbox: deps.sandbox,
      }).hook(runId, "finish-boundary");
    }
    await completeRun(ctx);
  } catch (turnError) {
    if (await interruptedByShutdown()) return;
    if (
      turnError instanceof CheckpointConflictError ||
      turnError instanceof NativeAttemptLostError
    ) {
      hold.lease.valid = false;
      ctx.runtimeAbortController.abort();
      return;
    }
    let caughtError = turnError;
    if (caughtError instanceof NativeSessionBusyError) throw new ComputerBusyError();
    if (handoffEndedTurn(state, caughtError)) {
      try {
        await completeRun(ctx);
        return;
      } catch (completionError) {
        caughtError = completionError;
      }
    }
    if (isDatabaseUnavailable(caughtError)) {
      await requeueRunAfterDatabaseOutage(ctx);
      return;
    }
    await failRun(ctx, caughtError, {
      ownCredential: resolved.ownCredential,
      active: activeModel,
    });
  }
}

const correctionTools = new Set([
  "list_files",
  "read_file",
  "write_file",
  "policy_workflow",
  ruleTaskToolName,
]);

export function policyCorrectionRequest(request: AgentRunRequest, suffix: string): AgentRunRequest {
  return {
    ...request,
    policyCorrection: true,
    nativeControl: undefined,
    selectedSkill: undefined,
    runHelper: undefined,
    fallbackModels: [],
    computerModel: undefined,
    resolveFallbackModel: undefined,
    resolveModel: undefined,
    searchTools: undefined,
    claimSteering: undefined,
    resumeFromCheckpoint: undefined,
    turnCheckpoint: undefined,
    tools: request.tools.filter(({ name }) => correctionTools.has(name)),
    prompt: [
      request.prompt,
      "One policy-only correction: no checked policy was produced. Inspect the latest owned baseline. If the meaning and input facts are clear, write a separate roster draft and request policy_workflow rule_change review. Otherwise report exactly what is missing. Do not start a solve, apply a policy, or edit the baseline.",
      `For this pass write only a new draft named ${suffix}, in the matching case directory under workspace/.`,
    ].join("\n\n"),
    executeTool: async (name, args, ...rest) => {
      const path = args.path;
      const allowed =
        correctionTools.has(name) &&
        (name !== "policy_workflow" ||
          (args.operation === "review" && args.purpose === "rule_change")) &&
        (name !== ruleTaskToolName || args.operation === "list" || args.operation === "verify") &&
        (name !== "write_file" ||
          (typeof path === "string" &&
            /^workspace\/(?:[\w.-]+\/)*[\w.-]+\.rost$/.test(path) &&
            path.endsWith(`/${suffix}`) &&
            !path.split("/").some((part) => part === ".." || part === ".")));
      if (!allowed || !request.executeTool)
        return {
          error: "Only a separate policy draft and review are available in this pass.",
        };
      return request.executeTool(name, args, ...rest);
    },
  };
}

async function modelTurnRequest(
  services: RunExecutorServices,
  hold: RunHold,
  turn: AssembledTurn,
): Promise<AgentRunRequest> {
  const { contextStrategy, resolveConnectedModel } = services;
  const { deps, run, runId, workerId, fence, secrets: runSecrets } = hold;
  const { takeoverResume } = hold.takeover;
  const { checkpointModelResolver } = turn.saved;
  const { agentEnvironmentInstruction, bot, thread } = turn.records;
  const { context } = turn.connected;
  const { people, speakers } = turn.thread;
  const {
    allowSilentEmptyRun,
    currentRunRequiresImageInput,
    currentTurnImages,
    currentTurnMessage,
    emptyResponseText,
    groupReplyOptional,
    memoryContext,
    scratchpadContext,
    ticketContext,
    turnBlocks,
  } = turn.turnContext;
  const { scripted } = turn.model;
  const { currentTurnFiles, pendingTurnFiles } = turn.computer;
  const {
    botEmail,
    computerModel,
    disabledBuiltinTools,
    emailInbox,
    groupContext,
    mainRunModel,
    messagingContext,
    ownerStartedRun,
    pageBrowserAllowed,
    replyMode,
    sourceMessage,
    userComputer,
  } = turn.capabilities;
  const { strategicBuiltins, taskCatalogInstruction, tools, unavailableToolReasons } = turn.tools;
  const { computerInstruction, workspaceInstruction } = turn.computerInstructions;
  const {
    agentSkillsLine,
    botDirectory,
    hasHistoricalContext,
    pluginLine,
    prompt,
    runtimeHistory,
    resumeHistoryMessageIds,
    resumeAnswerReplyContexts,
    taskPrompt,
    taughtSkillsLine,
    turnCheckpoint,
  } = turn.prompt;
  const {
    activeModel,
    fallbackKey,
    fallbackModelIds,
    fallbackModelKeys,
    fallbackModels,
    verbatimMcpServers,
  } = turn.fallbacks;
  const { ctx } = turn;
  const { script, state } = turn.ctx;
  const managed = deps.runtime.describe().id === "codex";
  const reminder =
    currentTurnMessage?.role === "user" && !scripted
      ? await beginRuleTurn(
          ctx,
          currentTurnMessage.id,
          currentTurnMessage.blocks
            .map((block) => (block.kind === "text" ? block.text : ""))
            .join("\n"),
        )
      : undefined;
  const openRuntimeSession =
    managed && deps.sandbox.openRuntimeSession
      ? async (request: Parameters<NonNullable<AgentRunRequest["openRuntimeSession"]>>[0]) => {
          const ref = await ctx.computer.get("tool", "native_session");
          return deps.sandbox.openRuntimeSession!(ref, request, context);
        }
      : undefined;
  const workbench =
    managed && ownerStartedRun && workbenchEnabled()
      ? new AgentWorkbench({ prisma: deps.prisma, sandbox: deps.sandbox })
      : undefined;
  const workspaceState = await workbench?.turnContext(runId);
  const native =
    workbench && nativeEnabled() ? new NativeControl(deps.prisma, deps.sandbox) : undefined;
  const nativeAttempt = { runId, leaseOwner: workerId, leaseFence: fence };
  const nativeState = await native?.view(
    {
      userId: run.userId,
      spaceId: run.spaceId,
      email: "",
      isDeploymentOwner: false,
    },
    bot.id,
  );
  if (workbench) await workbench.hook(runId, "private-owner");
  const { effects } = turn.ctx.state;
  // The scripted runtime interprets the prompt as fixture commands.
  const currentTurnDataInPrompt =
    !scripted && (run.trigger === "user" || run.trigger === "follow_up");
  const rosterStorage = usesRosterStorage(ctx);
  const redactedMemoryContext = memoryContext
    ? redactSecrets(rosterStorage ? rosterMemoryContext(memoryContext) : memoryContext, runSecrets)
    : undefined;
  const redactedScratchpadContext = scratchpadContext
    ? redactSecrets(scratchpadContext, runSecrets)
    : undefined;
  // Keep these snapshots on the live turn. Replayed history comes from stored chat messages.
  const turnData = currentTurnDataInPrompt
    ? currentTurnDataPrompt(redactedMemoryContext, redactedScratchpadContext)
    : undefined;
  return {
    botId: bot.id,
    verbatimMcpServers,
    threadId: thread.id,
    runId,
    ...(managed
      ? {
          workspace: managedWorkspace(ctx.computer.mode, bot.id),
          openRuntimeSession,
          selectedSkill: workspaceState?.selectedSkill,
          runHelper:
            native && openRuntimeSession
              ? (args, executionId) =>
                  nativeHelper(deps, nativeAttempt, executionId, args, openRuntimeSession, context)
              : workbench
                ? (args, executionId) => workbench.helper(nativeAttempt, executionId, args)
                : undefined,
          nativeControl: native
            ? {
                mode:
                  (nativeState?.preferences as { mode?: string })?.mode === "plan"
                    ? "plan"
                    : "execute",
                prepare: (fingerprint) =>
                  native.prepare(
                    nativeAttempt,
                    fingerprint,
                    run.status === "queued" ? run.checkpoint : undefined,
                  ),
                observe: (kind, payload) => native.observe(nativeAttempt, kind, payload),
                finish: (value) => native.finish(nativeAttempt, value),
                receipt: (raw) => native.receipt(nativeAttempt, raw),
                tool: (name, args) => native.tool(nativeAttempt, name, args),
              }
            : undefined,
          protectSteering: (id: string) =>
            protectSteering(deps.prisma, {
              threadId: thread.id,
              botId: bot.id,
              runId,
              leaseOwner: workerId,
              leaseFence: fence,
              id,
            }),
          deferSteering: (ids: string[]) =>
            deferSteering(deps.prisma, {
              threadId: thread.id,
              botId: bot.id,
              runId,
              leaseOwner: workerId,
              leaseFence: fence,
              ids,
              seenIds: [],
            }),
        }
      : {}),
    usageOperationKind: run.trigger === BACKGROUND_HELPER_TRIGGER ? "subagent" : "answer",
    routineId: run.routineId,
    // Runtimes replay the original request because the new prompt only announces the connection.
    sourceMessageId: isAppConnectionFollowUp(run) ? null : run.sourceMessageId,
    onUsage: async (event) => {
      await recordUsage(deps.prisma, event, {
        spaceId: run.spaceId,
        botId: bot.id,
        userId: run.userId,
        runId,
        parentRunId: runId,
        operationId: runId,
      });
    },
    prompt: [prompt, turnData, reminder].filter(Boolean).join("\n\n"),
    ...(speakers &&
    (run.trigger === "user" || (run.trigger === "follow_up" && sourceMessage?.role === "user"))
      ? { promptSpeaker: personSpeaker(people, run.userId) }
      : {}),
    // Keep an explicit executor override, but let the runtime select
    // cache-aware context for connections declaring a cache window.
    contextStrategy: deps.contextStrategy,
    ...runtimeInstructions(managed, {
      botInstructions: [
        runIdentityInstruction(bot, run.trigger),
        botEmail
          ? botEmailInstruction(botEmail, {
              // Only the tools this bot has: its owner may turn any of them off.
              read: emailInbox && !disabledBuiltinTools.has("read_email"),
              send: emailInbox && Boolean(deps.email) && !disabledBuiltinTools.has("send_email"),
              delete: emailInbox && !disabledBuiltinTools.has("delete_email"),
            })
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
      groupContext: groupReplyOptional
        ? [groupContext, GROUP_UNADDRESSED_REPLY_GUIDANCE].filter(Boolean).join("\n")
        : groupContext,
      messagingContext,
      redactedMemoryContext,
      redactedScratchpadContext,
      currentTurnDataInPrompt,
      redactedTicketContext: ticketContext ? redactSecrets(ticketContext, runSecrets) : undefined,
      hasHistoricalContext,
      // A background helper is not offered the history tools, so it gets no guidance on them.
      historyRetrievalEnabled:
        contextStrategy !== "current" && tools.some((tool) => tool.name === "search_history"),
      historyMyChats: ctx.source.myChatsAllowed,
      computerInstruction,
      pageBrowserAllowed,
      taskCatalogInstruction,
      workspaceInstruction,
      rosterStorage,
      agentEnvironmentInstruction: tools.some(({ name }) => name === "policy_workflow")
        ? [agentEnvironmentInstruction, policyWorkflowInstruction()].filter(Boolean).join("\n\n")
        : rosterStorage
          ? [agentEnvironmentInstruction, rosterStorageOnly].filter(Boolean).join("\n\n")
          : agentEnvironmentInstruction,
      botDirectory,
      pluginLine,
      agentSkillsLine,
      taughtSkillsLine,
      replyGuidance: runReplyGuidance(run.trigger, replyMode),
      // These runs get a narrow tool set, so guidance names only the tools they have.
      disabledBuiltinTools:
        isStrategicInitiativeRun(run) || run.trigger === BACKGROUND_HELPER_TRIGGER
          ? new Set(
              builtinAgentTools
                .map((tool) => tool.name)
                .filter((name) => !strategicBuiltins.some((tool) => tool.name === name)),
            )
          : disabledBuiltinTools,
      offeredFleetTools: offeredFleetTools(strategicBuiltins),
      followUpsOffered: followUpsOffered(strategicBuiltins, ownerStartedRun, run.trigger),
      backgroundHelpersAllowed: backgroundHelpersAllowed({
        trigger: run.trigger,
      }),
      userComputer,
    }),
    history: runtimeHistory,
    currentTurnImages,
    currentRunRequiresImageInput,
    currentTurnImageFileFallback: Boolean(
      currentTurnImages?.length &&
        currentTurnFiles.length &&
        !turnBlocks?.some((block) => block.kind === "image" && block.imageHandling === "confirm"),
    ),
    tools: rosterStorage
      ? tools.map((tool) =>
          tool.name === "remember" ? { ...tool, description: rosterMemoryGuidance } : tool,
        )
      : tools,
    unavailableToolReasons,
    // The live array: secrets learned later in the run redact too.
    secrets: runSecrets,
    model: mainRunModel,
    computerModel,
    fallbackModels: fallbackModels.map((choice) => ({
      provider: choice.provider,
      id: choice.modelId,
      connectionId: modelRoleConnectionId(choice),
    })),
    resolveFallbackModel:
      checkpointModelResolver || fallbackModelKeys.size
        ? async (provider, modelId, connectionId) => {
            if (checkpointModelResolver?.has(provider, modelId, connectionId))
              return checkpointModelResolver(provider, modelId, connectionId);
            const key = fallbackKey(provider, modelId, connectionId);
            if (!fallbackModelKeys.has(key)) throw new Error("Backup model is not selected");
            return resolveConnectedModel(
              { userId: run.userId, spaceId: run.spaceId },
              provider,
              modelId,
              (values) => runSecrets.push(...values),
              true,
              fallbackModels.find(
                (candidate) =>
                  fallbackKey(
                    candidate.provider,
                    candidate.modelId,
                    modelRoleConnectionId(candidate),
                  ) === key,
              )?.thinkingLevel ?? null,
              connectionId,
            );
          }
        : undefined,
    onModelChange: async (provider, modelId, computerMode) => {
      const roleModel =
        [mainRunModel, computerModel].some(
          (model) => model?.provider === provider && model.id === modelId,
        ) || checkpointModelResolver?.hasModel(provider, modelId);
      if (!roleModel && !fallbackModelIds.has(fallbackKey(provider, modelId))) {
        throw new Error("Model is not selected");
      }
      // The run's model is what retries and pins rerun; computer mode is a detour from it.
      if (!computerMode) {
        const updated = await deps.prisma.run.updateMany({
          where: {
            id: runId,
            status: "running",
            leaseOwner: workerId,
            leaseFence: fence,
          },
          data: { modelProvider: provider, modelId },
        });
        if (updated.count !== 1) {
          throw new Error("Run lease was lost before the backup model could be used");
        }
      }
      activeModel["model.provider"] = provider;
      activeModel["model.id"] = modelId;
    },
    resumeFromCheckpoint: takeoverResume?.checkpoint,
    turnCheckpoint,
    yieldSignal: deps.stoppingSignal,
    onCheckpoint: async (capture, executionId) => {
      effects.pendingTurnCheckpoints.set(executionId, capture);
    },
    resumeToolResult: {
      historyMessageIds: resumeHistoryMessageIds,
      content: [{ type: "text", text: takeoverResume?.promptNote ?? taskPrompt }],
    },
    script,
    allowSilentEmpty: allowSilentEmptyRun,
    emptyResponseText,
    executeTool: scripted
      ? undefined
      : async (name, args, executionId, route, observer) => {
          if (typeof run.checkpointGeneration === "number")
            await assertCheckpointGeneration(deps.prisma, thread.id, run.checkpointGeneration);
          const edit = state.ruleTurn;
          const result = await applyTool(ctx, name, args, executionId, route, observer);
          return trackRuleResult(ctx, edit, name, args, result);
        },
    searchTools: scripted ? undefined : (request) => searchRunTools(ctx, request),
    resolveModel: scripted
      ? undefined
      : (provider, modelId) =>
          resolveConnectedModel(run, provider, modelId, (values) => runSecrets.push(...values)),
    onTranscript: (transcript) => {
      state.reply.transcript = transcript;
    },
    onToolCompleted: (completion) => {
      if (effects.restoredPending?.executionId === completion.executionId)
        effects.restoredPending = undefined;
      if (!completion.paused) effects.pendingTurnCheckpoints.delete(completion.executionId);
      const outcome = toolCompletionOutcome(completion);
      if (outcome) state.reply.toolOutcomes.set(completion.executionId, outcome);
      keepToolStepResult(state.reply, completion, runSecrets);
      const audited = appendToolCompletionAudit(
        deps,
        {
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          runId,
        },
        completion,
        runSecrets,
      );
      state.toolResults.set(
        completion.executionId,
        toolResultFingerprint(completion.result, completion.error),
      );
      return audited;
    },
    claimSteering: async (seenIds) => {
      const messages = await claimRunSteering(
        deps,
        {
          threadId: thread.id,
          botId: bot.id,
          runId,
          leaseOwner: workerId,
          leaseFence: fence,
        },
        seenIds,
        context,
        pendingTurnFiles,
        {
          messageId: currentTurnMessage?.id,
          hasImages: Boolean(currentTurnImages?.length),
          managedCodex: managed,
          computerMode: ctx.computer.mode,
          resumeAnswerReplyContexts,
        },
      );
      for (const message of messages) {
        if (message.origin === "user" && message.historyText && !scripted)
          await beginRuleTurn(ctx, message.messageId, message.historyText);
      }
      return messages;
    },
  };
}

export function runtimeInstructions(
  managed: boolean,
  parts: Parameters<typeof userTurnInstructions>[0],
) {
  const join = (values: ReturnType<typeof userTurnInstructions>) =>
    values.filter(Boolean).join("\n\n");
  return {
    instructions: join(userTurnInstructions(parts)),
    ...(managed
      ? {
          sessionInstructions: join(
            userTurnInstructions({
              ...parts,
              redactedMemoryContext: undefined,
              redactedScratchpadContext: undefined,
              redactedTicketContext: undefined,
              botDirectory: undefined,
              hasHistoricalContext: false,
            }),
          ),
        }
      : {}),
  };
}
