import type { JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import {
  cronFromPreset,
  isOneShotRoutineCron,
  isOneShotRoutineCrons,
  nextCronDate,
  ONCE_ROUTINE_CRON,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { checkpointThreadLock, readJsonColumn } from "@rakazo/db";
import { z } from "zod";
import type { LaunchIntent, OwnedRosterWatch } from "./policy/roster-launch.js";
import {
  isOwnedRosterJobOutput,
  ownedRosterOutputId,
  readOwnedRosterWatch,
  recordOwnedRosterWatch,
} from "./policy/roster-launch.js";
import {
  assertRostWatchTriggers,
  createRostJobWatch,
  isOwnedRostWatch,
  OWNED_ROST_WATCH_MANAGED,
  RostJobObservationError,
  RostJobOut,
  RostJobWatchTerminalError,
} from "./rost-job-watch.js";

export { isOneShotRoutineCron, ONCE_ROUTINE_CRON };

export const SCHEDULE_TOOL_NAMES = new Set(["schedule_create", "schedule_list", "schedule_cancel"]);
const scheduleWatchOut = z.object({ out: RostJobOut }).nullable();

export const ROST_COMPLETION_PROMPT =
  "Follow up on the existing Rost job in this chat. Inspect its saved result. If the user requested deliverables, independently validate the existing candidate, verify the saved files by reading them back, and attach them in this same chat. Report any available optimality gap with its stage and limitations. If there is no valid candidate, report why. Do not start another solve, change a rule, send anything outside this chat, or approve a policy.";

export function isBoundedRostWatchRequest(args: Record<string, unknown>) {
  const out = RostJobOut.safeParse(args.rostJobOut);
  return (
    out.success &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(out.data) &&
    !out.data.startsWith("shared/") &&
    args.inChat === true &&
    args.unit === "minutes" &&
    typeof args.every === "number" &&
    Number.isInteger(args.every) &&
    args.every >= 1 &&
    args.every <= 15 &&
    ["cron", "runAt", "startAt", "delayMinutes", "delaySeconds", "endAt", "watch", "on"].every(
      (key) => args[key] == null,
    )
  );
}

export function filterBuiltinToolsForRun<T extends { name: string }>(
  tools: T[],
  runTrigger: string,
): T[] {
  return runTrigger === "routine" ? tools.filter((tool) => tool.name !== "schedule_create") : tools;
}

/** Keep cross-bot messaging thread-specific while exposing schedules in DMs and groups. */
export function filterBuiltinToolsForThread<T extends { name: string }>(
  tools: T[],
  groupId: string | null | undefined,
): T[] {
  return tools.filter(
    (tool) =>
      (groupId || tool.name !== "handoff_to_bot") &&
      // In a group the room is the shared surface: hand the stage to a member
      // rather than starting a private thread off to one side.
      (!groupId || tool.name !== "message_bot"),
  );
}

type ScheduleUnit = "minutes" | "hours" | "days" | "seconds";

export type ResolvedSchedule =
  | { ok: true; cron: string; nextRunAt: Date; oneShot: boolean }
  | { ok: false; error: string };

/**
 * Providers sometimes serialize omitted optional tool fields as null or an empty
 * string. Treat those values as absent, while preserving numeric zero so the
 * normal validation can reject an invalid zero interval/delay with a useful
 * error instead of reporting two schedule modes at once.
 */
export function isScheduleValueProvided(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== "string" || value.trim().length > 0;
}

export function compactScheduleInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => isScheduleValueProvided(value)),
  );
}

export function resolveScheduleTiming(
  input: {
    cron?: unknown;
    every?: unknown;
    unit?: unknown;
    runAt?: unknown;
    delayMinutes?: unknown;
    delaySeconds?: unknown;
  },
  timezone = "UTC",
): ResolvedSchedule {
  const hasRepeat =
    isScheduleValueProvided(input.cron) ||
    isScheduleValueProvided(input.every) ||
    isScheduleValueProvided(input.unit);
  const hasOneShot =
    isScheduleValueProvided(input.runAt) ||
    isScheduleValueProvided(input.delayMinutes) ||
    isScheduleValueProvided(input.delaySeconds);
  if (hasRepeat && hasOneShot) {
    return {
      ok: false,
      error: "Provide either a repeating schedule or a one-shot time, not both.",
    };
  }
  if (!hasRepeat && !hasOneShot) {
    return {
      ok: false,
      error:
        "Provide cron, every/unit for repeating schedules, or runAt/delayMinutes/delaySeconds for one-shot.",
    };
  }
  const hasCron = isScheduleValueProvided(input.cron);
  const hasInterval = isScheduleValueProvided(input.every) || isScheduleValueProvided(input.unit);
  if (hasCron && hasInterval) {
    return {
      ok: false,
      error: "Provide exactly one timing method: cron, or every and unit, not both.",
    };
  }

  if (hasOneShot) {
    const oneShotFields = [input.runAt, input.delayMinutes, input.delaySeconds].filter(
      isScheduleValueProvided,
    );
    if (oneShotFields.length !== 1) {
      return {
        ok: false,
        error:
          "Provide exactly one of runAt, delayMinutes, or delaySeconds for a one-shot schedule.",
      };
    }
    let nextRunAt: Date;
    if (isScheduleValueProvided(input.delaySeconds)) {
      const delaySeconds = Number(input.delaySeconds);
      if (!Number.isFinite(delaySeconds) || delaySeconds < 0) {
        return { ok: false, error: "delaySeconds must be a non-negative number." };
      }
      nextRunAt = new Date(Date.now() + delaySeconds * 1_000);
    } else if (isScheduleValueProvided(input.delayMinutes)) {
      const delayMinutes = Number(input.delayMinutes);
      if (!Number.isFinite(delayMinutes) || delayMinutes < 0) {
        return { ok: false, error: "delayMinutes must be a non-negative number." };
      }
      nextRunAt = new Date(Date.now() + delayMinutes * 60_000);
    } else {
      const parsed = new Date(String(input.runAt ?? ""));
      if (!Number.isFinite(parsed.getTime())) {
        return { ok: false, error: "runAt must be a valid ISO datetime." };
      }
      nextRunAt = parsed;
    }
    if (nextRunAt.getTime() <= Date.now()) {
      return { ok: false, error: "One-shot schedules must run in the future." };
    }
    return { ok: true, cron: ONCE_ROUTINE_CRON, nextRunAt, oneShot: true };
  }

  if (hasCron) {
    const cron = String(input.cron).trim();
    if (!cron) return { ok: false, error: "cron must be a non-empty 5-field cron expression." };
    if (isOneShotRoutineCron(cron)) {
      return {
        ok: false,
        error: "Use runAt, delayMinutes, or delaySeconds for one-shot schedules.",
      };
    }
    const intervalError = validateRepeatingCron(cron);
    if (intervalError) return { ok: false, error: intervalError };
    try {
      const nextRunAt = nextCronDate(cron, new Date(), timezone);
      return { ok: true, cron, nextRunAt, oneShot: false };
    } catch {
      return { ok: false, error: "cron must be a valid 5-field cron expression." };
    }
  }

  const every = Number(input.every);
  const unit = String(input.unit ?? "") as ScheduleUnit;
  if (!Number.isFinite(every) || every <= 0 || !Number.isInteger(every)) {
    return { ok: false, error: "every must be a positive whole number." };
  }
  if (unit === "seconds") {
    return { ok: false, error: "minimum interval is 1 minute" };
  }
  if (!["minutes", "hours", "days"].includes(unit)) {
    return { ok: false, error: 'unit must be "minutes", "hours", or "days".' };
  }
  if (unit === "minutes" && every < 1) {
    return { ok: false, error: "minimum interval is 1 minute" };
  }
  const cron = cronFromPreset({ freq: "Interval", n: every, unit });
  const intervalError = validateRepeatingCron(cron);
  if (intervalError) return { ok: false, error: intervalError };
  try {
    const nextRunAt = nextCronDate(cron, new Date(), timezone);
    return { ok: true, cron, nextRunAt, oneShot: false };
  } catch {
    return { ok: false, error: "every/unit produced an invalid cron expression." };
  }
}

function validateRepeatingCron(cron: string): string | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return "cron must be a 5-field cron expression.";
  const minuteExpr = parts[0] ?? "*";
  const step = /^\*\/(\d+)$/.exec(minuteExpr);
  if (step) {
    const n = Number(step[1]);
    if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
      return "minimum interval is 1 minute";
    }
  }
  return null;
}

export interface ScheduleToolDeps {
  prisma: PrismaClient;
  sandbox?: SandboxProvider;
  events: ThreadEvents;
  jobs: JobPublisher;
}

/** Both the launch tool and the worker restore this exact host-owned watch. */
export async function scheduleOwnedRosterWatch(
  deps: ScheduleToolDeps,
  request: Pick<LaunchIntent, "id" | "scope" | "runId" | "out" | "caseMonth">,
  receipt: { binding: string },
) {
  const created = await createScheduleFromTool(deps, {
    ...request.scope,
    runId: request.runId,
    rostJobOut: request.out,
    autoRostCompletionWatch: true,
    ownedRostLaunch: {
      id: request.id,
      binding: receipt.binding,
      branchId: request.scope.branchId,
      computerId: request.scope.computerId,
    },
    name: `Roster completion: ${request.caseMonth}`,
    prompt: "",
    schedule: { every: 1, unit: "minutes" },
  });
  if (!created.ok || !created.routineId) throw new Error("Roster watch not confirmed.");
  return created.routineId;
}

/** Persist and enqueue a bot routine that wakes in the originating thread. */
export async function createScheduleFromTool(
  deps: ScheduleToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    threadId: string;
    runId?: string;
    checkpointGeneration?: number;
    name: string;
    prompt: string;
    timezone?: string;
    rostJobOut?: string;
    autoRostCompletionWatch?: boolean;
    /** Host-only binding, never accepted from a schedule tool's arguments. */
    ownedRostLaunch?: OwnedRosterWatch;
    schedule: Record<string, unknown>;
  },
) {
  const owned = input.ownedRostLaunch;
  const ownedId = ownedRosterOutputId(input.rostJobOut);
  if (owned && (!input.autoRostCompletionWatch || !ownedId || owned.id !== ownedId))
    return { error: "The roster launch does not match this watch." };
  const name = input.name.trim();
  const prompt = input.autoRostCompletionWatch ? ROST_COMPLETION_PROMPT : input.prompt.trim();
  if (!name) return { error: "name is required." };
  if (!prompt) return { error: "prompt is required." };

  const timezone = String(input.timezone ?? "UTC");
  const resolved = resolveScheduleTiming(input.schedule, timezone);
  if (!resolved.ok) return { error: resolved.error };
  if (input.rostJobOut !== undefined && !RostJobOut.safeParse(input.rostJobOut).success)
    return {
      code: "ROST_JOB_WATCH_ARGUMENTS",
      error: "rostJobOut must be an exact workspace-relative job directory.",
      fields: ["rostJobOut"],
      watchCreated: false,
      solveStarted: false,
      action:
        "For /home/rakazo/workspace/case/owned-job use case/owned-job, without /home/rakazo/workspace/ or workspace/ prefixes. Do not guess a different job, restart, stop or extend the existing solve. Correct only this watch argument and retry schedule_create; no completion watch was created.",
    };
  if (input.rostJobOut !== undefined && resolved.oneShot)
    return {
      code: "ROST_JOB_WATCH_ARGUMENTS",
      error: "A token-free Rost watch requires a repeating timer.",
      fields: ["schedule"],
      watchCreated: false,
      solveStarted: false,
      action:
        "Use every: 1 and unit: minutes with the same existing rostJobOut. Do not launch or change numerical work.",
    };
  let jobWatch: Awaited<ReturnType<typeof createRostJobWatch>> | undefined;
  try {
    jobWatch =
      input.rostJobOut !== undefined
        ? await createRostJobWatch(
            deps,
            input,
            input.rostJobOut,
            input.threadId,
            input.autoRostCompletionWatch && !owned,
          )
        : undefined;
  } catch (error) {
    if (error instanceof RostJobWatchTerminalError)
      return {
        code: "ROST_JOB_WATCH_ALREADY_TERMINAL",
        error: "The existing Rost job is no longer in progress.",
        watchCreated: false,
        solveStarted: false,
        action:
          "Inspect the same job now and validate its existing result; do not schedule or restart it.",
      };
    if (!(error instanceof RostJobObservationError)) throw error;
    return {
      code: "ROST_JOB_WATCH_OBSERVATION",
      error: "A supported status for this owned Rost job could not be read.",
      watchCreated: false,
      solveStarted: false,
      existingJobUnchanged: true,
      action:
        "Inspect this same job with rost job status. Repair only monitoring and retry schedule_create for the same rostJobOut once readable. Do not restart, duplicate, stop, extend or change the roster job. If it is terminal, inspect its result and follow validation or bounded diagnosis instead of launching again. This is not a model-provider error.",
    };
  }
  if (owned) {
    if (!jobWatch || jobWatch.binding !== owned.binding || jobWatch.computerId !== owned.computerId)
      return { error: "The observed job does not match the owned roster launch." };
    jobWatch = { ...jobWatch, ownedLaunchId: owned.id };
  }
  assertRostWatchTriggers(jobWatch, { crons: [resolved.cron] });

  const { row, reused } = await deps.prisma.$transaction(async (tx) => {
    await checkpointThreadLock(tx, input.threadId);
    const thread = await tx.thread.findUniqueOrThrow({ where: { id: input.threadId } });
    if (
      thread.checkpointBlocked ||
      (input.checkpointGeneration !== undefined &&
        input.checkpointGeneration !== thread.checkpointGeneration) ||
      (jobWatch && jobWatch.checkpointGeneration !== thread.checkpointGeneration)
    )
      throw new Error("Checkpoint branch changed; refresh before scheduling");
    const scope = {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      threadId: input.threadId,
      branchId: thread.activeBranchId,
      checkpointGeneration: thread.checkpointGeneration,
    };
    if (owned && owned.branchId !== scope.branchId)
      throw new Error("Checkpoint branch changed; refresh before scheduling");
    const claim = owned && jobWatch ? await readOwnedRosterWatch(tx, scope, jobWatch) : undefined;
    if (owned && !claim) throw new Error("The owned roster job could not be verified.");
    if (claim?.saved.watchId) {
      const existing = await tx.routine.findFirst({
        where: {
          id: claim.saved.watchId,
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botId,
          threadId: scope.threadId,
          checkpointGeneration: scope.checkpointGeneration,
          jobWatch: { path: ["ownedLaunchId"], equals: claim.saved.intent.id },
        },
      });
      if (!existing) throw new Error("The original roster watch is unavailable.");
      return { row: existing, reused: true };
    }
    if (!owned && (await isOwnedRosterJobOutput(tx, scope, input.rostJobOut)))
      throw new Error("This roster job is monitored by Rakazo.");
    if (!owned && jobWatch && input.autoRostCompletionWatch) {
      const existing = await tx.routine.findFirst({
        where: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId,
          threadId: input.threadId,
          checkpointGeneration: jobWatch.checkpointGeneration,
          active: true,
          jobWatch: { path: ["binding"], equals: jobWatch.binding },
        },
      });
      if (existing) return { row: existing, reused: true };
    }
    const created = await tx.routine.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        userId: input.userId,
        threadId: input.threadId,
        checkpointGeneration: thread.checkpointGeneration ?? 0,
        name,
        prompt,
        crons: [resolved.cron],
        timezone,
        notify: true,
        active: true,
        nextRunAt: resolved.nextRunAt,
        ...(input.autoRostCompletionWatch ? { inChat: true } : {}),
        ...(jobWatch ? { jobWatch } : {}),
      },
    });
    if (claim) await recordOwnedRosterWatch(tx, claim, created.id);
    return { row: created, reused: false };
  });

  if (owned && row.active && row.nextRunAt) {
    try {
      await deps.jobs.enqueue(routineWakeupJob(row.id, row.nextRunAt));
    } catch {
      // The durable row and launch link are committed. The routine reconciler
      // can enqueue this same due time if the publisher did not receive it.
    }
  }
  if (reused && jobWatch)
    return {
      ok: true as const,
      routineId: row.id,
      name: row.name,
      cron: row.crons[0],
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      oneShot: false,
      monitor: "token_free_rost_job",
      rostJobOut: jobWatch.out,
      reused,
    };

  try {
    if (!owned) await deps.jobs.enqueue(routineWakeupJob(row.id, resolved.nextRunAt));
  } catch {
    try {
      await deps.prisma.routine.delete({ where: { id: row.id } });
    } catch {
      // Do not soft-return while the row may still be active.
      await deps.prisma.routine.update({
        where: { id: row.id },
        data: { active: false, nextRunAt: null },
      });
    }
    return { error: "Could not schedule the reminder. Try again." };
  }

  try {
    await deps.events.append({
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "routine.created",
      runId: input.runId,
      payload: { name: row.name },
    });
  } catch {
    // Match routines.create: the reminder is live even if the thread signal fails.
  }

  return {
    ok: true as const,
    routineId: row.id,
    name: row.name,
    cron: row.crons[0],
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    oneShot: resolved.oneShot,
    ...(jobWatch ? { monitor: "token_free_rost_job", rostJobOut: jobWatch.out } : {}),
  };
}

/** List bot routines, optionally restricted to the current group thread. */
export async function listSchedulesFromTool(
  deps: Pick<ScheduleToolDeps, "prisma">,
  input: { spaceId: string; botId: string; userId: string; threadId?: string },
) {
  const rows = await deps.prisma.routine.findMany({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    },
    orderBy: { createdAt: "desc" },
  });
  return {
    routines: rows.map((row) => ({
      routineId: row.id,
      name: row.name,
      prompt: row.prompt,
      crons: row.crons,
      active: row.active,
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      oneShot: isOneShotRoutineCrons(row.crons),
      rostJobOut:
        readJsonColumn(
          scheduleWatchOut,
          row.jobWatch ?? null,
          { table: "routines", column: "jobWatch", id: row.id },
          { fallback: null },
        )?.out ?? null,
    })),
  };
}

/** Cancel a bot routine, optionally restricted to the current group thread. */
export async function cancelScheduleFromTool(
  deps: ScheduleToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    threadId?: string;
    routineId?: string;
    name?: string;
  },
) {
  const routineId = input.routineId?.trim();
  const name = input.name?.trim();
  if (!routineId && !name) {
    return { error: "Provide routineId or the exact schedule name to cancel." };
  }

  const existing = await deps.prisma.routine.findFirst({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(routineId ? { id: routineId } : { name: name! }),
    },
  });
  if (!existing) return { error: "Schedule not found." };
  if (isOwnedRostWatch(existing.jobWatch)) return { error: OWNED_ROST_WATCH_MANAGED };

  await deps.prisma.routine.delete({ where: { id: existing.id } });
  await deps.jobs.cancel(routineJobKey(existing.id));
  return { ok: true as const, routineId: existing.id, name: existing.name };
}
