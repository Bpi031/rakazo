import type { AdapterContext, AgentRunRequest, SandboxProvider } from "@rakazo/adapter-kit";
import { nativeReadTools } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { AgentWorkbench } from "./agent-workbench.js";
import { CodexProtocolRuntime, runtimeConfig } from "./codex-protocol.mjs";
import { validateCodexQuestion } from "./codex-question-validation.js";
import { managedWorkspace } from "./managed-workspace.js";
import { type NativeAttempt, NativeControl } from "./native-control.js";
import { teamDigest } from "./teams/team-policy.js";
import type { WorkflowTextResult } from "./teams/workflow-text.js";

export async function nativeHelper(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  attempt: NativeAttempt,
  executionId: string,
  args: Record<string, unknown>,
  open: NonNullable<AgentRunRequest["openRuntimeSession"]>,
  context: AdapterContext,
) {
  const { runId } = attempt;
  const control = new NativeControl(deps.prisma, deps.sandbox);
  const { actor, run, bot } = await control.actor(attempt);
  const workspace = managedWorkspace(bot?.computer?.scope ?? "dedicated", run.botId);
  const key = teamDigest({
    userId: actor.userId,
    spaceId: actor.spaceId,
    botId: run.botId,
    kind: "native_session",
  });
  const helper = new AgentWorkbench({
    prisma: deps.prisma,
    helperAuthority: "native_read_only_worker",
    generate: async (input, account) => {
      const runtime = new CodexProtocolRuntime({
        ...runtimeConfig(),
        validateQuestion: validateCodexQuestion,
      });
      let text = "";
      let usage: WorkflowTextResult["usage"];
      let completed = false;
      const signal = deadlineSignal(90000, context.signal);
      let calls = 0;
      for await (const event of runtime.run(
        {
          runId,
          botId: run.botId,
          threadId: run.threadId,
          prompt: input.message,
          instructions:
            "You are an isolated read-only native Codex worker. Analyze the explicit task using bounded workspace_read/workspace_list only. No shell, writes, other members, approval, solver work or nested agents. Return concise findings and uncertainty. " +
            input.instruction,
          history: [],
          model: { provider: "codex-foundry", id: input.modelId },
          tools: nativeReadTools,
          openRuntimeSession: open,
          nativeWorker: true,
          onUsage: async (event) => {
            usage = {
              input_tokens:
                typeof event.inputTokens === "number" && typeof event.cacheReadTokens === "number"
                  ? event.inputTokens + event.cacheReadTokens
                  : undefined,
              input_tokens_details: { cached_tokens: event.cacheReadTokens },
              output_tokens: event.outputTokens,
              total_tokens: event.totalTokens,
            };
            await account(usage);
          },
          nativeControl: {
            mode: "plan",
            prepare: async () => {
              await control.actor(attempt);
              return {
                mode: "plan",
                action: "none",
                sessionKey: key,
                persistent: false,
                previous: null,
                workspace,
              };
            },
            observe: async () => {},
            finish: async () => {},
            receipt: async () => {
              throw new Error("Worker cannot certify completion");
            },
            tool: async (name, args) => {
              if (++calls > 8) throw new Error("Worker read allowance exhausted");
              return control.tool(attempt, name, args);
            },
          },
        },
        { ...context, signal },
      )) {
        if (event.type === "text") text += event.text;
        if (event.type === "done") completed = true;
        if (event.type === "ask" || event.type === "takeover")
          throw new Error("Worker cannot acquire extra authority");
        if (text.length > 8000) throw new Error("Worker output cap");
      }
      signal.throwIfAborted();
      if (!completed) throw new Error("Native helper ended without a completed reply");
      return {
        text,
        needsApproval: true,
        usage,
      };
    },
  });
  return helper.helper(attempt, executionId, {
    ...args,
    instructions:
      args.instructions ??
      "Use only the offered scoped read-only tools. Report exactly which files were inspected and the remaining uncertainty. No writes, policy approval or solver work.",
  });
}
