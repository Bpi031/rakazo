import { afterEach, expect, it, vi } from "vitest";
import type { PrismaClient } from "@rakazo/db";
import { readRostBackgroundActivity } from "./rost-job-watch.js";

vi.mock("./team-storage.js", () => ({ memberScope: vi.fn() }));
vi.mock("./computer-support.js", () => ({ toComputerRef: vi.fn() }));

const scope = { userId: "owner", spaceId: "space", botId: "bot" };
const now = Date.parse("2026-11-22T00:00:00Z");
const watch = {
  schema: "rost/job-watch/v1", out: "private/job", computerId: "computer",
  binding: "f".repeat(64), deadlineUtc: now / 1000 + 600, checks: 2, failures: 0,
  lastCheckedAt: new Date(now - 60_000).toISOString(), lastStatus: "running",
};
function fixture(...rows: unknown[]) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const findMany = vi.fn(async () => rows.map((jobWatch) => ({ jobWatch })));
  const prisma = { routine: { findMany } } as unknown as PrismaClient;
  return { findMany, load: () => readRostBackgroundActivity(prisma, scope, "thread", "computer") };
}
afterEach(() => vi.restoreAllMocks());

it("reads only an active watch in the owned bot, space and thread, and returns only a public phase", async () => {
  const f = fixture(watch);
  expect(await f.load()).toStrictEqual({ phase: "running" });
  expect(f.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { ...scope, threadId: "thread", active: true, nextRunAt: { not: null },
      jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" } },
    select: { jobWatch: true }, take: 20,
  }));
});

it("distinguishes stopping and reports running when another watched job is still active", async () => {
  const stopping = { ...watch, lastStatus: "stopping" };
  expect(await fixture(stopping).load()).toStrictEqual({ phase: "stopping" });
  expect(await fixture(stopping, { ...watch, lastStatus: "checking" }).load()).toStrictEqual({ phase: "running" });
});

it.each([
  {},
  { ...watch, computerId: "replaced" },
  { ...watch, lastCheckedAt: undefined },
  { ...watch, lastCheckedAt: new Date(now - 151_000).toISOString() },
  { ...watch, lastCheckedAt: new Date(now + 1).toISOString() },
  { ...watch, deadlineUtc: now / 1000 - 181 },
  { ...watch, lastStatus: "completed" },
  { ...watch, lastStatus: "failed" },
  { ...watch, lastStatus: "stopped" },
  { ...watch, lastStatus: "observation_unavailable", failures: 1 },
  { ...watch, lastStatus: "recovery_required" },
  { ...watch, wakeReason: "required_decision" },
])("does not report an unconfirmed active phase (case %#)", async (row) => {
  expect(await fixture(row).load()).toStrictEqual({ phase: null });
});
