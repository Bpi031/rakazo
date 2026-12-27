import type { PrismaClient } from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import { reduceRostWatch } from "../rost-job-watch.js";
import {
  claimChatRerun,
  delegatedDuration,
  isRerun,
  measuredTimes,
  needsTimedRunCheck,
  requestedMinutes,
  runHints,
  setRerunDefault,
} from "./solve-memory.js";

const scope = {
  spaceId: "s",
  userId: "u",
  botId: "b",
  computerId: "c",
  threadId: "t",
  branchId: "br",
  checkpointGeneration: 0,
};
const review = {
  id: "a".repeat(64),
  digest: "b".repeat(64),
  runId: "author",
  status: "approved",
  ...scope,
};
const run = {
  ...scope,
  id: "run",
  createdAt: new Date(5),
  trigger: "user",
  sourceMessageId: "m",
  routineId: null,
  retryOfRunId: null as string | null,
};
const candidate = { compilerSha256: "c".repeat(64), sourceSha256: "d".repeat(64) };
const watch = {
  schema: "rost/job-watch/v1",
  computerId: "c",
  checkpointGeneration: 0,
  binding: "e".repeat(64),
  out: "job",
  checks: 0,
  failures: 0,
  deadlineUtc: 2000,
};
const observation = {
  binding: watch.binding,
  deadlineUtc: 2000,
  status: "completed",
  outcome: "candidate_needs_validation",
  timing: {
    compiler: candidate.compilerSha256,
    source: candidate.sourceSha256,
    elapsedSeconds: 60.38,
    requestedSeconds: 3600,
  },
};
afterEach(() => vi.unstubAllEnvs());
it("bounds agent choices without rewriting the manager's time or expanding consent", () => {
  const grant = { preferredSeconds: 1800, maximumSeconds: 3600 };
  vi.stubEnv("ROST_MAX_RUN_MINUTES", "60");
  expect(delegatedDuration({ mode: "adaptive", seconds: 300 }, grant)).toEqual({
    status: "ready",
    seconds: 300,
    durationSource: "agent_choice",
  });
  expect(delegatedDuration({ mode: "adaptive", seconds: 2700 }, grant)).toMatchObject({
    seconds: 1800,
  });
  expect(delegatedDuration({ mode: "explicit", seconds: 2700 }, grant)).toEqual({
    status: "ready",
    seconds: 2700,
    durationSource: "explicit_request",
  });
  expect(delegatedDuration({ mode: "usual" }, grant)).toMatchObject({
    seconds: 1800,
    durationSource: "manager_default",
  });
  vi.stubEnv("ROST_MAX_RUN_MINUTES", "10");
  expect(delegatedDuration({ mode: "adaptive", seconds: 2700 }, grant)).toMatchObject({
    seconds: 600,
  });
  expect(delegatedDuration({ mode: "explicit", seconds: 2700 }, grant).status).toBe(
    "outside_limit",
  );
  expect(delegatedDuration({ mode: "usual" }, grant).status).toBe("outside_limit");
  vi.stubEnv("ROST_MAX_RUN_MINUTES", "bad");
  expect(delegatedDuration({ mode: "adaptive", seconds: 300 }, grant).status).toBe("outside_limit");
});

it("rechecks a timed setup retry without treating an answer or takeover as a fresh launch", () => {
  const retry = {
    trigger: "follow_up",
    clientNonce: "roster-timed:fixture",
    status: "queued",
    startedAt: new Date(),
    checkpoint: null,
    firstResponseAt: null,
  };
  expect(needsTimedRunCheck(retry)).toBe(true);
  expect(needsTimedRunCheck({ ...retry, startedAt: null })).toBe(true);
  expect(needsTimedRunCheck({ ...retry, checkpoint: "takeover" })).toBe(false);
  expect(needsTimedRunCheck({ ...retry, checkpoint: "protected-input-answered:1" })).toBe(false);
  expect(needsTimedRunCheck({ ...retry, status: "waiting_input" })).toBe(false);
  expect(needsTimedRunCheck({ ...retry, firstResponseAt: new Date() })).toBe(false);
  expect(needsTimedRunCheck({ ...retry, clientNonce: "send:m" })).toBe(false);
});
it("understands a single positive manager duration, never negations, ranges, or unrelated quantities", () => {
  expect(requestedMinutes("Run the approved roster for up to 60 minutes.")).toBe(60);
  expect(requestedMinutes("Rerun for 2 hours this time")).toBe(120);
  expect(requestedMinutes("run 300s")).toBe(5);
  for (const text of [
    "do not run 60 min",
    "run 10-60 min",
    "run 1h and run 2h",
    "run 30s",
    "run 25 hours",
    "allow 2 calls",
    "run 0 hours",
    "he said rerun 5 min",
  ])
    expect(requestedMinutes(text)).toBeUndefined();
  expect(isRerun("Rerun.")).toBe(true);
  expect(isRerun("再跑一次")).toBe(true);
  for (const text of [
    "can we rerun?",
    "rerun with different rules",
    "do not rerun",
    "rerun 4 hours",
  ])
    expect(isRerun(text)).toBe(false);
});
it.each([
  "Rerun January and give me the updated files.",
  "Rerun January for 10 minutes this time.",
  "\u8acb\u91cd\u8dd1\u4e00\u6708\u7684\u66f4\u8868\uff0c\u4e26\u628a\u66f4\u65b0\u7684\u4e09\u500b\u6a94\u6848\u7d66\u6211\u3002",
])("cannot grant a natural-language rerun via the legacy shortcut: %s", (request) => {
  expect(isRerun(request)).toBe(false);
  expect(requestedMinutes(request)).toBeUndefined();
});
it("measures only unique, completed watches for the same source and compiler", () => {
  const good = reduceRostWatch(watch, observation);
  const bad = reduceRostWatch(watch, { ...observation, binding: "b".repeat(64) });
  expect(bad.timing).toBeUndefined();
  expect(reduceRostWatch(watch, { ...observation, status: "stopped" }).timing).toBeUndefined();
  const rows = [
    good,
    good,
    bad,
    { ...good, binding: "f".repeat(64), timing: { ...observation.timing, elapsedSeconds: 20 } },
    {
      ...good,
      binding: "a".repeat(64),
      timing: { ...observation.timing, compiler: "a".repeat(64) },
    },
    { ...good, binding: "b".repeat(64), timing: { ...observation.timing, source: "a".repeat(64) } },
  ].map((jobWatch) => ({ jobWatch }));
  expect(measuredTimes(rows, candidate)).toEqual({
    lastElapsedSeconds: 60.38,
    medianSeconds: 40.19,
    sampleCount: 2,
  });
  expect(measuredTimes([{ jobWatch: {} }], candidate)).toBeUndefined();
});
function fixture() {
  const prefs = new Map<string, unknown>(),
    claims = new Set<string>();
  const original = {
    id: "m",
    runId: run.id,
    authorUserId: run.userId,
    replyToMessageId: null,
    createdAt: run.createdAt,
    blocks: [{ kind: "text", text: "rerun" }],
  };
  const msg = vi.fn(async () => original);
  const latest = { id: review.id, digest: review.digest, status: "approved" };
  const watchLookup = vi.fn(async (): Promise<unknown> => null);
  const competingRun = vi.fn(async (): Promise<unknown> => null);
  const tx = {
    $executeRaw: vi.fn(),
    message: { findFirst: msg },
    routine: { findFirst: watchLookup, findMany: async () => [] },
    run: {
      findFirst: async ({ where }: { where: { id?: unknown; trigger?: string } }) => {
        if (where.trigger === "follow_up")
          return {
            clientNonce: "roster-timed:" + review.id + ":" + review.digest + ":15:nonce",
          };
        if (where.id === run.id) return { id: run.id };
        if (where.id !== review.runId) return competingRun();
        return {
          ...run,
          thread: { activeBranchId: "br", checkpointGeneration: 0 },
        };
      },
    },
    agentWorkbenchRecord: {
      findFirst: async ({ where }: { where: { id?: string; kind?: string } }) =>
        where.id ? prefs.get(where.id) : where.kind === "policy_owner_review" ? latest : null,
      upsert: async ({ create }: { create: { id: string } }) =>
        prefs.set(create.id, { ...create, updatedAt: new Date(1) }),
      deleteMany: async ({ where }: { where: { id: string } }) => prefs.delete(where.id),
      createMany: vi.fn(async ({ data }: { data: { id: string }[] }) => {
        const count = claims.has(data[0]!.id) ? 0 : 1;
        claims.add(data[0]!.id);
        return { count };
      }),
    },
  };
  const db = {
    ...tx,
    $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
  } as unknown as PrismaClient;
  return { db, msg, original, latest, watchLookup, claims, competingRun };
}
it("only suggests the current request on a pending review", async () => {
  const { db, msg, original } = fixture();
  msg.mockResolvedValueOnce({
    ...original,
    blocks: [{ kind: "text", text: "run the approved roster for up to 60 minutes." }],
  });
  expect(await runHints(db, { ...review, status: "pending" }, "c", candidate)).toMatchObject({
    requestedMinutes: 60,
    lastMinutes: 15,
  });
});
it("reports requested minutes, not the saved permission, to the agent on this branch", async () => {
  const { db } = fixture();
  await setRerunDefault(db, scope, review, 60);
  const hints = await runHints(db, review, "c", candidate, run);
  expect(hints?.lastMinutes).toBe(15);
  expect(hints?.defaultMinutes).toBeUndefined();
  expect(await runHints(db, review, "c", candidate, { ...run, branchId: "other" })).toBeUndefined();
});
it("never treats history as permission, permits one fresh explicit rerun and supports revocation", async () => {
  const { db, claims } = fixture();
  const check = vi.fn(async () => true);
  const apply = (next: typeof run) => claimChatRerun(db, next, "c", check);
  expect(await apply(run)).toBeUndefined();
  await setRerunDefault(db, scope, review, 60);
  for (const change of [
    { trigger: "routine" },
    { retryOfRunId: "previous-failed-turn" },
    { trigger: "follow_up" },
    { botId: "other" },
    { userId: "other" },
    { spaceId: "other" },
    { checkpointGeneration: 1 },
    { branchId: "other" },
    { createdAt: new Date(0) },
  ])
    expect(await apply({ ...run, ...change })).toBeUndefined();
  expect(check).not.toHaveBeenCalled();
  expect(await apply(run)).toEqual({ reviewId: review.id, minutes: 60 });
  expect(await apply(run)).toBeUndefined();
  expect(claims.size).toBe(1);
  await setRerunDefault(db, scope, review, null);
  expect(await apply({ ...run, sourceMessageId: "next" })).toBeUndefined();
});
it("refuses a stale review, busy job, missing manager message or lowered ceiling", async () => {
  const { db, latest, msg, original, watchLookup, claims, competingRun } = fixture();
  const check = vi.fn(async () => true);
  await setRerunDefault(db, scope, review, 60);
  const apply = () => claimChatRerun(db, run, "c", check);
  check.mockResolvedValueOnce(false);
  expect(await apply()).toBeUndefined();
  watchLookup.mockResolvedValueOnce({ id: "other" });
  expect(await apply()).toBeUndefined();
  competingRun.mockResolvedValueOnce({ id: "queued" });
  expect(await apply()).toBeUndefined();
  msg.mockResolvedValueOnce({ ...original, blocks: [] });
  expect(await apply()).toBeUndefined();
  msg.mockResolvedValueOnce({ ...original, id: "newer" });
  expect(await apply()).toBeUndefined();
  msg.mockResolvedValueOnce({ ...original, createdAt: new Date(0) });
  expect(await apply()).toBeUndefined();
  latest.status = "pending";
  expect(await apply()).toBeUndefined();
  await expect(setRerunDefault(db, scope, review, 10)).rejects.toThrow("no longer current");
  latest.status = "approved";
  vi.stubEnv("ROST_MAX_RUN_MINUTES", "10");
  expect(await apply()).toBeUndefined();
  expect(await runHints(db, review, "c", candidate)).toMatchObject({ defaultMinutes: 60 });
  await setRerunDefault(db, scope, review, null);
  vi.stubEnv("ROST_MAX_RUN_MINUTES", "60");
  expect(await apply()).toBeUndefined();
  expect(claims.size).toBe(0);
});
it("drops the request if a manager revokes the default during live checks", async () => {
  const { db, claims } = fixture();
  await setRerunDefault(db, scope, review, 60);
  const grant = await claimChatRerun(db, run, "c", async () => {
    await setRerunDefault(db, scope, review, null);
    return true;
  });
  expect(grant).toBeUndefined();
  expect(claims.size).toBe(0);
});
