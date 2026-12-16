import { currentDbContext } from "@rakazo/db";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { mountPolicyWorkflow, rosterRunDispatch } from "./policy-workflow-http.js";

type Route = Parameters<typeof mountPolicyWorkflow>[1];
let app: Hono;
let service: { get: ReturnType<typeof vi.fn>; decide: ReturnType<typeof vi.fn> };
let actor: ReturnType<typeof vi.fn<Route["actor"]>>;
let requestRun: ReturnType<typeof vi.fn<NonNullable<Route["requestRun"]>>>;
const identity = {
  userId: "u",
  spaceId: "s",
  email: "manager@example.invalid",
  isDeploymentOwner: false,
};
const input = { id: "a".repeat(64), digest: "b".repeat(64), decision: "approve", confirmed: true };
beforeEach(() => {
  app = new Hono();
  service = {
    get: vi.fn(async () => ({ id: input.id })),
    decide: vi.fn(async () => ({ status: "approved" })),
  };
  actor = vi.fn<Route["actor"]>(async () => identity);
  requestRun = vi.fn(async (_a, request) => ({
    id: request.id,
    requestId: request.requestId,
    queued: true,
  }));
  mountPolicyWorkflow(app, {
    service: service as unknown as Route["service"],
    actor,
    requestRun,
    webOrigin: "https://test",
  });
});
const post = (data: unknown = input, headers: Record<string, string> = {}, route = "decide") =>
  app.request("https://test/api/policy-workflow/" + route, {
    method: "POST",
    headers: {
      origin: "https://test",
      "content-type": "application/json",
      cookie: "session=synthetic",
      ...headers,
    },
    body: JSON.stringify(data),
  });
it("accepts only a bounded, authenticated request to run an exact approval", async () => {
  const run = {
    id: input.id,
    digest: input.digest,
    botId: "bot",
    minutes: 60,
    requestId: "c15af216-c1f7-4900-a319-3409daa07891",
  };
  expect((await post(run, { origin: "https://other" }, "run")).status).toBe(403);
  for (const minutes of [-1, 1.5, 1441])
    expect((await post({ ...run, minutes }, {}, "run")).status).toBe(409);
  expect(requestRun).not.toHaveBeenCalled();
  expect((await post(run, {}, "run")).status).toBe(200);
  expect(requestRun).toHaveBeenCalledWith(identity, run);
  expect(service.decide).not.toHaveBeenCalled();
});
it("uses the signed-in manager session without password re-entry, never agent bearer", async () => {
  const invalidHeaders: Record<string, string>[] = [
    { origin: "https://evil" },
    { authorization: "Bearer agent" },
    { cookie: "" },
  ];
  for (const headers of invalidHeaders) expect((await post(input, headers)).status).toBe(403);
  expect(service.decide).not.toHaveBeenCalled();
  expect((await post()).status).toBe(200);
  expect(service.decide).toHaveBeenCalledWith(identity, input.id, input.digest, "approve");
});
it("bounds confirmation requests and never logs password/backend errors", async () => {
  expect((await post({ ...input, password: "x".repeat(5000) })).status).toBe(413);
  service.decide.mockRejectedValue(Error("secret-path"));
  const response = await post();
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("secret-path");
  for (let i = 0; i < 3; i++) await post();
  expect((await post()).status).toBe(429);
});
it("rejects missing confirmation and signed-out reads", async () => {
  expect((await post({ ...input, confirmed: false })).status).toBe(409);
  expect(service.decide).not.toHaveBeenCalled();
  actor.mockResolvedValue(null);
  expect((await post()).status).toBe(401);
  expect((await app.request("https://test/api/policy-workflow/review/" + input.id)).status).toBe(
    401,
  );
});
it("rejects credential fields rather than retaining them in approval records", async () => {
  expect((await post({ ...input, password: "not-needed" })).status).toBe(409);
  expect(service.decide).not.toHaveBeenCalled();
});
it("binds every policy action to the signed-in user's space", async () => {
  const calls: unknown[] = [];
  const capture = async () => {
    calls.push(currentDbContext());
    return {};
  };
  service.get.mockImplementationOnce(capture);
  service.decide.mockImplementationOnce(capture);
  requestRun.mockImplementationOnce(capture);
  Object.assign(service, { setPreference: capture });
  const data = { id: input.id, digest: input.digest, botId: "b", minutes: 20 };
  await app.request("https://test/api/policy-workflow/review/" + input.id);
  await post();
  await post(data, {}, "preference");
  await post({ ...data, requestId: "c15af216-c1f7-4900-a319-3409daa07891" }, {}, "run");
  expect(calls).toEqual(Array(4).fill({ kind: "tenant", userId: "u", spaceId: "s" }));
});
it("reads an authenticated review without applying it", async () => {
  const response = await app.request("https://test/api/policy-workflow/review/" + input.id);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(service.decide).not.toHaveBeenCalled();
});
it("saves or revokes a signed-in preference without dispatching or approving", async () => {
  const save = vi.fn(async () => ({ minutes: 60 }));
  Object.assign(service, { setPreference: save });
  const body = { id: input.id, digest: input.digest, botId: "b", minutes: 60 };
  expect((await post(body, { authorization: "Bearer agent" }, "preference")).status).toBe(403);
  expect((await post({ ...body, minutes: -1 }, {}, "preference")).status).toBe(409);
  expect((await post(body, {}, "preference")).status).toBe(200);
  expect((await post({ ...body, minutes: null }, {}, "preference")).status).toBe(200);
  expect(save).toHaveBeenCalledTimes(2);
  expect(requestRun).not.toHaveBeenCalled();
  expect(service.decide).not.toHaveBeenCalled();
});

it("claims a fresh owned turn and never adds time to an active turn or watched solve", async () => {
  type Deps = Parameters<typeof rosterRunDispatch>[1];
  const prepareRosterRun = vi.fn(async () => ({
    reviewRunId: "authoring-turn",
    reviewBranch: { threadId: "thread", branchId: "main", checkpointGeneration: 1 },
    recordApproval: undefined,
    policy: "workspace/new.rost",
    workingDirectory: "workspace",
    computerId: "computer",
  }));
  const tx = {
    run: { findFirst: vi.fn(), update: vi.fn() },
    routine: { findFirst: vi.fn() },
  };
  const params = { id: "run", messageId: "message", runId: "run" };
  const sendUserMessage = vi.fn<Deps["events"]["sendUserMessage"]>(async (send) => {
    expect(send.clientNonce).toBe("roster-run:c15af216-c1f7-4900-a319-3409daa07891");
    expect(send.prompt).toContain("600 seconds total");
    expect(JSON.stringify(send.blocks)).not.toContain(input.id);
    if (
      !(await send.claim?.(tx as unknown as Parameters<NonNullable<typeof send.claim>>[0], params))
    )
      throw new Error("not claimed");
    return { ...params, taskId: "task", seq: 1 };
  });
  const enqueue = vi.fn();
  const dispatch = rosterRunDispatch(
    { prepareRosterRun },
    {
      prisma: {
        bot: { findFirstOrThrow: vi.fn(async () => ({ thread: { id: "thread" } })) },
        taughtSkill: { findFirst: vi.fn(async () => null) },
      } as unknown as Deps["prisma"],
      events: { sendUserMessage },
      jobs: { enqueue } as unknown as Deps["jobs"],
    },
  );
  const run = {
    id: input.id,
    digest: input.digest,
    botId: "bot",
    minutes: 10,
    requestId: "c15af216-c1f7-4900-a319-3409daa07891",
  };
  tx.run.findFirst.mockResolvedValueOnce(null);
  await expect(dispatch(identity, run)).rejects.toThrow("not claimed");
  tx.run.findFirst.mockResolvedValueOnce(params).mockResolvedValueOnce({ id: "other" });
  await expect(dispatch(identity, run)).rejects.toThrow();
  tx.run.findFirst.mockResolvedValueOnce(params).mockResolvedValueOnce(null);
  tx.routine.findFirst.mockResolvedValueOnce({ id: "active-watch" });
  await expect(dispatch(identity, run)).rejects.toThrow();
  expect(enqueue).not.toHaveBeenCalled();
  tx.run.findFirst.mockResolvedValueOnce(params).mockResolvedValueOnce(null);
  tx.routine.findFirst.mockResolvedValueOnce(null);
  await expect(dispatch(identity, run)).resolves.toMatchObject({ queued: true });
  expect(enqueue).toHaveBeenCalledOnce();
  expect(tx.run.update).toHaveBeenCalledWith({
    where: { id: "run" },
    data: { clientNonce: expect.stringMatching(/^roster-timed:/) },
  });
});

it("queues the run behind the exact card author and records approval in the same send transaction", async () => {
  type Deps = Parameters<typeof rosterRunDispatch>[1];
  const tx = {
    run: {
      findFirst: vi
        .fn()
        .mockResolvedValueOnce({ id: "new" })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "author" }),
      update: vi.fn(),
    },
    routine: { findFirst: vi.fn(async () => null) },
  };
  const recordApproval = vi.fn(async () => {});
  const prepareRosterRun = vi.fn(async () => ({
    policy: "case.rost",
    workingDirectory: "workspace",
    computerId: "computer",
    reviewRunId: "author",
    reviewBranch: { threadId: "thread", branchId: "main", checkpointGeneration: 2 },
    recordApproval,
  }));
  const enqueue = vi.fn();
  const findFirstOrThrow = vi.fn(async () => ({ status: "queued" }));
  const saved = { messageId: "m", runId: "new", taskId: "t", seq: 2 };
  const sendUserMessage = vi.fn<Deps["events"]["sendUserMessage"]>(async (send) => {
    expect(send.allowParallelRun).toBe(true);
    expect(
      await send.claim?.(tx as unknown as Parameters<NonNullable<typeof send.claim>>[0], saved),
    ).toBe(true);
    return saved;
  });
  const dispatch = rosterRunDispatch(
    { prepareRosterRun },
    {
      prisma: {
        bot: { findFirstOrThrow: async () => ({ thread: { id: "thread" } }) },
        taughtSkill: { findFirst: async () => null },
        run: { findFirstOrThrow },
      } as unknown as Deps["prisma"],
      events: { sendUserMessage },
      jobs: { enqueue } as unknown as Deps["jobs"],
    },
  );
  const req = {
    id: input.id,
    digest: input.digest,
    botId: "bot",
    minutes: 60,
    requestId: "c15af216-c1f7-4900-a319-3409daa07891",
    approve: { confirmed: true as const },
  };
  await expect(dispatch(identity, req)).resolves.toMatchObject({
    queued: true,
    waiting: true,
    status: "approved",
  });
  expect(tx.run.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        threadId: "thread",
        branchId: "main",
        checkpointGeneration: 2,
        thread: { activeBranchId: "main", checkpointGeneration: 2, checkpointBlocked: false },
      }),
    }),
  );
  expect(tx.run.findFirst.mock.calls[1]?.[0].where.NOT).toMatchObject({
    id: "author",
    status: "running",
    userId: "u",
    botId: "bot",
  });
  expect(recordApproval).toHaveBeenCalledWith(tx);
  sendUserMessage.mockResolvedValueOnce(saved);
  await expect(dispatch(identity, req)).resolves.toMatchObject({ queued: true });
  expect(findFirstOrThrow).toHaveBeenCalledOnce();
  expect(recordApproval).toHaveBeenCalledOnce();
  expect(enqueue).toHaveBeenCalledOnce();
});
