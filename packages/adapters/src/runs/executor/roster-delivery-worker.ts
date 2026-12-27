import type { AdapterContext } from "@rakazo/adapter-kit";
import { toComputerRef } from "../../computers/screens/computer-support.js";
import {
  existingRosterDraft,
  isOwnedDraftPath,
  isRosterDeliveryResume,
  ownedRosterDeliveryId,
  readRosterDelivery,
} from "../../policy/roster-delivery.js";
import { ownedRosterCandidateWake } from "../../policy/roster-launch.js";
import { checkedJobEvidence } from "../../policy/verified-job.js";
import { runLeaseFor } from "../assembly/run-messages.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { enqueueSteeringContinuation, failRunBeforeTurn } from "../lifecycle/run-lifecycle.js";
import { attachOwnedRosterDraft } from "../tools/run-tools-files.js";

export async function ownedDraftDeliveryRoute(deps: RunHold["deps"], run: RunHold["run"]) {
  if (isRosterDeliveryResume(run)) return true;
  const wake = await ownedRosterCandidateWake(deps.prisma, run);
  // This is a durable owned job, even if its host profile disappeared. In that case the worker
  // fails delivery without invoking a model. Legacy watches have no owned candidate wake.
  if (!wake) return false;
  if (
    wake.completion.wakeReason === "completion" &&
    wake.completion.outcome === "candidate_needs_validation"
  )
    return true;
  if (wake.completion.outcome === "proven_infeasible") return "infeasible";
  if (wake.completion.outcome === "no_candidate_unknown") return "stopped";
  return "attention";
}

export async function deliverOwnedRoster(
  deps: RunHold["deps"],
  run: RunHold["run"],
  context: AdapterContext,
) {
  const { prepareRosterDraft, verifyRosterDraft, prisma } = deps;
  const lease = runLeaseFor(deps, run.id);
  if (!lease || !prepareRosterDraft || !verifyRosterDraft || !deps.artifacts) return false;
  const id = await ownedRosterDeliveryId(prisma, run);
  if (!id) return false;
  const delivery = () => readRosterDelivery(prisma, run, lease, id);
  const current = await delivery();
  if (!current || current.claim.saved.completion?.outcome !== "candidate_needs_validation")
    return false;
  const { scope, caseMonth, reviewDigest, outputs } = current.claim.saved.intent;
  const { binding, out, computerId } = current.watch;
  const review = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    computerId,
    reviewDigest,
  };
  if (!prepareRosterDraft.supportsReview(review) || !verifyRosterDraft.supportsReview(review))
    return false;
  // This is a read-only check. In particular, no renderer runs on an unverified replacement.
  const proof = await checkedJobEvidence(deps, run, out, computerId, current.candidate);
  const solutionSha256 = proof?.solutionSha256;
  const saved = current.claim.saved;
  if (
    proof?.revisionEvidence !== "validated" ||
    !solutionSha256 ||
    (saved.deliveryResume && saved.deliveryResume.solutionSha256 !== solutionSha256) ||
    saved.drafts?.some((draft) => draft.solutionSha256 !== solutionSha256)
  )
    return false;

  const get = async () => {
    context.signal.throwIfAborted();
    const machine = await prisma.computer.findFirst({
      where: {
        id: computerId,
        state: "running",
        scope: "dedicated",
        maintenanceId: null,
        providerRef: { not: null },
        spaceId: scope.spaceId,
        userId: scope.userId,
      },
    });
    if (!machine) throw new Error("The roster computer is unavailable.");
    return toComputerRef(machine);
  };

  for (const kind of outputs) {
    context.signal.throwIfAborted();
    const pending = await delivery();
    if (!pending) return false;
    const prior = await existingRosterDraft(prisma, run, pending, kind);
    if (prior) {
      if (prior.solutionSha256 !== solutionSha256) return false;
      continue;
    }
    await get();
    const operationId = `roster-delivery:${id}:${kind}`;
    const filePath = await prepareRosterDraft(
      { ...review, caseMonth, out, binding, solutionSha256, kind },
      { ...context, operationId },
    );
    if (!filePath || !isOwnedDraftPath(out, filePath, kind)) return false;
    const attached = await attachOwnedRosterDraft(
      {
        deps,
        run,
        bot: { id: run.botId },
        context,
        computer: { mode: "dedicated", get },
        thread: { id: run.threadId },
        source: {},
      },
      {
        name: "attach_file",
        args: { path: filePath, rosterOutput: kind },
        executionId: operationId,
      },
      id,
      solutionSha256,
    );
    if ("error" in attached) return false;
  }
  return (await delivery())?.claim.compare.status === "delivered";
}

/** Keep this out of model assembly, including when the installed renderer is unavailable. */
export async function continueRosterDelivery(
  hold: RunHold,
  route: Exclude<Awaited<ReturnType<typeof ownedDraftDeliveryRoute>>, false> = true,
) {
  const { deps, run } = hold;
  const controller = new AbortController();
  hold.abort.controller = controller;
  const context = {
    operationId: run.id,
    traceId: run.id,
    runId: run.id,
    botId: run.botId,
    spaceId: run.spaceId,
    userId: run.userId,
    signal: AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(240_000),
      ...(deps.shutdownSignal ? [deps.shutdownSignal] : []),
    ]),
  } satisfies AdapterContext;
  const lease = { attemptId: hold.attempt.id, workerId: hold.workerId, fence: hold.fence };
  // Reconcile through the same fenced run if the worker loses its lease. File receipts, not
  // the state of this process, decide what remains to be delivered.
  const done = route !== true || (await deliverOwnedRoster(deps, run, context).catch(() => false));
  if (!hold.lease.valid || deps.shutdownSignal?.aborted) return;
  if (!done) {
    await failRunBeforeTurn(
      deps,
      run,
      "",
      lease,
      "Draft delivery could not be completed. No new solve was started.",
    );
    return;
  }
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
    blocks:
      route === true
        ? []
        : [
            {
              kind: "text",
              text:
                route === "infeasible"
                  ? "No roster meets all approved rules. Review the conflicts before another run."
                  : route === "stopped"
                    ? "The run stopped without a roster. This does not prove the rules conflict."
                    : "The roster job needs attention. No automatic retry was made.",
            },
          ],
  });
  if (!completed) return;
  hold.stopHeartbeatAfterCompletion();
  await enqueueSteeringContinuation(deps, completed.continuationRunId);
}
