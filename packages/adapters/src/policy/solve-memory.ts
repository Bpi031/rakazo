import { randomUUID } from "node:crypto";
import type { RosterRequestedDuration, RosterRerunSettings } from "@rakazo/contracts";
import { MIN_OWNED_ROSTER_SECONDS, rosterCaseMonth, rosterRerunSettings } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, isTimedRosterRun, ROSTER_RUN_NONCE_PREFIX } from "@rakazo/core";
import type { Prisma, PrismaClient, Run } from "@rakazo/db";
import { checkpointThreadLock } from "@rakazo/db";
import { z } from "zod";
import { solveTiming } from "../rost-job-watch.js";
import { managerRole, teamDigest } from "../teams/team-policy.js";
import { memberScope, TeamMembershipError } from "../teams/team-storage.js";
import { hex, rosterMinutes } from "./policy-workflow-input.js";
import { rosterLaunchSlotOccupied } from "./roster-launch-slot.js";

type Owner = Pick<Run, "spaceId" | "userId" | "botId">;
type Identity = Owner & { id: string; digest: string; runId: string | null; status: string };
type Branch = Owner & Pick<Run, "threadId" | "branchId" | "checkpointGeneration">;
type Scope = Branch & { computerId: string };
type Rerun = Branch &
  Pick<Run, "id" | "sourceMessageId" | "trigger" | "routineId" | "retryOfRunId" | "createdAt">;
const preference = z.strictObject({ reviewId: hex, digest: hex, minutes: rosterMinutes });
const reservation = preference.extend({ scopeKey: hex });
const kind = "roster_run_preference";
const delegationKind = "roster_rerun_delegation";
const delegationLifetimeMs = 30 * 86400_000;
const delegationPayload = z.strictObject({
  schema: z.literal("roster-rerun-delegation/v1"),
  version: z.uuid(),
  reviewId: hex,
  reviewDigest: hex,
  caseMonth: rosterCaseMonth,
  settings: rosterRerunSettings,
  expiresAt: z.iso.datetime(),
});

export function maximumMinutes() {
  const configured = process.env.ROST_MAX_RUN_MINUTES;
  return configured === undefined ? 1440 : (rosterMinutes.safeParse(Number(configured)).data ?? 0);
}

// Only a model proposal can be shortened. Never silently change a manager's
// explicit time or treat an estimate as authority to run.
export function delegatedDuration(duration: RosterRequestedDuration, grant: RosterRerunSettings) {
  const ceiling = Math.min(maximumMinutes() * 60, grant.maximumSeconds);
  if (ceiling < MIN_OWNED_ROSTER_SECONDS) return { status: "outside_limit" } as const;
  const seconds =
    duration.mode === "adaptive"
      ? Math.min(duration.seconds, grant.preferredSeconds, ceiling)
      : duration.mode === "usual"
        ? grant.preferredSeconds
        : duration.seconds;
  if (seconds < MIN_OWNED_ROSTER_SECONDS)
    return { status: "below_minimum", minimumSeconds: MIN_OWNED_ROSTER_SECONDS } as const;
  if (seconds > ceiling) return { status: "outside_limit" } as const;
  return {
    status: "ready",
    seconds,
    durationSource:
      duration.mode === "adaptive"
        ? "agent_choice"
        : duration.mode === "usual"
          ? "manager_default"
          : "explicit_request",
  } as const;
}

// Claiming an attempt sets startedAt before the model is ready. A setup retry still
// needs the launch checks; an answer or takeover resumes work already in progress.
export function needsTimedRunCheck(
  run: Pick<
    Run,
    "trigger" | "clientNonce" | "startedAt" | "status" | "checkpoint" | "firstResponseAt"
  >,
) {
  return (
    isTimedRosterRun(run) &&
    (!run.startedAt ||
      (!run.firstResponseAt &&
        !run.checkpoint &&
        (run.status === "queued" || run.status === "running")))
  );
}

// A suggestion for this review only. Reject ranges, negations, quotes and multiple requests.
export function requestedMinutes(text: string) {
  const match =
    /^(?:please\s+)?(?:run|rerun|solve)(?:\s+(?:the\s+)?(?:approved\s+)?roster)?\s+(?:for\s+)?(?:up to\s+)?([1-9]\d{0,4})\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s+this time)?[.!]?$/iu.exec(
      text.trim(),
    );
  if (!match) return;
  const amount = Number(match[1]),
    unit = match[2]?.toLowerCase();
  return rosterMinutes.safeParse(
    amount * (unit?.startsWith("h") ? 60 : unit?.startsWith("s") ? 1 / 60 : 1),
  ).data;
}

export function isRerun(text: string) {
  return /^(?:(?:please\s+)?(?:rerun|run again)(?:\s+(?:the\s+)?(?:approved\s+)?roster)?|重跑|再跑一次)[.!。]?$/iu.test(
    text.trim(),
  );
}

function owner(scope: Owner) {
  return { spaceId: scope.spaceId, userId: scope.userId, botId: scope.botId };
}

function key(scope: Scope) {
  return teamDigest({ kind, ...scope });
}

export async function reviewScope(
  db: Pick<PrismaClient, "run">,
  row: Identity,
  computerId: string | null,
) {
  if (!row.runId || !computerId) return;
  const actor = owner(row);
  const run = await db.run.findFirst({
    where: { ...actor, id: row.runId },
    select: {
      threadId: true,
      branchId: true,
      checkpointGeneration: true,
      thread: {
        select: { activeBranchId: true, checkpointGeneration: true, checkpointBlocked: true },
      },
      sourceMessageId: true,
      trigger: true,
    },
  });
  if (
    !run ||
    run.thread.checkpointBlocked ||
    run.thread.activeBranchId !== run.branchId ||
    run.thread.checkpointGeneration !== run.checkpointGeneration
  )
    return;
  const scope: Scope = {
    ...actor,
    computerId,
    threadId: run.threadId,
    branchId: run.branchId,
    checkpointGeneration: run.checkpointGeneration,
  };
  return { scope, run };
}

async function stored(db: Pick<PrismaClient, "agentWorkbenchRecord">, scope: Scope) {
  const row = await db.agentWorkbenchRecord.findFirst({
    where: { ...owner(scope), kind, id: key(scope), status: "enabled" },
    select: { payload: true, digest: true, updatedAt: true },
  });
  const parsed = preference.safeParse(row?.payload);
  if (!row || !parsed.success || teamDigest(parsed.data) !== row.digest) return;
  return { ...parsed.data, updatedAt: row.updatedAt };
}

async function latestRosterReview(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  scope: Owner,
  id: string,
  digest: string,
  status: "approved" | "pending",
) {
  const latest = await db.agentWorkbenchRecord.findFirst({
    where: { ...owner(scope), kind: "policy_owner_review" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, digest: true, status: true, expiresAt: true },
  });
  return (
    latest?.id === id &&
    latest.digest === digest &&
    latest.status === status &&
    (!latest.expiresAt || latest.expiresAt > new Date())
  );
}

export function latestApproval(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  scope: Owner,
  id: string,
  digest: string,
) {
  return latestRosterReview(db, scope, id, digest, "approved");
}

function delegationKey(scope: Scope, reviewId: string) {
  return teamDigest({ kind: delegationKind, scope: key(scope), reviewId });
}

export async function eligibleManager(db: Parameters<typeof memberScope>[0], scope: Owner) {
  try {
    return managerRole((await memberScope(db, scope.userId, scope.spaceId)).role);
  } catch (error) {
    if (error instanceof TeamMembershipError) return false;
    throw error;
  }
}

// This read is a snapshot for review, not a dispatch grant. The caller must
// compare the version under the admission lock and recheck current authority.
export async function readRosterRerunDelegation(
  db: Pick<PrismaClient, "run" | "agentWorkbenchRecord" | "spaceMember" | "teamMemberControl">,
  scope: Scope,
  row: Identity,
  now = new Date(),
) {
  const active = await reviewScope(db, row, scope.computerId);
  if (!active || key(active.scope) !== key(scope) || row.status !== "approved") return;
  const saved = await db.agentWorkbenchRecord.findFirst({
    where: {
      ...owner(scope),
      id: delegationKey(scope, row.id),
      kind: delegationKind,
      status: "enabled",
      expiresAt: { gt: now },
    },
    select: { payload: true, digest: true, expiresAt: true, updatedAt: true },
  });
  const value = delegationPayload.safeParse(saved?.payload).data;
  if (
    !saved ||
    !value ||
    teamDigest(value) !== saved.digest ||
    value.reviewId !== row.id ||
    value.reviewDigest !== row.digest ||
    value.expiresAt !== saved.expiresAt?.toISOString()
  )
    return;
  if (!(await eligibleManager(db, scope)) || !(await latestApproval(db, scope, row.id, row.digest)))
    return;
  return {
    ...value.settings,
    caseMonth: value.caseMonth,
    version: value.version,
    expiresAt: saved.expiresAt,
    consentAt: saved.updatedAt,
  };
}

// Only the authenticated owner-decision service may call this, after live
// review, input and role checks. No model-facing tool writes a delegation.
export async function writeRosterRerunDelegation(
  tx: Prisma.TransactionClient,
  scope: Scope,
  row: Identity,
  grant: { settings: RosterRerunSettings; caseMonth: string; expiresAt: Date } | null,
) {
  // The combined card already owns this row through sendUserMessage. Never
  // acquire the checkpoint advisory lock after taking the thread row lock.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${scope.threadId} FOR UPDATE`;
  const id = delegationKey(scope, row.id);
  if (grant === null) {
    await tx.agentWorkbenchRecord.updateMany({
      where: { ...owner(scope), id, kind: delegationKind, status: "enabled" },
      data: { status: "revoked" },
    });
    return;
  }
  const now = Date.now();
  const expires = grant.expiresAt.getTime();
  if (!Number.isFinite(expires) || expires <= now || expires > now + delegationLifetimeMs)
    throw new Error("Invalid rerun delegation expiry");
  const payload = delegationPayload.parse({
    schema: "roster-rerun-delegation/v1",
    version: randomUUID(),
    reviewId: row.id,
    reviewDigest: row.digest,
    caseMonth: grant.caseMonth,
    settings: grant.settings,
    expiresAt: grant.expiresAt.toISOString(),
  });
  if (payload.settings.maximumSeconds > maximumMinutes() * 60)
    throw new Error("Duration exceeds deployment limit");
  const active = await reviewScope(tx, row, scope.computerId);
  if (!active || key(active.scope) !== key(scope)) throw new Error("Review branch changed");
  if (!(await eligibleManager(tx, scope))) throw new Error("Policy-owner manager role required");
  if (!(await latestApproval(tx, scope, row.id, row.digest)))
    throw new Error("Review is no longer current");
  const existing = await readRosterRerunDelegation(tx, scope, { ...row, status: "approved" });
  if (
    existing?.expiresAt &&
    existing.caseMonth === payload.caseMonth &&
    existing.preferredSeconds === payload.settings.preferredSeconds &&
    existing.maximumSeconds === payload.settings.maximumSeconds
  )
    return {
      ...payload.settings,
      caseMonth: payload.caseMonth,
      version: existing.version,
      expiresAt: existing.expiresAt.toISOString(),
    };
  const data = {
    payload,
    digest: teamDigest(payload),
    expiresAt: grant.expiresAt,
    status: "enabled",
    runId: row.runId,
  };
  await tx.agentWorkbenchRecord.upsert({
    where: { id },
    create: { id, ...owner(scope), kind: delegationKind, ...data },
    update: data,
  });
  return {
    ...payload.settings,
    caseMonth: payload.caseMonth,
    version: payload.version,
    expiresAt: payload.expiresAt,
  };
}

export async function setRerunDefault(
  db: PrismaClient,
  scope: Scope,
  row: Identity,
  minutes: number | null,
) {
  const id = key(scope);
  await db.$transaction(async (tx) => {
    // Serialize revocation and consumption of the same preference, including checkpoint changes.
    await checkpointThreadLock(tx, scope.threadId);
    if (minutes === null) {
      await tx.agentWorkbenchRecord.deleteMany({
        where: { ...owner(scope), id, kind, payload: { path: ["reviewId"], equals: row.id } },
      });
      return;
    }
    const payload = preference.parse({ reviewId: row.id, digest: row.digest, minutes });
    if (minutes > maximumMinutes()) throw new Error("Duration exceeds deployment limit");
    const active = await reviewScope(tx, row, scope.computerId);
    if (!active || key(active.scope) !== id) throw new Error("Review branch changed");
    if (!(await latestApproval(tx, scope, row.id, row.digest)))
      throw new Error("Review is no longer current");
    const data = { payload, digest: teamDigest(payload), status: "enabled", runId: row.runId };
    await tx.agentWorkbenchRecord.upsert({
      where: { id },
      create: { id, ...owner(scope), kind, ...data },
      update: data,
    });
  });
}

const watchTime = z.object({
  binding: hex,
  lastStatus: z.literal("completed"),
  outcome: z.literal("candidate_needs_validation"),
  wakeReason: z.literal("completion"),
  timing: solveTiming,
});
export function measuredTimes(
  rows: { jobWatch: unknown }[],
  candidate: { sourceSha256: string; compilerSha256?: unknown },
) {
  const seconds: number[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const watch = watchTime.safeParse(row.jobWatch).data;
    if (
      !watch ||
      seen.has(watch.binding) ||
      watch.timing.compiler !== candidate.compilerSha256 ||
      watch.timing.source !== candidate.sourceSha256
    )
      continue;
    seen.add(watch.binding);
    seconds.push(watch.timing.elapsedSeconds);
  }
  if (!seconds.length) return;
  const lastElapsedSeconds = seconds[0];
  seconds.sort((a, b) => a - b);
  const mid = Math.floor(seconds.length / 2);
  return {
    lastElapsedSeconds,
    sampleCount: seconds.length,
    medianSeconds: seconds.length % 2 ? seconds[mid] : (seconds[mid - 1]! + seconds[mid]!) / 2,
  };
}

async function lastChatRequest(db: PrismaClient, scope: Scope, row: Identity) {
  const scopeKey = key(scope);
  const claim = await db.agentWorkbenchRecord.findFirst({
    where: {
      ...owner(scope),
      kind: "roster_run_claim",
      status: "reserved",
      AND: [
        { payload: { path: ["scopeKey"], equals: scopeKey } },
        ...(row.status === "pending"
          ? []
          : [
              { payload: { path: ["reviewId"], equals: row.id } },
              { payload: { path: ["digest"], equals: row.digest } },
            ]),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { payload: true, digest: true, createdAt: true },
  });
  const value = reservation.safeParse(claim?.payload).data;
  if (!claim || !value || teamDigest(value) !== claim.digest || value.scopeKey !== scopeKey) return;
  if (row.status !== "pending" && (value.reviewId !== row.id || value.digest !== row.digest))
    return;
  return { minutes: value.minutes, createdAt: claim.createdAt };
}

export async function runHints(
  db: PrismaClient,
  row: Identity,
  computerId: string | null,
  candidate: { sourceSha256: string; compilerSha256?: unknown },
  caller?: Branch,
  loaded?: Awaited<ReturnType<typeof reviewScope>>,
) {
  const context = loaded ?? (await reviewScope(db, row, computerId));
  if (!context) return;
  const { scope, run } = context;
  if (
    caller &&
    (caller.threadId !== scope.threadId ||
      caller.branchId !== scope.branchId ||
      caller.checkpointGeneration !== scope.checkpointGeneration)
  )
    return;
  const { computerId: machine, ...filter } = scope;
  const prefix = ROSTER_RUN_NONCE_PREFIX + row.id + ":" + row.digest + ":";
  const showRerun = !caller && row.status === "approved";
  const [saved, prior, chat, source, busyOwnedJob, watches, latest, busyRun, busyWatch] =
    await Promise.all([
      caller ? undefined : stored(db, scope),
      db.run.findFirst({
        where: {
          ...filter,
          trigger: "follow_up",
          clientNonce: { startsWith: row.status === "pending" ? ROSTER_RUN_NONCE_PREFIX : prefix },
        },
        orderBy: { createdAt: "desc" },
        select: { clientNonce: true, createdAt: true },
      }),
      lastChatRequest(db, scope, row),
      row.status === "pending" && run.trigger === "user" && run.sourceMessageId
        ? db.message.findFirst({
            where: {
              id: run.sourceMessageId,
              threadId: scope.threadId,
              branchId: scope.branchId,
              role: "user",
              authorUserId: scope.userId,
            },
            select: { blocks: true },
          })
        : null,
      showRerun ? rosterLaunchSlotOccupied(db, scope) : false,
      db.routine.findMany({
        where: {
          ...owner(scope),
          threadId: scope.threadId,
          checkpointGeneration: scope.checkpointGeneration,
          AND: [
            { jobWatch: { path: ["computerId"], equals: machine } },
            { jobWatch: { path: ["timing", "source"], equals: candidate.sourceSha256 } },
            ...(typeof candidate.compilerSha256 === "string"
              ? [{ jobWatch: { path: ["timing", "compiler"], equals: candidate.compilerSha256 } }]
              : []),
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { jobWatch: true },
      }),
      !caller && (row.status === "approved" || row.status === "pending")
        ? latestRosterReview(db, scope, row.id, row.digest, row.status)
        : undefined,
      showRerun
        ? db.run.findFirst({
            where: {
              ...filter,
              status: { in: [...ACTIVE_RUN_STATUSES] },
              ...(row.runId
                ? {
                    NOT: {
                      id: row.runId,
                      status: "running",
                      trigger: { in: ["user", "follow_up"] },
                      OR: [
                        { clientNonce: null },
                        { clientNonce: { not: { startsWith: ROSTER_RUN_NONCE_PREFIX } } },
                      ],
                    },
                  }
                : {}),
            },
            select: { id: true },
          })
        : null,
      showRerun
        ? db.routine.findFirst({
            where: {
              ...owner(scope),
              threadId: scope.threadId,
              active: true,
              jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" },
            },
            select: { id: true },
          })
        : null,
    ]);
  const text = z
    .array(z.object({ kind: z.literal("text"), text: z.string() }))
    .length(1)
    .safeParse(source?.blocks).data?.[0]?.text;
  // A previous revision is a manual shortcut, never a default for a pending decision.
  const lastMinutes =
    chat && (!prior || chat.createdAt > prior.createdAt)
      ? chat.minutes
      : rosterMinutes.safeParse(Number(prior?.clientNonce?.split(":")[3])).data;
  const defaultMinutes =
    saved?.reviewId === row.id && saved.digest === row.digest ? saved.minutes : undefined;
  return {
    requestedMinutes: text ? requestedMinutes(text) : undefined,
    lastMinutes,
    defaultMinutes,
    currentForReruns: latest,
    activeRun: showRerun ? !!(busyRun || busyWatch || busyOwnedJob) : undefined,
    ...measuredTimes(watches, candidate),
  };
}

// Only a new, direct manager message may use the saved ceiling. The reservation
// survives model retries; a crash after reservation never grants a second attempt.
export async function claimChatRerun(
  db: PrismaClient,
  run: Rerun,
  computerId: string,
  check: (id: string, digest: string, minutes: number) => Promise<boolean>,
) {
  const { threadId, branchId, checkpointGeneration, sourceMessageId } = run;
  if (run.trigger !== "user" || !sourceMessageId || run.routineId || run.retryOfRunId) return;
  const scope: Scope = { ...owner(run), threadId, branchId, checkpointGeneration, computerId };
  const saved = await stored(db, scope);
  if (!saved || saved.minutes > maximumMinutes() || saved.updatedAt > run.createdAt) return;
  const { reviewId, digest, minutes } = saved;
  if (!(await check(reviewId, digest, minutes))) return;
  return db.$transaction(async (tx) => {
    await checkpointThreadLock(tx, threadId);
    const current = await stored(tx, scope);
    if (
      !current ||
      current.minutes > maximumMinutes() ||
      current.updatedAt.getTime() !== saved.updatedAt.getTime() ||
      current.reviewId !== reviewId ||
      current.digest !== digest ||
      current.minutes !== minutes
    )
      return;
    // A new message may have superseded the request during the live file check.
    // Inspect the newest user message, not just the original message by ID.
    const message = await tx.message.findFirst({
      where: {
        threadId,
        branchId,
        role: "user",
        thread: { checkpointGeneration, activeBranchId: branchId, checkpointBlocked: false },
      },
      orderBy: { seq: "desc" },
      select: {
        id: true,
        runId: true,
        authorUserId: true,
        replyToMessageId: true,
        blocks: true,
        createdAt: true,
      },
    });
    if (
      !message ||
      message.id !== sourceMessageId ||
      message.runId !== run.id ||
      message.authorUserId !== run.userId ||
      message.replyToMessageId !== null ||
      message.createdAt < saved.updatedAt
    )
      return;
    const text = z
      .array(z.object({ kind: z.literal("text"), text: z.string() }))
      .length(1)
      .safeParse(message.blocks).data?.[0]?.text;
    if (!text || !isRerun(text)) return;
    if (
      !(await tx.run.findFirst({
        where: {
          ...owner(run),
          id: run.id,
          threadId,
          branchId,
          checkpointGeneration,
          sourceMessageId,
          trigger: "user",
          retryOfRunId: null,
          status: "running",
        },
        select: { id: true },
      }))
    )
      return;
    if (!(await latestApproval(tx, scope, reviewId, digest))) return;
    if (await rosterLaunchSlotOccupied(tx, scope)) return;
    if (
      await tx.run.findFirst({
        where: { threadId, id: { not: run.id }, status: { in: [...ACTIVE_RUN_STATUSES] } },
        select: { id: true },
      })
    )
      return;
    if (
      await tx.routine.findFirst({
        where: {
          ...owner(run),
          threadId,
          active: true,
          jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" },
        },
      })
    )
      return;
    const payload = { reviewId, digest, minutes, scopeKey: key(scope) };
    const claim = await tx.agentWorkbenchRecord.createMany({
      data: [
        {
          id: teamDigest({ kind: "roster_run_claim", threadId, sourceMessageId }),
          ...owner(run),
          runId: run.id,
          kind: "roster_run_claim",
          status: "reserved",
          digest: teamDigest(payload),
          payload,
        },
      ],
      skipDuplicates: true,
    });
    if (claim.count !== 1) return;
    return { reviewId, minutes };
  });
}
