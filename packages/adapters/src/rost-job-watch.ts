import { randomUUID } from "node:crypto";
import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import { hasAsciiControl } from "@rakazo/contracts/managed-text";
import type { PrismaClient } from "@rakazo/db";
import { assertCheckpointGeneration, CheckpointConflictError } from "@rakazo/db";
import { z } from "zod";
import { toComputerRef } from "./computers/screens/computer-support.js";
import {
  assertManagedTeamComputer,
  assertWorkspacePath,
  workspaceRelativeRoots,
} from "./managed-workspace.js";
import { readManagedRuntimeAsset } from "./storage/managed-runtime-assets.js";
import { memberScope } from "./teams/team-storage.js";

export const RostJobOut = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      value !== "workspace" &&
      !value.startsWith("workspace/") &&
      !(value.includes("\\") || hasAsciiControl(value, { includeDelete: true })) &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Use an exact path relative to this bot's workspace",
  );
export const solveTiming = z.strictObject({
  compiler: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.string().regex(/^[a-f0-9]{64}$/),
  elapsedSeconds: z.number().positive().max(604800),
  requestedSeconds: z.number().positive().max(604800),
});
export const rostJobOutcome = z.enum([
  "running",
  "proven_infeasible",
  "candidate_needs_validation",
  "technical_failure",
  "no_candidate_unknown",
]);
export const OWNED_ROST_WATCH_MANAGED = "Rakazo manages this roster completion watch.";
const ownedWatchTag = z.object({
  schema: z.literal("rost/job-watch/v1"),
  ownedLaunchId: z.string().regex(/^[a-f0-9]{64}$/u),
});
export function isOwnedRostWatch(raw: unknown) {
  return ownedWatchTag.safeParse(raw).success;
}
const Observation = z
  .object({
    timing: solveTiming.optional().catch(undefined),
    revisionEvidence: z.enum(["applied", "validated"]).optional(),
    solutionSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
    deadlineUtc: z.number().finite().positive(),
    status: z.enum([
      "reserved",
      "preparing",
      "starting",
      "running",
      "stopping",
      "checking",
      "completed",
      "stopped",
      "failed",
      "recovery_required",
    ]),
    observedStatus: z.literal("recovery_required").optional(),
    outcome: rostJobOutcome.optional(),
  })
  .strict();
const Watch = z
  .object({
    schema: z.literal("rost/job-watch/v1"),
    out: RostJobOut,
    computerId: z.string().min(1),
    checkpointGeneration: z.number().int().nonnegative().default(0),
    ownedLaunchId: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    binding: Observation.shape.binding,
    deadlineUtc: Observation.shape.deadlineUtc,
    checks: z.number().int().nonnegative(),
    failures: z.number().int().min(0).max(3),
    lastCheckedAt: z.string().optional(),
    lastStatus: z.string().max(64).optional(),
    timing: solveTiming.optional(),
    outcome: Observation.shape.outcome,
    wakeReason: z.enum(["completion", "failure", "required_decision"]).optional(),
  })
  .strict();
export const RostWatchIdentity = Watch.pick({
  schema: true,
  out: true,
  computerId: true,
  checkpointGeneration: true,
  binding: true,
  deadlineUtc: true,
}).strip();
type Scope = { userId: string; spaceId: string; botId: string };
type Deps = { prisma: PrismaClient; sandbox?: Pick<SandboxProvider, "execute"> };

export class RostJobObservationError extends Error {
  constructor() {
    super(
      "ROST_JOB_WATCH_OBSERVATION: A supported owned-job status could not be read. Check the existing job; do not restart it.",
    );
    this.name = "RostJobObservationError";
  }
}

export class StaleRostWatchError extends Error {
  constructor() {
    super("Rost watch belongs to an inactive checkpoint generation");
  }
}

export class RostJobWatchTerminalError extends Error {}

async function assertCurrentWatch(deps: Deps, threadId: string, generation: number) {
  try {
    await assertCheckpointGeneration(deps.prisma, threadId, generation);
  } catch (error) {
    if (error instanceof CheckpointConflictError) throw new StaleRostWatchError();
    throw error;
  }
}

export async function observeRostJob(
  deps: Deps,
  scope: Scope,
  out: string,
  proof?: {
    binding: string;
    source: string;
    compiler: string;
    policy: string;
    cwd: string;
    inputs: { path: string; sha256: string }[];
  },
) {
  await memberScope(deps.prisma, scope.userId, scope.spaceId);
  const bot = await deps.prisma.bot.findFirstOrThrow({
    where: { id: scope.botId, userId: scope.userId, spaceId: scope.spaceId, archivedAt: null },
    include: { computer: true, thread: true },
  });
  if (
    bot.profile === "general" ||
    !bot.thread ||
    !deps.sandbox ||
    !bot.computer ||
    bot.computer.userId !== scope.userId ||
    bot.computer.spaceId !== scope.spaceId ||
    !bot.computer.providerRef ||
    bot.computer.state !== "running"
  )
    throw new Error("Existing owned running computer required");
  await assertManagedTeamComputer(deps.prisma, bot.computer, scope);
  const roots = workspaceRelativeRoots(bot.computer.scope, scope.botId);
  let root = roots[0]!;
  let relative = RostJobOut.parse(out);
  if (bot.computer.scope === "team") {
    const absoluteRelative = /^(bots|shared)\//.test(relative) ? relative : root + "/" + relative;
    assertWorkspacePath(absoluteRelative, roots);
    root = roots.find((candidate) => absoluteRelative.startsWith(candidate + "/"))!;
    if (!root) throw new Error("Exact job output directory required");
    relative = absoluteRelative.slice(root.length + 1);
  }
  const checkpointGeneration = bot.thread.checkpointGeneration ?? 0;
  await assertCurrentWatch(deps, bot.thread.id, checkpointGeneration);
  const context: AdapterContext = {
    ...scope,
    operationId: "rost-watch:" + randomUUID(),
    traceId: "rost-job-observe",
    signal: AbortSignal.timeout(proof ? 50_000 : 20_000),
  };
  let value: z.infer<typeof Observation>;
  try {
    let stdout = "",
      code: number | undefined;
    for await (const event of deps.sandbox.execute(
      toComputerRef(bot.computer),
      {
        argv: [
          "/opt/office-python/bin/python3",
          "-I",
          "-c",
          readManagedRuntimeAsset("rost-job-observer.py"),
          relative,
          root,
          ...(proof ? [JSON.stringify(proof)] : []),
        ],
        cwd: "/home/rakazo",
        timeoutMs: proof ? 45000 : 15000,
        unsetEnv: ["PYTHONPATH", "PYTHONHOME", "LD_PRELOAD"],
      },
      context,
    )) {
      if (event.type === "stdout") {
        stdout += event.data;
        if (Buffer.byteLength(stdout) > 8192) throw new Error("Observation cap");
      }
      if (event.type === "exit") code = event.code;
    }
    if (code !== 0) throw new Error("Observation unavailable");
    value = Observation.parse(JSON.parse(stdout));
  } catch {
    // This is monitoring evidence, not a provider failure or permission to retry a solve.
    throw new RostJobObservationError();
  }
  // Revocation/reassignment during the read must not deliver into another space.
  await memberScope(deps.prisma, scope.userId, scope.spaceId);
  await deps.prisma.bot.findFirstOrThrow({
    where: {
      id: scope.botId,
      userId: scope.userId,
      spaceId: scope.spaceId,
      archivedAt: null,
      computerId: bot.computer.id,
    },
  });
  await assertCurrentWatch(deps, bot.thread.id, checkpointGeneration);
  return { ...value, computerId: bot.computer.id, threadId: bot.thread.id, checkpointGeneration };
}

export async function createRostJobWatch(
  deps: Deps,
  scope: Scope,
  out: string,
  threadId?: string | null,
  activeOnly = false,
) {
  out = RostJobOut.parse(out);
  const value = await observeRostJob(deps, scope, out);
  if (threadId && threadId !== value.threadId)
    throw new Error("A private owned bot thread is required");
  if (
    activeOnly &&
    (value.observedStatus === "recovery_required" ||
      !["reserved", "preparing", "starting", "running", "stopping", "checking"].includes(
        value.status,
      ))
  )
    throw new RostJobWatchTerminalError("The existing job is no longer in progress.");
  const thread = await deps.prisma.thread.findUniqueOrThrow({ where: { id: value.threadId } });
  if (thread.checkpointBlocked || (thread.checkpointGeneration ?? 0) !== value.checkpointGeneration)
    throw new StaleRostWatchError();
  return Watch.parse({
    schema: "rost/job-watch/v1",
    out,
    computerId: value.computerId,
    checkpointGeneration: thread.checkpointGeneration ?? 0,
    binding: value.binding,
    deadlineUtc: value.deadlineUtc,
    checks: 0,
    failures: 0,
  });
}

export function reduceRostWatch(raw: unknown, observation: unknown, at = new Date()) {
  const previous = Watch.parse(raw);
  if (previous.wakeReason) throw new Error("Watch already consumed; no automatic model retry");
  const parsed = Observation.safeParse(observation);
  const matching =
    parsed.success &&
    parsed.data.binding === previous.binding &&
    parsed.data.deadlineUtc === previous.deadlineUtc;
  const status = matching
    ? (parsed.data.observedStatus ?? parsed.data.status)
    : "observation_unavailable";
  const failures = matching ? 0 : Math.min(3, previous.failures + 1);
  let wakeReason: "completion" | "failure" | "required_decision" | undefined;
  if (failures === 3 || status === "recovery_required") wakeReason = "required_decision";
  else if (status === "failed") wakeReason = "failure";
  else if (status === "completed" || status === "stopped") wakeReason = "completion";
  else if (at.getTime() / 1000 > previous.deadlineUtc + 180) wakeReason = "required_decision";
  return Watch.parse({
    ...previous,
    checks: previous.checks + 1,
    failures,
    lastCheckedAt: at.toISOString(),
    lastStatus: status,
    outcome: matching ? parsed.data.outcome : undefined,
    ...(matching &&
    status === "completed" &&
    parsed.data.outcome === "candidate_needs_validation" &&
    parsed.data.timing
      ? { timing: parsed.data.timing }
      : {}),
    ...(wakeReason ? { wakeReason } : {}),
  });
}

export async function pollRostJobWatch(deps: Deps, scope: Scope, raw: unknown) {
  const previous = Watch.parse(raw);
  const bot = await deps.prisma.bot.findFirstOrThrow({
    where: { id: scope.botId, userId: scope.userId, spaceId: scope.spaceId, archivedAt: null },
    include: { thread: true },
  });
  if (!bot.thread) throw new StaleRostWatchError();
  await assertCurrentWatch(deps, bot.thread.id, previous.checkpointGeneration);
  let value: z.infer<typeof Observation> | undefined;
  try {
    const current = await observeRostJob(deps, scope, previous.out);
    if (current.computerId === previous.computerId)
      value = {
        binding: current.binding,
        deadlineUtc: current.deadlineUtc,
        status: current.status,
        ...(current.timing ? { timing: current.timing } : {}),
        ...(current.observedStatus ? { observedStatus: current.observedStatus } : {}),
        ...(current.outcome ? { outcome: current.outcome } : {}),
      };
  } catch {
    /* Bounded transient retries stay token-free; the third failure requests attention. */
  }
  // A completion read can overlap a rollback; never turn that late observation into a wake.
  await assertCurrentWatch(deps, bot.thread.id, previous.checkpointGeneration);
  return reduceRostWatch(previous, value);
}

export function assertRostWatchTriggers(
  watch: unknown,
  input: {
    crons: string[];
    webhookEnabled?: boolean;
    githubEnabled?: boolean;
    messageProvider?: string | null;
  },
) {
  if (
    watch &&
    (!input.crons.length ||
      input.crons.includes("@once") ||
      input.webhookEnabled ||
      input.githubEnabled ||
      input.messageProvider)
  )
    throw new Error("Rost watches require recurring timer-only triggers");
}
