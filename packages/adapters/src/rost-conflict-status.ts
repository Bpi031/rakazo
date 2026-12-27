import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, readJsonColumn } from "@rakazo/db";
import { z } from "zod";
import { latestReview } from "./policy/policy-workflow-helpers.js";
import {
  observeRostJob,
  RostJobObservationError,
  RostWatchIdentity,
  StaleRostWatchError,
} from "./rost-job-watch.js";
import { managerRole, teamDigest } from "./teams/team-policy.js";
import { memberScope } from "./teams/team-storage.js";

type Deps = { prisma: PrismaClient; sandbox: Pick<SandboxProvider, "execute"> };
type Run = {
  botId: string;
  userId: string;
  spaceId: string;
  threadId: string;
  trigger: string;
  routineId: string | null;
  branchId?: string | null;
  checkpointGeneration?: number | null;
};
const ConflictIdentity = z.looseObject(
  RostWatchIdentity.pick({ binding: true, out: true, deadlineUtc: true }).shape,
);

/** Read an owned result or legacy checkpoint; never reserve or start diagnosis. */
export async function readRostConflictStatus(deps: Deps, run: Run) {
  const inactive = {
    status: "no_current_conflict",
    solveStarted: false,
    computeAllowanceGranted: false,
    action:
      "No current owned proved-infeasible watch. Inspect the owned job and any saved diagnosis.",
  };
  if (!["user", "follow_up", "routine"].includes(run.trigger)) return inactive;
  const scope = { userId: run.userId, spaceId: run.spaceId, botId: run.botId };
  if (!managerRole((await memberScope(deps.prisma, scope.userId, scope.spaceId)).role))
    return inactive;
  const thread = {
    ...scope,
    threadId: run.threadId,
    checkpointGeneration: run.checkpointGeneration ?? 0,
  };
  const routine = run.routineId
    ? await deps.prisma.routine.findFirst({ where: { ...thread, id: run.routineId } })
    : await deps.prisma.routine.findFirst({
        where: { ...thread, jobWatch: { not: Prisma.DbNull } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
  if (!routine?.jobWatch) return inactive;
  const watch = readJsonColumn(
    RostWatchIdentity.nullable(),
    routine.jobWatch,
    { table: "routines", column: "jobWatch", id: routine.id },
    { fallback: null },
  );
  if (!watch) return inactive;
  const generation = watch.checkpointGeneration;
  if (run.checkpointGeneration != null && generation !== run.checkpointGeneration) return inactive;
  const out = watch.out;
  let observation: Awaited<ReturnType<typeof observeRostJob>>;
  try {
    observation = await observeRostJob(deps, scope, out);
  } catch (error) {
    if (error instanceof StaleRostWatchError) return inactive;
    if (!(error instanceof RostJobObservationError)) throw error;
    return {
      status: "observation_unavailable",
      solveStarted: false,
      computeAllowanceGranted: false,
      action:
        "Could not read the exact owned result. This status check starts no new numerical work.",
    };
  }
  if (observation.checkpointGeneration !== generation) return inactive;
  if (
    observation.binding !== watch.binding ||
    observation.computerId !== watch.computerId ||
    observation.deadlineUtc !== watch.deadlineUtc ||
    observation.threadId !== run.threadId
  )
    throw new Error("Conflict job identity changed");
  if (observation.outcome !== "proven_infeasible") return inactive;
  const id = teamDigest({ ...scope, binding: watch.binding, kind: "rost_conflict_loop" });
  const existing = await deps.prisma.agentWorkbenchRecord.findUnique({ where: { id } });
  if (!existing)
    return {
      status: "not_diagnosed",
      outcome: observation.outcome,
      out,
      binding: watch.binding,
      deadlineUtc: watch.deadlineUtc,
      solveStarted: false,
      computeAllowanceGranted: false,
    };
  if (
    existing.kind !== "rost_conflict_loop" ||
    existing.userId !== run.userId ||
    existing.botId !== run.botId ||
    existing.spaceId !== run.spaceId ||
    existing.digest !== teamDigest(existing.payload)
  )
    throw new Error("Conflict checkpoint changed");
  // Job bindings can survive a restore. The source of a diagnosis must still
  // belong to this branch. Unlinked pre-checkpoint history is read-only.
  if (existing.runId) {
    const source = await deps.prisma.run.findFirst({
      where: {
        ...thread,
        id: existing.runId,
        checkpointGeneration: generation,
        branchId: run.branchId,
        thread: {
          activeBranchId: run.branchId,
          checkpointGeneration: generation,
          checkpointBlocked: false,
        },
      },
      select: { id: true },
    });
    if (!source) return inactive;
  } else if (generation !== 0) return inactive;
  const payload = readJsonColumn(
    ConflictIdentity,
    existing.payload,
    { table: "agent_workbench_records", column: "payload", id },
    "reject",
  );
  if (
    payload.binding !== watch.binding ||
    payload.out !== out ||
    payload.deadlineUtc !== watch.deadlineUtc
  )
    throw new Error("Conflict checkpoint job changed");
  // Read the decision rather than copying it into the diagnostic evidence.
  const linked =
    existing.status === "reviewed"
      ? await deps.prisma.agentWorkbenchRecord.findFirst({
          where: {
            ...scope,
            kind: "policy_owner_review",
            payload: { path: ["review", "flowId"], equals: id },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, status: true, expiresAt: true },
        })
      : null;
  // Older flows lack a policy location. For linked exceptions, distinguish
  // the recorded outcome from a decision that still applies to this file.
  const target = z
    .object({ policy: z.string(), workingDirectory: z.string() })
    .safeParse(payload.diagnosis);
  const review =
    linked && target.success
      ? await latestReview(deps.prisma, scope, run.botId, target.data, true)
      : linked;
  const superseded = linked && review?.id !== linked.id;
  const expired =
    review &&
    ["pending", "approved"].includes(review.status) &&
    review.expiresAt &&
    review.expiresAt.getTime() <= Date.now();
  return {
    ...payload,
    id,
    status:
      existing.status === "reviewed" && (!review || superseded)
        ? "needs_attention"
        : existing.status,
    ...(superseded
      ? { reviewStatus: "superseded" }
      : review
        ? { reviewId: review.id, reviewStatus: expired ? "expired" : review.status }
        : {}),
    policyApprovalGranted: false,
    relaxationAuthorityGranted: false,
    solveStarted: false,
    computeAllowanceGranted: false,
  };
}
