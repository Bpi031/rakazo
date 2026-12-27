import type { Prisma, Run } from "@rakazo/db";
import { z } from "zod";
import { teamDigest } from "../teams/team-policy.js";
import { reviewedRuleFingerprint } from "./rule-delta.js";

export const ruleTaskKind = "roster_rule_task";
export const ruleRevisionLimit = 24;
export const ruleMonth = z.string().regex(/^20\d\d-(?:0[1-9]|1[0-2])$/);
export const reviewId = z.string().regex(/^[a-f0-9]{64}$/);
export const ruleIds = z
  .array(z.string().regex(/^[A-Za-z_]\w{0,127}$/))
  .min(1)
  .max(128)
  .refine((ids) => new Set(ids).size === ids.length);
export const ruleTarget = z.enum(["monthly_roster", "ward_allocation", "export", "unspecified"]);
export const taskStatus = [
  "requested",
  "recorded",
  "scheduled",
  "draft",
  "checked",
  "approved",
] as const;
const taskEvidence = z.strictObject({
  review: reviewId,
  month: ruleMonth,
  ruleIds,
  fingerprint: reviewId,
});
export const taskPayload = z
  .strictObject({
    branch: z.string(),
    messageId: z.string(),
    review: reviewId.nullable(),
    target: ruleTarget.optional(),
    from: ruleMonth.optional(),
    through: ruleMonth.optional(),
    waitingInputs: z.boolean().optional(),
    revisions: z.array(z.string()).max(ruleRevisionLimit).optional(),
    evidence: taskEvidence.optional(),
    earlierEvidence: z.array(taskEvidence).max(35).optional(),
  })
  .refine((task) => !task.through || (task.from && task.through >= task.from));
export type RuleTaskPayload = z.infer<typeof taskPayload>;
type TaskRun = Pick<
  Run,
  "spaceId" | "userId" | "botId" | "branchId" | "threadId" | "checkpointGeneration"
>;

export function ruleTaskScope(run: TaskRun) {
  return {
    kind: ruleTaskKind,
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
  };
}

export function ruleTaskBranch(run: TaskRun) {
  return teamDigest({
    thread: run.threadId,
    branch: run.branchId,
    generation: run.checkpointGeneration,
  });
}

export function ruleTaskId(run: TaskRun, messageId: string) {
  return teamDigest({
    ...ruleTaskScope(run),
    branch: ruleTaskBranch(run),
    messageId,
  });
}

export function appliesTo(task: Pick<RuleTaskPayload, "from" | "through">, month: string) {
  return (!task.from || month >= task.from) && (!task.through || month <= task.through);
}

type RuleTaskStore = Pick<Prisma.TransactionClient, "agentWorkbenchRecord">;

export async function readRuleTasks(prisma: RuleTaskStore, run: TaskRun, replayMessageId?: string) {
  const branch = ruleTaskBranch(run);
  const rows = await prisma.agentWorkbenchRecord.findMany({
    where: {
      ...ruleTaskScope(run),
      // A replay must distinguish a withdrawn request from a message never seen before.
      ...(replayMessageId
        ? {
            OR: [
              { id: ruleTaskId(run, replayMessageId) },
              { payload: { path: ["revisions"], array_contains: [replayMessageId] } },
            ],
          }
        : { status: { in: [...taskStatus] } }),
      payload: { path: ["branch"], equals: branch },
    },
    select: { id: true, status: true, payload: true, digest: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 129,
  });
  const tasks = rows.flatMap((row) => {
    const parsed = taskPayload.safeParse(row.payload);
    const status = z.enum([...taskStatus, "withdrawn"]).safeParse(row.status);
    if (
      !parsed.success ||
      !status.success ||
      (status.data === "withdrawn" && !replayMessageId) ||
      parsed.data.branch !== branch ||
      row.id !== ruleTaskId(run, parsed.data.messageId) ||
      row.digest !== teamDigest(row.payload)
    )
      return [];
    // The effective status can change on read after rejection. Writes must
    // still compare against the exact stored status as well as the digest.
    return [{ ...row, storedStatus: status.data, status: status.data, payload: parsed.data }];
  });
  // A link can outlive its review. Recheck all referenced months in one
  // lookup. Missing, expired and rejected reviews cannot clear a task.
  const refs = new Set<string>();
  for (const { payload } of tasks) {
    if (payload.review) refs.add(payload.review);
    if (payload.evidence) refs.add(payload.evidence.review);
    for (const proof of payload.earlierEvidence ?? []) refs.add(proof.review);
  }
  if (refs.size) {
    const usable = new Set(
      (
        await prisma.agentWorkbenchRecord.findMany({
          where: {
            ...ruleTaskScope(run),
            kind: "policy_owner_review",
            OR: [
              { status: { in: ["pending", "approved", "checked"] }, expiresAt: { gt: new Date() } },
              { status: { in: ["approved", "checked"] }, expiresAt: null },
            ],
            id: { in: [...refs] },
          },
          select: { id: true },
        })
      ).map((row) => row.id),
    );
    for (const task of tasks) {
      if (task.status === "withdrawn") continue;
      const { payload } = task;
      if (payload.earlierEvidence)
        payload.earlierEvidence = payload.earlierEvidence.filter(
          (proof) => usable.has(proof.review) && proof.month !== payload.evidence?.month,
        );
      if (
        (payload.review && !usable.has(payload.review)) ||
        // Older writers could keep a superseded proof on a draft. A live
        // review by itself cannot close a new or differently linked task.
        (payload.evidence &&
          (payload.review !== payload.evidence.review ||
            (task.status !== "checked" && task.status !== "approved")))
      ) {
        payload.review = null;
        delete payload.evidence;
        task.status = "draft";
      }
    }
  }
  return {
    tasks,
    incomplete: rows.length !== tasks.length || rows.length > 128,
  };
}

export function hasMonthlyTasks(tasks: Awaited<ReturnType<typeof readRuleTasks>>) {
  return tasks.incomplete || tasks.tasks.some(({ payload }) => affectsMonthlyRoster(payload));
}

function affectsMonthlyRoster(task: Pick<RuleTaskPayload, "target">) {
  return task.target !== "ward_allocation" && task.target !== "export";
}

export function taskEvidenceFor(task: RuleTaskPayload, month: string) {
  return task.evidence?.month === month
    ? task.evidence
    : task.earlierEvidence?.find((evidence) => evidence.month === month);
}

export function statusForMonth(
  {
    status,
    payload,
  }: { status: (typeof taskStatus)[number] | "withdrawn"; payload: RuleTaskPayload },
  month?: string,
) {
  if (!month || payload.target !== "monthly_roster" || payload.evidence?.month === month)
    return status;
  // A prior link records a check for that month, not the latest month's approval.
  if (taskEvidenceFor(payload, month)) return "checked";
  return status === "approved" || status === "checked" ? "draft" : status;
}

// Match a same-month receipt to the exact review or to unchanged executable
// rules and context in a later independently checked revision.
export async function ruleTasksBlockRun(
  prisma: RuleTaskStore,
  run: TaskRun,
  month: string | undefined,
  id: string,
  reviewedCandidate?: unknown,
) {
  const { tasks, incomplete } = await readRuleTasks(prisma, run);
  return (
    incomplete ||
    tasks.some(({ payload }) => {
      if (!affectsMonthlyRoster(payload)) return false;
      if (!month) return true;
      if (!appliesTo(payload, month)) return false;
      const proof = taskEvidenceFor(payload, month);
      return (
        !proof ||
        (proof.review !== id &&
          proof.fingerprint !== reviewedRuleFingerprint(reviewedCandidate, proof.ruleIds))
      );
    })
  );
}

const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
export function explicitlyNamedMonths(text: string) {
  const distinct = new Set<string>();
  const tokens = text.matchAll(
    /\b(20\d\d-(?:0[1-9]|1[0-2]))\b|\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(20\d\d)\b/giu,
  );
  for (const [, iso, name, year] of tokens) {
    const month = months.findIndex((value) => value.startsWith(name?.toLowerCase() ?? "-")) + 1;
    distinct.add(iso ?? `${year}-${String(month).padStart(2, "0")}`);
  }
  return [...distinct];
}
