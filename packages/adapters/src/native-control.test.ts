import { protectedInputAnswerCheckpoint } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { NativeControl, NativeSessionBusyError } from "./native-control.js";

type ActorFixture = Awaited<ReturnType<NativeControl["actor"]>>;
type Row = {
  status: string;
  payload: {
    fingerprint: string;
    action?: string;
    threadId?: string;
    turnId?: string;
    paused?: boolean;
    leaseFence?: number;
  };
  runId?: string;
};
const view = { enabled: true, records: [], policyApprovalGranted: false, solveStarted: false };
const attempt = (runId: string, leaseFence = 1) => ({
  runId,
  leaseOwner: `worker-${leaseFence}`,
  leaseFence,
});

function fixture() {
  let generation = 0;
  let row: Row | null = null;
  let threadId = "private-thread";
  let priorStatus = "completed";
  let liveFence = 1;
  let liveWorker: string | null = "worker-1";
  let liveStatus = "running";
  const actor = { userId: "owner", spaceId: "space" };
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    thread: {
      findFirstOrThrow: vi.fn(async () => ({
        historyCompactionGeneration: generation,
        activeBranchId: null as string | null,
        checkpointGeneration: 0,
        checkpointBlocked: false,
      })),
    },
    message: {
      findFirst: vi.fn(async ({ select }: { select: { seq?: boolean } }) =>
        select.seq ? { seq: 1 } : null,
      ),
    },
    run: {
      findUniqueOrThrow: vi.fn(
        async ({ where, select }: { where: { id: string }; select?: unknown }) => ({
          id: where.id,
          status: select ? liveStatus : priorStatus,
        }),
      ),
      updateMany: vi.fn(
        async ({
          where,
        }: {
          where: {
            leaseFence: number;
            leaseOwner?: string;
            status?: string;
            OR?: [{ leaseOwner: string }, { leaseOwner: null; status: { not: string } }];
          };
        }) => ({
          count: Number(
            where.leaseFence === liveFence &&
              (where.OR
                ? liveWorker === where.OR[0].leaseOwner ||
                  (liveWorker === null && liveStatus !== "running")
                : liveWorker === where.leaseOwner && liveStatus === where.status),
          ),
        }),
      ),
    },
    agentWorkbenchRecord: {
      findUnique: vi.fn(async () => row),
      findUniqueOrThrow: vi.fn(async () => {
        if (!row) throw new Error("Expected session reservation");
        return row;
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { runId?: string; status?: string };
          data: Partial<Row>;
        }) => {
          if (!row || where.runId !== row.runId || where.status !== row.status) return { count: 0 };
          row = { ...row, ...data };
          return { count: 1 };
        },
      ),
      upsert: vi.fn(async ({ create, update }: { create: Row; update: Partial<Row> }) => {
        row = row ? { ...row, ...update } : create;
        return row;
      }),
    },
  };
  const service = new NativeControl({
    $transaction: <T>(fn: (db: typeof tx) => Promise<T>) => fn(tx),
    run: {
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
        ...actor,
        id: where.id,
        botId: "bot",
        status: liveStatus,
        threadId,
        leaseFence: liveFence,
        leaseOwner: liveWorker,
      }),
    },
    agentWorkbenchRecord: tx.agentWorkbenchRecord,
    spaceMember: {
      findUnique: async () => ({ organizationId: "team", member: { role: "owner" } }),
    },
    teamMemberControl: { findUnique: async () => null },
    bot: { findFirstOrThrow: async () => ({ id: "bot", computer: null }) },
    artifact: { findMany: async () => [] },
  } as unknown as PrismaClient);
  vi.spyOn(service, "view").mockResolvedValue({
    ...view,
    preferences: { mode: "execute", persistence: true, action: "none", revision: 0 },
  });
  return {
    service,
    tx,
    preferences(mode: "execute" | "plan", action: "none" | "review" | "fork" = "none") {
      vi.mocked(service.view).mockResolvedValue({
        ...view,
        preferences: { mode, action, persistence: true, revision: 1 },
      });
    },
    complete() {
      if (!row) throw new Error("Expected session reservation");
      row = {
        ...row,
        status: "completed",
        payload: { fingerprint: row.payload.fingerprint, threadId: "native-owned", turnId: "turn" },
      };
    },
    clear() {
      generation++;
    },
    changeThread() {
      threadId = "different-private-thread";
    },
    replaceWorker() {
      liveFence++;
      liveWorker = "worker-2";
    },
    cancel() {
      liveStatus = "cancelled";
      liveWorker = null;
    },
    prior(status: string) {
      priorStatus = status;
    },
    row() {
      return structuredClone(row);
    },
    pause() {
      if (!row) throw new Error("Expected session reservation");
      row = {
        ...row,
        status: "needs_review",
        payload: { ...row.payload, paused: true },
      };
    },
  };
}

it("resumes unchanged owned history but not a cleared chat generation", async () => {
  const f = fixture();
  expect((await f.service.prepare(attempt("first"), "tools-v1")).previous).toBeNull();
  f.complete();
  expect((await f.service.prepare(attempt("second"), "tools-v1")).previous?.threadId).toBe(
    "native-owned",
  );
  f.complete();
  f.clear();
  expect((await f.service.prepare(attempt("after-clear"), "tools-v1")).previous).toBeNull();
  expect(f.tx.thread.findFirstOrThrow).toHaveBeenLastCalledWith({
    where: { id: "private-thread", spaceId: "space", botId: "bot" },
    select: {
      historyCompactionGeneration: true,
      activeBranchId: true,
      checkpointGeneration: true,
      checkpointBlocked: true,
    },
  });
});

it("does not resume the native tool catalog across Plan and Execute changes", async () => {
  const f = fixture();
  await f.service.prepare(attempt("execute-first"), "tools-v1");
  f.complete();
  f.preferences("plan");
  expect((await f.service.prepare(attempt("plan-first"), "tools-v1")).previous).toBeNull();
  f.complete();
  expect((await f.service.prepare(attempt("plan-next"), "tools-v1")).previous?.threadId).toBe(
    "native-owned",
  );
  f.complete();
  f.preferences("execute");
  expect((await f.service.prepare(attempt("execute-next"), "tools-v1")).previous).toBeNull();
});

it("allows a Plan-mode fork to copy owned Execute history without allowing an ordinary resume", async () => {
  const f = fixture();
  await f.service.prepare(attempt("execute-first"), "tools-v1");
  f.complete();
  f.preferences("plan", "fork");
  const fork = await f.service.prepare(attempt("fork"), "tools-v1");
  expect(fork).toMatchObject({
    mode: "plan",
    action: "fork",
    previous: { threadId: "native-owned" },
  });
  await f.service.finish(attempt("fork"), {
    completed: true,
    threadId: "fork-thr",
    turnId: "fork-turn",
  });
  f.preferences("plan");
  expect((await f.service.prepare(attempt("plan-next"), "tools-v1")).previous).toBeNull();
});

it("does not make an advisory review resumable as an execution session", async () => {
  const f = fixture();
  f.preferences("execute", "review");
  await f.service.prepare(attempt("review"), "tools-v1");
  await f.service.finish(attempt("review"), {
    completed: true,
    threadId: "review-thread",
    turnId: "review-turn",
  });
  expect(f.row()).toMatchObject({
    status: "needs_review",
    payload: { completed: false, conversationOnly: true },
  });
  f.preferences("execute");
  expect((await f.service.prepare(attempt("next"), "tools-v1")).previous).toBeNull();
});

it.each(["queued", "leased", "running", "waiting_input", "waiting_takeover"])(
  "defers another %s owner without stealing its session",
  async (status) => {
    const f = fixture();
    await f.service.prepare(attempt("owner"), "tools-v1");
    f.prior(status);
    const before = f.row();
    await expect(f.service.prepare(attempt("routine"), "tools-v1")).rejects.toBeInstanceOf(
      NativeSessionBusyError,
    );
    expect(f.row()).toEqual(before);
    f.complete();
    f.prior("completed");
    expect((await f.service.prepare(attempt("routine"), "tools-v1")).previous?.threadId).toBe(
      "native-owned",
    );
  },
);

it("does not treat a duplicate attempt of the same live run as requeueable contention", async () => {
  const f = fixture();
  await f.service.prepare(attempt("owner"), "tools-v1");
  f.prior("running");
  const before = f.row();
  await expect(f.service.prepare(attempt("owner"), "tools-v1")).rejects.toThrow(
    "Native session already owned",
  );
  expect(f.row()).toEqual(before);
});

it("rejects a late finalization after the same run moves to a newer worker", async () => {
  const f = fixture();
  await f.service.prepare(attempt("owner"), "tools-v1");
  f.replaceWorker();
  const before = f.row();
  await expect(
    f.service.finish(attempt("owner"), {
      completed: true,
      threadId: "older",
      turnId: "stale-turn",
    }),
  ).rejects.toThrow("Native attempt ownership changed");
  expect(f.row()).toEqual(before);
});

it("does not reserve a session if the worker changes while the owned context is loading", async () => {
  const f = fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  const preferences = await f.service.view(
    { userId: "owner", spaceId: "space", email: "", isDeploymentOwner: false },
    "bot",
  );
  vi.mocked(f.service.view).mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return preferences;
  });
  const pending = f.service.prepare(attempt("owner"), "tools-v1");
  await entered.promise;
  f.replaceWorker();
  release.resolve();
  await expect(pending).rejects.toThrow("Native attempt ownership changed");
  expect(f.row()).toBeNull();
});

it("still permits the same run to resume after an answered pause with a newer fence", async () => {
  const f = fixture();
  await f.service.prepare(attempt("owner"), "tools-v1");
  f.prior("running");
  f.pause();
  f.replaceWorker();
  const replacement = attempt("owner", 2);
  expect((await f.service.prepare(replacement, "tools-v1")).currentRunId).toBe("owner");
  const before = f.row();
  await expect(f.service.finish(attempt("owner"), { completed: false })).rejects.toThrow(
    "Native attempt ownership changed",
  );
  await expect(f.service.observe(attempt("owner"), "files", {})).rejects.toThrow(
    "Native attempt ownership changed",
  );
  expect(f.row()).toEqual(before);
  await f.service.finish(replacement, { completed: true, threadId: "current", turnId: "current" });
  expect(f.row()?.status).toBe("completed");
});

it("does not replay an interrupted turn when a replacement is not answering a pause", async () => {
  const f = fixture();
  await f.service.prepare(attempt("owner"), "tools-v1");
  f.prior("running");
  f.replaceWorker();
  const before = f.row();
  await expect(f.service.prepare(attempt("owner", 2), "tools-v1")).rejects.toThrow(
    /^ROST_NATIVE_INTERRUPTED:/,
  );
  expect(f.row()).toEqual(before);
});

it.each([
  [null, false],
  [protectedInputAnswerCheckpoint(0), false],
  [protectedInputAnswerCheckpoint(2), false],
  [protectedInputAnswerCheckpoint(1), true],
] as const)("binds a protected answer (%s) to the replaced fence", async (checkpoint, allowed) => {
  const f = fixture();
  await f.service.prepare(attempt("owner"), "tools-v1");
  f.prior("running");
  f.replaceWorker();
  const before = f.row();
  const prepare = f.service.prepare(attempt("owner", 2), "tools-v1", checkpoint);
  if (!allowed) {
    await expect(prepare).rejects.toThrow(/^ROST_NATIVE_INTERRUPTED:/);
    expect(f.row()).toEqual(before);
    return;
  }
  await expect(prepare).resolves.toMatchObject({ currentRunId: "owner", previous: null });
  expect(f.row()).toMatchObject({ payload: { leaseFence: 2 } });
  await expect(f.service.prepare(attempt("owner", 2), "tools-v1", checkpoint)).rejects.toThrow(
    "Native session already owned",
  );
});

it("allows ownerless cancellation cleanup without marking the session resumable", async () => {
  const f = fixture();
  const current = attempt("owner");
  await f.service.prepare(current, "tools-v1");
  f.cancel();
  await f.service.finish(current, { completed: true, threadId: "discard", turnId: "discard" });
  expect(f.row()).toMatchObject({ status: "needs_review", payload: { completed: false } });
});

it("cannot publish a completion if the attempt loses its lease during file verification", async () => {
  const f = fixture();
  const current = attempt("owner");
  await f.service.prepare(current, "tools-v1");
  const entered = deferred<void>();
  const release = deferred<void>();
  vi.spyOn(f.service, "files").mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return { files: [] };
  });
  const completing = f.service.receipt(current, {
    schema: "rakazo/completion/v1",
    kind: "answer",
    outcome: "complete",
    message: "Answer from the old attempt",
    deliverables: [],
    evidence: [],
  });
  await entered.promise;
  f.replaceWorker();
  const before = f.row();
  release.resolve();
  await expect(completing).rejects.toThrow("Native attempt ownership changed");
  expect(f.row()).toEqual(before);
});

it("does not borrow a completed native session from another product thread", async () => {
  const f = fixture();
  await f.service.prepare(attempt("first"), "tools-v1");
  f.complete();
  f.changeThread();
  expect((await f.service.prepare(attempt("different-thread"), "tools-v1")).previous).toBeNull();
});

it("reconstructs after rollback even when a stale fork preference remains", async () => {
  const f = fixture();
  await f.service.prepare(attempt("first"), "tools-v1");
  f.complete();
  f.tx.thread.findFirstOrThrow.mockResolvedValue({
    historyCompactionGeneration: 1,
    checkpointGeneration: 1,
    activeBranchId: "restored",
    checkpointBlocked: false,
  });
  vi.mocked(f.service.view).mockResolvedValue({
    ...view,
    preferences: { mode: "execute", persistence: true, action: "fork", revision: 1 },
  });
  const next = await f.service.prepare(attempt("restored"), "tools-v1");
  expect(next.previous).toBeNull();
  expect(next.action).toBe("none");
});

it("keeps native session identities separate for two bots on the same Computer", async () => {
  const rows = new Map<string, Row>();
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    thread: {
      findFirstOrThrow: vi.fn(async () => ({
        historyCompactionGeneration: 0,
        checkpointGeneration: 0,
        checkpointBlocked: false,
      })),
    },
    message: {
      findFirst: vi.fn(async ({ select }: { select: { seq?: boolean } }) =>
        select.seq ? { seq: 1 } : null,
      ),
    },
    run: {
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        status: "completed",
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    agentWorkbenchRecord: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { id: string };
          create: Row;
          update: Partial<Row>;
        }) => {
          const previous = rows.get(where.id);
          const row = previous ? { ...previous, ...update } : create;
          rows.set(where.id, row);
          return row;
        },
      ),
    },
  };
  const service = new NativeControl({
    $transaction: <T>(operation: (db: typeof tx) => Promise<T>) => operation(tx),
  } as unknown as PrismaClient);
  vi.spyOn(service, "actor").mockImplementation(async ({ runId }) => {
    const botId = runId.startsWith("a-") ? "bot-a" : "bot-b";
    return {
      actor: { userId: "owner", spaceId: "space" },
      bot: { computer: { scope: "team" } },
      run: {
        id: runId,
        botId,
        threadId: `thread:${botId}`,
        computerId: "shared-computer",
        leaseFence: 1,
        checkpointGeneration: 0,
      },
    } as unknown as ActorFixture;
  });
  vi.spyOn(service, "view").mockResolvedValue({
    ...view,
    preferences: { persistence: true, mode: "execute", action: "none", revision: 0 },
  });
  const first = await service.prepare(attempt("a-first"), "same-tools");
  const row = rows.get(first.sessionKey)!;
  rows.set(first.sessionKey, {
    ...row,
    status: "completed",
    payload: { fingerprint: first.fingerprint, threadId: "native-a", turnId: "turn-a" },
  });
  const other = await service.prepare(attempt("b-first"), "same-tools");
  expect(first.workspace).toEqual({
    cwd: "/home/rakazo/bots/bot-a",
    roots: ["/home/rakazo/bots/bot-a", "/home/rakazo/shared"],
  });
  expect(other.workspace.roots).not.toContain("/home/rakazo/bots/bot-a");
  expect(other.sessionKey).not.toBe(first.sessionKey);
  expect(other.previous).toBeNull();
  expect((await service.prepare(attempt("a-next"), "same-tools")).previous?.threadId).toBe(
    "native-a",
  );
});
