import { rosterDraftKind } from "@rakazo/contracts";
import type { Run } from "@rakazo/db";
import { PolicyWorkflow } from "../../policy/policy-workflow.js";
import { launchReviewedRerun } from "../../policy/roster-launch.js";
import { scheduleOwnedRosterWatch } from "../../schedule-tools.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { enqueueSteeringContinuation, failRunBeforeTurn } from "../lifecycle/run-lifecycle.js";
import type { ExecutorDeps } from "./executor-deps.js";

export async function launchOwnedCardRerun(
  deps: ExecutorDeps,
  run: Run,
  workerId: string,
  fence: number,
) {
  if (!run.sourceMessageId || !deps.rosterReruns || !deps.verifyRosterDraft)
    return { status: "runtime_unavailable" } as const;
  const prepared = await new PolicyWorkflow(deps).prepareOwnedTimedRerun(run);
  if (!prepared) return { status: "not_current" } as const;
  const { spaceId, userId, botId, computerId } = prepared.scope;
  const owner = { spaceId, userId, botId, computerId };
  const launch = deps.rosterReruns(owner);
  if (
    !launch ||
    (prepared.cardAnchorDigest &&
      !deps.prepareRosterDraft?.supportsReview({
        ...owner,
        reviewDigest: prepared.reviewDigest,
      })) ||
    !deps.verifyRosterDraft.supportsReview({ ...owner, reviewDigest: prepared.reviewDigest })
  )
    return { status: "runtime_unavailable" } as const;
  return launchReviewedRerun(
    deps.prisma,
    {
      ...prepared,
      runId: run.id,
      sourceMessageId: run.sourceMessageId,
      workerId,
      leaseFence: fence,
      outputs: [...rosterDraftKind.options],
    },
    {
      attest: (request) => launch.attest(request),
      start: (request) => launch.start(request),
      registerWatch: (request, receipt) => scheduleOwnedRosterWatch(deps, request, receipt),
    },
  );
}

/** A browser-authorized run never asks the model to launch or select a backend. */
export async function continueOwnedRosterCard(hold: RunHold) {
  const { run, deps } = hold;
  const state = await launchOwnedCardRerun(deps, run, hold.workerId, hold.fence).then(
    (result) => result.status,
    () => "outcome_unknown",
  );
  if (!hold.lease.valid || deps.shutdownSignal?.aborted) return;
  const lease = { attemptId: hold.attempt.id, workerId: hold.workerId, fence: hold.fence };
  if (
    [
      "not_current",
      "runtime_unavailable",
      "superseded",
      "occupied",
      "request_already_used",
      "needs_decision",
      "below_minimum",
    ].includes(state)
  ) {
    await failRunBeforeTurn(
      deps,
      run,
      "",
      lease,
      state === "runtime_unavailable"
        ? "This computer can no longer start the approved roster through the managed launcher."
        : "No new solve started. Check the current request, policy, and any existing roster job.",
    );
    return;
  }
  const messages: Partial<Record<typeof state, string>> = {
    watching: "The roster started in the background. Rakazo is monitoring it for completion.",
    running: "The roster started. Completion monitoring has not been confirmed yet.",
    watch_unconfirmed: "The roster started. Completion monitoring has not been confirmed yet.",
    terminal: "The solve ended. Rakazo will check the saved result before delivering any drafts.",
    validating: "The solve ended. Draft delivery is still pending.",
    delivered: "The verified roster drafts were delivered.",
    no_candidate: "The solve ended without a verified candidate. No draft was published.",
    failed: "The roster job failed. No automatic retry was made.",
  };
  const message = messages[state] ?? "Check the existing roster job. No automatic retry was made.";
  const completed = await deps.events.finalizeRun({
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    taskId: run.taskId,
    attemptId: lease.attemptId,
    leaseOwner: lease.workerId,
    leaseFence: lease.fence,
    outcome: "completed",
    // Successful starts are reflected on the review, not in the model's chat history.
    blocks: state === "watching" ? [] : [{ kind: "text", text: message }],
  });
  if (!completed) return;
  hold.stopHeartbeatAfterCompletion();
  await enqueueSteeringContinuation(deps, completed.continuationRunId);
}
