import { afterEach, expect, it, vi } from "vitest";
import * as jobs from "../rost-job-watch.js";
import { checkedJobEvidence, jobEvidence } from "./verified-job.js";

const scope = { spaceId: "space", userId: "owner", botId: "bot" };
const run = {
  ...scope,
  threadId: "thread",
  checkpointGeneration: 3,
  routineId: "watch",
} as Parameters<typeof jobEvidence>[1];
const watch = {
  schema: "rost/job-watch/v1",
  out: "case/job",
  computerId: "computer",
  checkpointGeneration: 3,
  binding: "a".repeat(64),
  deadlineUtc: 500,
};
const policy = {
  policy: "workspace/case/v2.rost",
  workingDirectory: "workspace/case",
  sourceSha256: "b".repeat(64),
  compilerSha256: "c".repeat(64),
  inputs: [{ path: "workspace/case/staff.json", sha256: "d".repeat(64) }],
  dependencies: [],
};
const observed = {
  ...watch,
  threadId: "thread",
  status: "completed",
  outcome: "candidate_needs_validation",
  revisionEvidence: "validated",
} as const;

function fixture(jobWatch: typeof watch | null) {
  const findFirst = vi.fn().mockResolvedValue({ id: "watch", jobWatch });
  const deps = { prisma: { routine: { findFirst } }, sandbox: {} } as unknown as Parameters<
    typeof jobEvidence
  >[0];
  const observe = vi.spyOn(jobs, "observeRostJob").mockResolvedValue(observed);
  const verify = () => jobEvidence(deps, run, watch.out, watch.computerId, policy);
  return { findFirst, observe, verify };
}
afterEach(() => {
  vi.restoreAllMocks();
});

it("checks the exact owned job and passes the reviewed inputs, not a model-supplied verdict", async () => {
  const { findFirst, observe, verify } = fixture(watch);
  expect(await verify()).toBe("validated");
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ ...scope, threadId: "thread", id: "watch" }),
    }),
  );
  expect(observe).toHaveBeenCalledWith(
    expect.anything(),
    scope,
    watch.out,
    expect.objectContaining({
      policy: policy.policy,
      source: policy.sourceSha256,
      compiler: policy.compilerSha256,
      inputs: policy.inputs,
      binding: watch.binding,
    }),
  );
});
it("does not open a job without its current watch and computer", async () => {
  const { findFirst, observe, verify } = fixture(null);
  for (const jobWatch of [
    null,
    { ...watch, computerId: "other" },
    { ...watch, checkpointGeneration: 4 },
    { ...watch, out: "other" },
  ]) {
    findFirst.mockResolvedValue({ id: "watch", jobWatch });
    expect(await verify()).toBeUndefined();
  }
  expect(observe).not.toHaveBeenCalled();
});
it("does not report validation across a restore, reassignment or changed binding", async () => {
  const { observe, verify } = fixture(watch);
  for (const diff of [
    { threadId: "other" },
    { checkpointGeneration: 4 },
    { computerId: "other" },
    { binding: "d".repeat(64) },
    { deadlineUtc: 501 },
    { status: "failed" as const },
    { status: "running" as const },
    { outcome: "proven_infeasible" as const },
    { observedStatus: "recovery_required" as const },
  ]) {
    observe.mockResolvedValue({ ...observed, ...diff });
    expect(await verify()).toBeUndefined();
  }
});

it("keeps the independently observed candidate digest on the host-only evidence path", async () => {
  const { observe } = fixture(watch);
  const findFirst = vi.fn().mockResolvedValue({ id: "watch", jobWatch: watch });
  const deps = { prisma: { routine: { findFirst } }, sandbox: {} } as unknown as Parameters<
    typeof jobEvidence
  >[0];
  observe.mockResolvedValue({ ...observed, solutionSha256: "e".repeat(64) });
  expect(await checkedJobEvidence(deps, run, watch.out, watch.computerId, policy)).toMatchObject({
    revisionEvidence: "validated",
    solutionSha256: "e".repeat(64),
  });
  expect(await jobEvidence(deps, run, watch.out, watch.computerId, policy)).toBe("validated");
});
