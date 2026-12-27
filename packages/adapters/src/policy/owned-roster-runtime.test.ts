import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { composeRosterHosts } from "./installed-roster-hosts.js";
import type { InstalledRosterHost } from "./owned-roster-runtime.js";
import {
  getOwnedRosterRuntime,
  installRosterHosts,
  registerQualifiedRosterHosts,
} from "./owned-roster-runtime.js";

const db = {} as PrismaClient;
const owner = { spaceId: "space", userId: "user", botId: "roster" };
const computerId = "dedicated";
const review = { ...owner, computerId, reviewDigest: "b".repeat(64) };
const out = "rost-reviewed-jobs/" + "a".repeat(64);
function fixture(admission: InstalledRosterHost["admission"] = "enabled") {
  const execute = vi.fn();
  const sandbox = { execute } as unknown as SandboxProvider;
  const executeOwned = vi.fn<InstalledRosterHost["host"]["executeOwned"]>(() => {
    throw new Error("The readiness check must not execute a command");
  });
  const prepare = vi.fn(async () => out + "/exports/call-list.xlsx");
  const profile: InstalledRosterHost = {
    owner,
    admission,
    host: {
      computerId,
      launcherSha256: "c".repeat(64),
      engineSha256: "d".repeat(64),
      executeOwned,
    },
    draftProfiles: [
      {
        profile: "ordinary_native",
        reviewDigest: review.reviewDigest,
        verifierSha256: "e".repeat(64),
        decoders: {
          assignment_draft: { file: "wards.py", sha256: "1".repeat(64) },
          call_list_draft: { file: "calls.py", sha256: "2".repeat(64) },
          roster_document: { file: "roster.py", sha256: "3".repeat(64) },
        },
      },
    ],
    prepareDraft: Object.assign(prepare, { supportsReview: () => true }),
  };
  return { sandbox, execute, executeOwned, prepare, profile };
}

it("requires a registered host, exact scope, installed review and managed Codex", async () => {
  const f = fixture();
  expect(getOwnedRosterRuntime(db, f.sandbox, "codex")).toBeUndefined();
  registerQualifiedRosterHosts(f.sandbox, [f.profile]);
  expect(getOwnedRosterRuntime(db, { ...f.sandbox }, "codex")).toBeUndefined();
  const codex = getOwnedRosterRuntime(db, f.sandbox, "codex")!;
  expect(codex.supportsRerun(review)).toBe(true);
  expect(codex.executor.rosterReruns(review)).toBeDefined();
  for (const change of [
    { spaceId: "other" },
    { userId: "other" },
    { botId: "other" },
    { computerId: "other" },
  ]) {
    expect(codex.supportsRerun({ ...review, ...change })).toBe(false);
    expect(codex.executor.rosterReruns({ ...review, ...change })).toBeUndefined();
  }
  expect(codex.supportsRerun({ ...review, reviewDigest: "f".repeat(64) })).toBe(false);
  const pi = getOwnedRosterRuntime(db, f.sandbox, "pi")!;
  expect(pi.supportsRerun(review)).toBe(false);
  expect(pi.executor.rosterReruns(review)).toBeUndefined();
  expect(pi.ownsBoundary({ ...review, userId: "new-manager" })).toBe(true);
  expect(pi.observeFor(review)).toBeDefined();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.executeOwned).not.toHaveBeenCalled();
});

it("drains new runs without dropping the owned observer or verified delivery", async () => {
  const f = fixture("drain");
  registerQualifiedRosterHosts(f.sandbox, [f.profile]);
  const draining = getOwnedRosterRuntime(db, f.sandbox, "codex")!;
  expect(draining.executor.rosterReruns(review)).toBeUndefined();
  expect(draining.supportsRerun(review)).toBe(false);
  expect(draining.supportsDelivery(review)).toBe(true);
  expect(draining.observeFor(review)).toBeDefined();
  const draft = {
    ...review,
    out,
    kind: "call_list_draft" as const,
    binding: "c".repeat(64),
    caseMonth: "2027-01",
    solutionSha256: "d".repeat(64),
  };
  const context = {
    ...owner,
    operationId: "fixture",
    traceId: "fixture",
    signal: AbortSignal.timeout(1000),
  };
  expect(
    await draining.executor.prepareRosterDraft(draft, { ...context, spaceId: "other" }),
  ).toBeUndefined();
  expect(await draining.executor.prepareRosterDraft(draft, context)).toBe(
    out + "/exports/call-list.xlsx",
  );
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.executeOwned).not.toHaveBeenCalled();
});

it("composes the same qualified profiles at API and worker startup and never uses ordinary execute", () => {
  const { profile, executeOwned } = fixture();
  const { launcherSha256, engineSha256 } = profile.host;
  const draft = profile.draftProfiles[0]!;
  const renderers = {
    assignment_draft: { file: "assignment.py", sha256: "4".repeat(64) },
    call_list_draft: { file: "calls.py", sha256: "5".repeat(64) },
    roster_document: { file: "document.py", sha256: "6".repeat(64) },
  };
  const spec = {
    schema: "rakazo/installed-roster-hosts/v1",
    runnerSha256: "7".repeat(64),
    hosts: [
      {
        owner,
        computerId,
        launcherSha256,
        engineSha256,
        admission: "enabled",
        draftProfiles: [{ ...draft, renderers }],
      },
    ],
  };
  const bind = vi.fn(() => executeOwned);
  const check = vi.fn();
  for (const f of [fixture(), fixture()]) {
    const load = vi.fn(() => composeRosterHosts(spec, check, bind));
    installRosterHosts(f.sandbox, load);
    installRosterHosts(f.sandbox, load);
    const installed = getOwnedRosterRuntime(db, f.sandbox, "codex")!;
    expect(installed.supportsRerun(review)).toBe(true);
    expect(installed.supportsRerun({ ...review, reviewDigest: "8".repeat(64) })).toBe(false);
    expect(load).toHaveBeenCalledOnce();
    expect(f.execute).not.toHaveBeenCalled();
  }
  expect(check).toHaveBeenCalledWith(spec.runnerSha256);
  expect(bind).toHaveBeenCalledWith(spec.runnerSha256, computerId);
  expect(() =>
    composeRosterHosts(
      spec,
      () => {
        throw new Error("runner mismatch");
      },
      bind,
    ),
  ).toThrow("runner mismatch");
  expect(bind).toHaveBeenCalledTimes(2);
  renderers.roster_document.sha256 = draft.decoders.roster_document.sha256;
  expect(() => composeRosterHosts(spec, check, bind)).toThrow("separate installed assets");
  expect(executeOwned).not.toHaveBeenCalled();
});

it("refuses to share a dedicated roster host across two bots", () => {
  const f = fixture();
  registerQualifiedRosterHosts(f.sandbox, [
    f.profile,
    { ...f.profile, owner: { ...owner, botId: "other" } },
  ]);
  expect(() => getOwnedRosterRuntime(db, f.sandbox, "codex")).toThrow("cannot be shared");
});
