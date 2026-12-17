import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { isOwnedTimedRosterRun, queuedProtectedInputAnswer } from "@rakazo/core";
import type { ThreadEvents } from "@rakazo/db";
import { retryWhileDatabaseUnavailable } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { createBrowserProvider } from "../../browser/browser-provider-factory.js";
import { createMediaGenerationProvider } from "../../media/media-generation-factory.js";
import { createPaidServiceProvider } from "../../payments/paid-services-factory.js";
import { PolicyWorkflow } from "../../policy/policy-workflow.js";
import { needsTimedRunCheck } from "../../policy/solve-memory.js";
import { promptTaskCallback } from "../../tasks/task-callbacks.js";
import { teamMessagingEnabled } from "../../teams/team-policy.js";
import { memberScope, TeamMembershipError } from "../../teams/team-storage.js";
import { TeamWorkflowService } from "../../teams/team-workflows.js";
import { createWebProvider } from "../../web/web-provider-factory.js";
import { assembleRunTurn } from "../assembly/run-assembly.js";
import {
  notifyRoutineRetryAttemptsExhausted,
  retryRoutineRun,
  wakeRoutine,
} from "../assembly/run-routines.js";
import { holdRunForChat } from "../lifecycle/chat-wait.js";
import type { RunExecutorServices } from "../lifecycle/run-attempt.js";
import {
  claimRunAttempt,
  findContinuableRun,
  holdRun,
  releaseRunHold,
} from "../lifecycle/run-attempt.js";
import {
  failRunBeforeTurn,
  retryRunSetup,
  runEndedForThisWorker,
} from "../lifecycle/run-lifecycle.js";
import { resolveConnectedRunModel, resolveRunModel } from "../turn/run-model.js";
import { runModelTurn } from "../turn/run-model-turn.js";
import { wakeRun } from "../wakeups/wake-run.js";
import type { ExecutorDeps } from "./executor-deps.js";
import { continueOwnedRosterCard } from "./owned-roster-card-worker.js";
import { continueRosterDelivery, ownedDraftDeliveryRoute } from "./roster-delivery-worker.js";

export function createRunExecutor(executorDeps: ExecutorDeps) {
  const contextStrategy = executorDeps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
  const web = executorDeps.web ?? createWebProvider();
  const mediaGeneration = executorDeps.mediaGeneration ?? createMediaGenerationProvider();
  const paidServices = executorDeps.paidServices ?? createPaidServiceProvider();
  const browser =
    executorDeps.browser ?? createBrowserProvider(undefined, { sandbox: executorDeps.sandbox });
  const resolveConnectedModel = resolveConnectedRunModel.bind(undefined, executorDeps);

  // Run-scoped connector state (installed MCP sessions) outlives one attempt
  // but not its run, so the session side owns the lifetime: the connector ends
  // it when this worker observes the run's end, and bounds the rest itself.
  const endRunConnectorState = (runId: string) => executorDeps.connector?.endRun?.(runId);
  // Every terminal outcome funnels through finalizeRun — completion, failure,
  // the tool-loop stop and pre-turn failures — but only the attempt that still
  // owns the run finalizes it. A fenced-out attempt must not end the run's
  // state while a newer attempt of this run still needs it; whether it may end
  // it depends on the run row, not on this attempt. A rejected finalizeRun left
  // the run unfinished, so its state survives the retry. The write is fenced by the
  // lease, so it waits out a database failover instead of losing the run's outcome.
  const events: ThreadEvents = {
    ...executorDeps.events,
    finalizeRun: async (input) => {
      const result = await retryWhileDatabaseUnavailable(
        () => executorDeps.events.finalizeRun(input),
        { source: "run finalize", signal: executorDeps.shutdownSignal },
      );
      if (result || (await runEndedForThisWorker(executorDeps.prisma, input))) {
        endRunConnectorState(input.runId);
      }
      // A caller waiting on this task hears now rather than at its callback's next check.
      if (result)
        await bestEffort("prompt task callback", promptTaskCallback(executorDeps, input.taskId));
      return result;
    },
  };
  const baseDeps: ExecutorDeps = { ...executorDeps, events };
  const services: RunExecutorServices = {
    executorDeps,
    contextStrategy,
    web,
    mediaGeneration,
    paidServices,
    browser,
    resolveConnectedModel,
  };
  return {
    resolveConnectedModel,
    contextStrategy,
    resolveModel: resolveRunModel.bind(undefined, baseDeps),
    wakeRoutine: wakeRoutine.bind(undefined, baseDeps),
    notifyRoutineRetryAttemptsExhausted: notifyRoutineRetryAttemptsExhausted.bind(
      undefined,
      baseDeps,
    ),
    retryRoutineRun: retryRoutineRun.bind(undefined, baseDeps),

    async continueRun(runId: string, workerId: string, onRunStarted?: () => void) {
      const run = await findContinuableRun(baseDeps, endRunConnectorState, runId);
      if (!run) return;
      if (run.trigger === "team_workflow") {
        await new TeamWorkflowService(baseDeps.prisma, baseDeps.jobs).continueRun(runId);
        return;
      }
      if (teamMessagingEnabled() || baseDeps.runtime?.describe().id === "codex") {
        try {
          const scope = await memberScope(baseDeps.prisma, run.userId, run.spaceId);
          if (
            await baseDeps.prisma.teamAction.count({
              where: { organizationId: scope.organizationId, status: "executing" },
            })
          ) {
            await wakeRun(baseDeps.jobs, runId, { at: new Date(Date.now() + 3000) });
            return;
          }
        } catch (error) {
          if (!(error instanceof TeamMembershipError)) throw error;
          await baseDeps.prisma.run.updateMany({
            where: { id: runId, status: { in: ["queued", "waiting_input", "waiting_takeover"] } },
            data: {
              status: "cancelled",
              completedAt: new Date(),
              error: "Team account is unavailable",
            },
          });
          return;
        }
      }
      const claim = await claimRunAttempt(baseDeps, run, workerId);
      if (!claim) {
        await holdRunForChat(baseDeps, run);
        return;
      }
      const hold = holdRun(baseDeps, claim);
      let enteredModelTurn = false;
      try {
        // Durable run ownership and its heartbeat now carry recovery. Model,
        // integration and computer setup must not occupy a queue dispatch slot.
        onRunStarted?.();
        hold.dispatchHandedOff = Boolean(onRunStarted);
        if (hold.setupFailure) throw hold.setupFailure.error;
        // Never send delivery-only recovery through an ordinary agent turn.
        if (await ownedDraftDeliveryRoute(hold.deps, run)) {
          await continueRosterDelivery(hold);
          return;
        }
        if (isOwnedTimedRosterRun(run)) {
          await continueOwnedRosterCard(hold);
          return;
        }
        if (needsTimedRunCheck(run)) {
          const computer =
            hold.deps.hasOwnedRosterBoundary &&
            (await hold.deps.prisma.bot.findFirst({
              where: { id: run.botId, spaceId: run.spaceId, userId: run.userId },
              select: { computerId: true },
            }));
          const fenced =
            computer?.computerId &&
            hold.deps.hasOwnedRosterBoundary?.({
              spaceId: run.spaceId,
              userId: run.userId,
              botId: run.botId,
              computerId: computer.computerId,
            });
          const ok = !fenced && (await new PolicyWorkflow(hold.deps).verifyQueuedRun(run));
          if (!ok) {
            await failRunBeforeTurn(
              hold.deps,
              run,
              "",
              { attemptId: hold.attempt.id, workerId, fence: hold.fence },
              "Roster request stopped. Check newer messages, the current policy and any existing job before retrying.",
            );
            return;
          }
        }
        const turn = await assembleRunTurn(services, hold);
        if (!turn) return;
        enteredModelTurn = true;
        await runModelTurn(services, hold, turn);
      } catch (setupError) {
        await retryRunSetup(
          hold.deps,
          run,
          { id: hold.attempt.id, workerId, fence: hold.fence },
          {
            resumeCheckpoint:
              hold.takeover.resumeCheckpoint ??
              (!enteredModelTurn ? queuedProtectedInputAnswer(run) : null),
            heldForTakeover: hold.takeover.heldForTakeover,
            dispatchHandedOff: hold.dispatchHandedOff,
            leaseValid: hold.lease.valid,
            secrets: hold.secrets,
          },
          setupError,
        );
      } finally {
        await releaseRunHold(hold, endRunConnectorState);
      }
    },
  };
}
