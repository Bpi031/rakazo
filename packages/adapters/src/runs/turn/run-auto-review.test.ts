import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest, AutoReviewRequest } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutoReviewCandidate } from "../../approvals/auto-review-backups.js";
import { reviewWithBackups } from "../../approvals/auto-review-backups.js";
import type * as ModelSelection from "../../models/model-selection.js";
import { findConnectedModelCredential } from "../../models/model-selection.js";
import { resolveRuntimeModel } from "../../runtime/pi/pi-runtime-models.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { autoReviewCheckerProvider, includedAutoReviewChecker } from "./run-auto-review.js";
import type * as RunModel from "./run-model.js";
import { resolveModelKey } from "./run-model.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

vi.mock("../../models/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelSelection>()),
  findConnectedModelCredential: vi.fn(async () => ({ id: "fixture-credential" })),
  hasHostedModelCredits: vi.fn(async () => false),
}));
vi.mock("./run-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunModel>()),
  resolveModelKey: vi.fn(async () => ({
    apiKey: "fixture-model-key",
    projectId: "example-project",
    region: "global",
  })),
}));

it("keeps project routing from the saved checker connection through the runtime request", async () => {
  const run = vi.fn(async function* (request: AgentRunRequest) {
    expect(resolveRuntimeModel(request.model).model?.baseUrl).toBe(
      "https://aiplatform.googleapis.com/v1/projects/example-project/locations/global",
    );
    yield { type: "done", text: '{"decision":"ask","reason":"Requires review."}' };
  });
  const deps = {
    prisma: {},
    secretStore: {},
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run },
  } as unknown as ExecutorDeps;
  const provider = await autoReviewCheckerProvider(
    deps,
    {
      runId: "run-fixture",
      spaceId: "space-fixture",
      userId: "user-fixture",
      botId: "bot-fixture",
      threadId: "thread-fixture",
      operationId: "auto-review:run-fixture:effect-fixture",
    },
    { memberChecker: true, registerSecrets: vi.fn() },
    { provider: "google-vertex", model: "gemini-4-hydrogen" },
  );
  const result = await provider.review(
    {
      toolName: "fixture_action",
      connectorKind: "fixture",
      args: {},
      userTask: "Review this action",
      botDescription: "Test bot",
      matchingRules: [],
    },
    {
      operationId: "review-fixture",
      traceId: "review-fixture",
      spaceId: "space-fixture",
      userId: "user-fixture",
      signal: new AbortController().signal,
    },
  );
  expect(result).toMatchObject({ decision: "ask" });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].model).toMatchObject({
    projectId: "example-project",
    region: "global",
    apiKey: "fixture-model-key",
  });
});

it.each([false, true])(
  "keeps an included decision checker operator-funded with a personal connection (pinned=%s)",
  async (pinned) => {
    vi.stubEnv("OPENROUTER_API_KEY", "fake-operator-key");
    vi.stubEnv("RAKAZO_AUTO_REVIEW_PROVIDER", pinned ? "openrouter" : "");
    vi.stubEnv("RAKAZO_AUTO_REVIEW_MODEL", pinned ? "typesafe/jev-1.14" : "");
    vi.mocked(findConnectedModelCredential).mockClear();
    vi.mocked(resolveModelKey).mockClear();
    const deps = {
      billingEnabled: true,
      prisma: {
        space: { findUnique: async () => ({ organizationId: "organization-fixture" }) },
        member: { findUnique: async () => ({ role: "owner" }) },
        billingAccount: { findUnique: async () => ({ status: "active", paidAt: new Date(0) }) },
      },
      secretStore: {},
    } as unknown as ExecutorDeps;
    // A matching member backup must not change the primary's funding source.
    const options = {
      memberChecker: false,
      registerSecrets: vi.fn(),
      backups: [{ provider: "openrouter", modelId: "typesafe/jev-1.14" }],
    };
    await autoReviewCheckerProvider(
      deps,
      {
        runId: "run-fixture",
        spaceId: "space-fixture",
        userId: "user-fixture",
        botId: "bot-fixture",
        threadId: "thread-fixture",
        operationId: "auto-review:run-fixture:effect-fixture",
      },
      options,
      { provider: "openrouter", model: "typesafe/jev-1.14" },
    );
    expect(findConnectedModelCredential).not.toHaveBeenCalled();
    expect(resolveModelKey).not.toHaveBeenCalled();
    expect(options.registerSecrets).toHaveBeenCalledWith(["fake-operator-key"]);
  },
);

it("preserves personal authentication for a legacy hosted deployment checker", async () => {
  vi.mocked(findConnectedModelCredential).mockClear();
  const deps = { billingEnabled: true, prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  await autoReviewCheckerProvider(
    deps,
    {
      runId: "run",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      operationId: "auto-review:run:effect",
    },
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "google-vertex", model: "gemini-4-hydrogen" },
  );
  expect(findConnectedModelCredential).toHaveBeenCalledOnce();
  expect(resolveModelKey).toHaveBeenLastCalledWith(
    deps,
    "user",
    "space",
    expect.objectContaining({ id: "fixture-credential" }),
    "google-vertex",
    "gemini-4-hydrogen",
    expect.any(Function),
    expect.objectContaining({ operatorFunded: false }),
  );
});

it("keeps a personal decision connection when hosted auth is unavailable", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "");
  vi.mocked(findConnectedModelCredential).mockClear();
  const deps = { billingEnabled: true, prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  await autoReviewCheckerProvider(
    deps,
    {
      runId: "run",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      operationId: "auto-review:run:effect",
    },
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "typesafe/jev-1.14" },
  );
  expect(findConnectedModelCredential).toHaveBeenCalledOnce();
  expect(resolveModelKey).toHaveBeenLastCalledWith(
    deps,
    "user",
    "space",
    expect.objectContaining({ id: "fixture-credential" }),
    "openrouter",
    "typesafe/jev-1.14",
    expect.any(Function),
    expect.objectContaining({ operatorFunded: false }),
  );
});

it("keeps an explicitly credit-funded checker separate from the included checker", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "fake-operator-key");
  vi.mocked(findConnectedModelCredential).mockClear();
  const deps = { billingEnabled: true, prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  await autoReviewCheckerProvider(
    deps,
    {
      runId: "run",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      operationId: "auto-review:run:effect",
    },
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "typesafe/jev-1.14", creditOfferingId: "member-offering" },
  );
  expect(findConnectedModelCredential).not.toHaveBeenCalled();
  expect(resolveModelKey).toHaveBeenLastCalledWith(
    deps,
    "user",
    "space",
    null,
    "openrouter",
    "typesafe/jev-1.14",
    expect.any(Function),
    expect.objectContaining({ operatorFunded: false, creditOfferingId: "member-offering" }),
  );
});

it("retains direct self-hosted checker usage in the customer usage view", async () => {
  vi.stubEnv("RAKAZO_AUTO_REVIEW_PROVIDER", "jev");
  vi.stubEnv("TYPESAFE_API_KEY", "fake-direct-checker-key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        answers: { decision: { type: "choice", choice: "pass", confidence: 0.99 } },
        usage: { input_tokens: 100, output_tokens: 0, cost: 0.0001 },
      }),
    ),
  );
  const createMany = vi.fn();
  const tx = { usageRecord: { createMany }, modelCreditEntry: { findUnique: async () => null } };
  const deps = {
    billingEnabled: false,
    prisma: { $transaction: async (work: (value: unknown) => unknown) => work(tx) },
  } as unknown as ExecutorDeps;
  const scope = {
    runId: "run",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    threadId: "thread",
    operationId: "auto-review:run:effect",
  };
  const checker = await autoReviewCheckerProvider(
    deps,
    scope,
    { memberChecker: false, registerSecrets: vi.fn() },
    { provider: "jev", model: "jev-latest" },
  );
  await checker.review(
    {
      toolName: "test_action",
      connectorKind: "test",
      args: {},
      userTask: "Synthetic task",
      botDescription: "Test bot",
      matchingRules: [],
    },
    {
      operationId: "review",
      traceId: "review",
      spaceId: "space",
      userId: "user",
      signal: new AbortController().signal,
    },
  );
  expect(createMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: [
        expect.objectContaining({
          fundingSource: "customer",
          provider: "typesafe",
          costUsd: 0.0001,
          operationId: "auto-review:run:effect",
        }),
      ],
    }),
  );
});

it.each([
  ["typesafe", "jev-1.14", "https://api.typesafe.ai/v1/systemone", "personal"],
  ["typesafe", "jev-1.14", "https://api.typesafe.ai/v1/systemone", "included"],
  ["typesafe", "jev-latest", "https://api.typesafe.ai/v1/systemone", "personal"],
  ["typesafe", "jev-latest", "https://api.typesafe.ai/v1/systemone", "self-hosted"],
  ["openrouter", "typesafe/jev-1.14", "https://openrouter.ai/api/alpha/decisions", "self-hosted"],
  ["openrouter", "typesafe/jev-1.14", "https://openrouter.ai/api/alpha/decisions", "personal"],
  ["openrouter", "typesafe/jev-1.14", "https://openrouter.ai/api/alpha/decisions", "included"],
])(
  "sends a %s checker key only to its own endpoint (%s)",
  async (providerId, model, endpoint, funding) => {
    const included = funding === "included";
    const personal = funding === "personal";
    if (!included && !personal) vi.mocked(findConnectedModelCredential).mockResolvedValueOnce(null);
    vi.stubEnv("OPENROUTER_API_KEY", "fake-openrouter-operator-key");
    vi.stubEnv("TYPESAFE_API_KEY", "fake-typesafe-operator-key");
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return Response.json({
        answers: Object.fromEntries(
          Object.entries(body.questions).map(([id]) => [
            id,
            {
              type: "choice",
              choice: "ask",
              confidence: 1,
            },
          ]),
        ),
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.001 },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const registerSecrets = vi.fn();
    const createUsage = vi.fn();
    const deps = {
      billingEnabled: included,
      prisma: {
        $transaction: async (work: (tx: unknown) => unknown) =>
          work({
            usageRecord: { createMany: createUsage, updateMany: vi.fn() },
            modelCreditEntry: { findUnique: async () => null },
          }),
      },
      secretStore: {},
    } as unknown as ExecutorDeps;
    const checker = await autoReviewCheckerProvider(
      deps,
      {
        runId: "run",
        spaceId: "space",
        userId: "user",
        botId: "bot",
        threadId: "thread",
        operationId: "auto-review:run:effect",
      },
      { memberChecker: personal, registerSecrets },
      { provider: providerId, model },
    );
    await checker.review(
      {
        toolName: "fixture_action",
        connectorKind: "fixture",
        args: {},
        userTask: "Review action",
        botDescription: "Fixture bot",
        matchingRules: [],
      },
      {
        operationId: "review",
        traceId: "review",
        spaceId: "space",
        userId: "user",
        signal: new AbortController().signal,
      },
    );
    if (!personal)
      expect(registerSecrets).toHaveBeenCalledWith([`fake-${providerId}-operator-key`]);
    expect(createUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ fundingSource: included ? "operator" : "customer" })],
      }),
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer ${personal ? "fixture-model-key" : `fake-${providerId}-operator-key`}`,
        }),
      }),
    );
  },
);

const reviewRequest: AutoReviewRequest = {
  toolName: "fixture_action",
  connectorKind: "fixture",
  args: {},
  userTask: "Review action",
  botDescription: "Fixture bot",
  matchingRules: [],
};
const reviewContext = {
  operationId: "review",
  traceId: "review",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};
const reviewScope = {
  runId: "run",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  operationId: "auto-review:run:effect",
};

describe("deployment-managed shell checker", () => {
  const modelId = "approved-checker";
  const signingKey = "fixture-only-signing-key".repeat(2);
  const shell = {
    ...reviewRequest,
    toolName: "shell",
    connectorKind: "shell",
    args: { command: "ls -la workspace/sample && rost job status --out workspace/sample/job" },
  };
  let privateDir: string | undefined;
  afterEach(() => {
    if (privateDir) rmSync(privateDir, { recursive: true });
    privateDir = undefined;
  });

  async function setup(responder: typeof fetch, model = modelId) {
    privateDir = mkdtempSync(join(tmpdir(), "review-key-"));
    const keyPath = join(privateDir, "fixture-key");
    writeFileSync(keyPath, signingKey, { mode: 0o600 });
    vi.stubEnv("CODEX_CAPABILITY_KEY_FILE", keyPath);
    vi.stubEnv("CODEX_DEPLOYMENTS", `primary-agent, ${modelId}`);
    vi.stubEnv("CODEX_INFERENCE_BASE_URL", "http://rost-inference:8080/v1");
    vi.stubEnv(
      "CODEX_MODEL_REASONING",
      JSON.stringify({ [modelId]: { default: "medium", levels: ["low", "medium"] } }),
    );
    vi.mocked(findConnectedModelCredential).mockClear();
    const fetcher = vi.fn(responder);
    vi.stubGlobal("fetch", fetcher);
    const run = vi.fn(() => {
      throw new Error("Authorized managed computer is required");
    });
    const createUsage = vi.fn();
    const deps = {
      runtime: { describe: () => ({ id: "codex" }), run },
      prisma: {
        $transaction: async (work: (tx: unknown) => unknown) =>
          work({
            usageRecord: { createMany: createUsage },
            modelCreditEntry: { findUnique: async () => null },
          }),
      },
    } as unknown as ExecutorDeps;
    const provider = await autoReviewCheckerProvider(
      deps,
      reviewScope,
      { memberChecker: false, registerSecrets: vi.fn() },
      { provider: "codex-foundry", model, thinkingLevel: "low" },
    );
    return { provider, fetcher, run, createUsage };
  }

  const reply = (text: string, extra = {}) =>
    Response.json({
      status: "completed",
      output: [
        { type: "reasoning" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
      ],
      usage: {
        input_tokens: 20,
        input_tokens_details: { cached_tokens: 7 },
        output_tokens: 4,
        total_tokens: 24,
      },
      ...extra,
    });

  it("reviews the exact read-only request without opening a computer and accounts for the call", async () => {
    const { provider, fetcher, run, createUsage } = await setup(async () =>
      reply('{"decision":"pass","reason":"Read-only status check."}'),
    );
    await expect(provider.review(shell, reviewContext)).resolves.toEqual({
      decision: "pass",
      reason: "Read-only status check.",
      model: `codex-foundry/${modelId}`,
    });
    expect(run).not.toHaveBeenCalled();
    expect(findConnectedModelCredential).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://rost-inference:8080/v1/responses");
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: modelId,
      stream: false,
      store: false,
      tools: [],
      reasoning: { effort: "low" },
    });
    expect(body.input).toEqual([
      {
        role: "user",
        content: expect.stringContaining(shell.args.command.replaceAll("&", "&amp;")),
      },
    ]);
    expect(body).not.toHaveProperty("previous_response_id");
    const [payload, signature] = new Headers(init?.headers)
      .get("authorization")!
      .slice(7)
      .split(".");
    expect(createHmac("sha256", signingKey).update(payload!).digest("base64url")).toBe(signature);
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toMatchObject({
      run: reviewScope.runId,
      user: reviewScope.userId,
      space: reviewScope.spaceId,
      bot: reviewScope.botId,
      model: modelId,
      effort: "low",
    });
    expect(createUsage).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          provider: "codex-foundry",
          model: modelId,
          fundingSource: "customer",
          runId: reviewScope.runId,
          parentRunId: reviewScope.runId,
          operationKind: "setup",
          operationId: reviewScope.operationId,
          inputTokens: 13,
          cacheReadTokens: 7,
          outputTokens: 4,
          totalTokens: 24,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it.each([
    ["explicit ask", () => reply('{"decision":"ask","reason":"Needs approval."}'), "ask"],
    ["duplicate verdict keys", () => reply('{"decision":"ask","decision":"pass"}'), "ask"],
    ["malformed verdict", () => reply("not a verdict"), "error"],
    ["invalid reason", () => reply('{"decision":"pass","reason":"bad\\u0000text"}'), "error"],
    [
      "tool output",
      () => reply("", { output: [{ type: "function_call", name: "shell" }] }),
      "error",
    ],
    ["incomplete reply", () => reply('{"decision":"pass"}', { status: "incomplete" }), "error"],
    [
      "unavailable upstream",
      () => new Response("private upstream error", { status: 503 }),
      "error",
    ],
  ])("cannot approve on %s", async (_case, responder, decision) => {
    const { provider, fetcher, run } = await setup(async () => responder());
    const verdict = await provider.review(shell, reviewContext);
    expect(verdict.decision).toBe(decision);
    expect(verdict.reason).not.toBe("private upstream error");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not contact inference when the review is cancelled or too large", async () => {
    const { provider, fetcher, run } = await setup(async () => reply('{"decision":"pass"}'));
    await expect(
      provider.review(shell, { ...reviewContext, signal: AbortSignal.abort() }),
    ).resolves.toMatchObject({ decision: "error" });
    await expect(
      provider.review({ ...shell, args: { command: "x".repeat(8_001) } }, reviewContext),
    ).resolves.toMatchObject({ decision: "ask" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not send review input to a model that is not allowlisted", async () => {
    const { provider, fetcher } = await setup(
      async () => reply('{"decision":"pass"}'),
      "not-approved",
    );
    await expect(provider.review(shell, reviewContext)).resolves.toMatchObject({
      decision: "error",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("ends a stalled review at the configured deadline without retrying", async () => {
    vi.stubEnv("RAKAZO_AUTO_REVIEW_TIMEOUT_MS", "200");
    const { provider, fetcher, run } = await setup(
      async (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = options?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    await expect(provider.review(shell, reviewContext)).resolves.toMatchObject({
      decision: "error",
      reason: "Checker timed out.",
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });
});

function reviewEachCandidate(deps: ExecutorDeps) {
  return async (candidate: AutoReviewCandidate) => {
    const provider = await autoReviewCheckerProvider(
      deps,
      reviewScope,
      { memberChecker: candidate.role !== "default", registerSecrets: vi.fn() },
      candidate,
    );
    return provider.review(reviewRequest, reviewContext);
  };
}

it("gives a member with no connection and no credits a decision from the included reviewer", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "fake-operator-key");
  vi.stubEnv("TYPESAFE_API_KEY", "");
  vi.stubEnv("RAKAZO_AUTO_REVIEW_PROVIDER", "");
  vi.stubEnv("RAKAZO_AUTO_REVIEW_MODEL", "");
  vi.mocked(findConnectedModelCredential).mockResolvedValueOnce(null);
  const fetchMock = vi.fn(async () =>
    Response.json({
      answers: { decision: { type: "choice", choice: "pass", confidence: 0.99 } },
      usage: { input_tokens: 10, output_tokens: 0, cost: 0.0001 },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const deps = {
    billingEnabled: true,
    prisma: {
      $transaction: async (work: (tx: unknown) => unknown) =>
        work({
          usageRecord: { createMany: vi.fn(), updateMany: vi.fn() },
          modelCreditEntry: { findUnique: async () => null },
        }),
    },
    secretStore: {},
  } as unknown as ExecutorDeps;
  const sink = createTestSink();
  installLogger(createLogger({ service: "test", sinks: [sink] }));
  try {
    const included = await includedAutoReviewChecker(deps);
    expect(included).toEqual({
      provider: "openrouter",
      model: "typesafe/jev-1.14",
      included: true,
    });
    const result = await reviewWithBackups(
      [
        { provider: "anthropic", model: "fixture-model", role: "member" },
        { ...included!, role: "default" },
      ],
      reviewEachCandidate(deps),
      new AbortController().signal,
    );
    expect(result).toMatchObject({ decision: "pass", model: "openrouter/typesafe/jev-1.14" });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer fake-operator-key" }),
      }),
    );
    expect(sink.events).toEqual([
      expect.objectContaining({
        "auto_review.reason": "connection_unavailable",
        "auto_review.role": "member",
        "error.name": "CheckerConnectionUnavailableError",
      }),
    ]);
  } finally {
    installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
  }
});

it("has no included reviewer without hosted credits", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "fake-operator-key");
  const deps = { billingEnabled: false, prisma: {} } as unknown as ExecutorDeps;
  expect(await includedAutoReviewChecker(deps)).toBeNull();
});

it("names a decision reviewer built without a key as an authentication failure", async () => {
  vi.mocked(resolveModelKey).mockResolvedValueOnce({ apiKey: "" } as never);
  const deps = { billingEnabled: false, prisma: {}, secretStore: {} } as unknown as ExecutorDeps;
  const result = await reviewWithBackups(
    [{ provider: "openrouter", model: "typesafe/jev-1.14", role: "member" }],
    reviewEachCandidate(deps),
    new AbortController().signal,
  );
  expect(result).toMatchObject({ decision: "error", reason: "Checker could not authenticate." });
});

const checkerDeps = {
  prisma: {},
  secretStore: {},
  runtime: { describe: () => ({ capabilities: { scripted: false } }), run: vi.fn() },
} as unknown as ExecutorDeps;

it("keeps a decision-model checker on a data-retention connection to hosts that retain nothing", async () => {
  vi.mocked(resolveModelKey).mockResolvedValueOnce({
    apiKey: "fixture-model-key",
    zeroDataRetention: true,
  } as Awaited<ReturnType<typeof resolveModelKey>>);
  const fetchMock = vi.fn<typeof fetch>(async () =>
    Response.json({
      answers: { decision: { type: "choice", choice: "pass", confidence: 0.99 } },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const provider = await autoReviewCheckerProvider(
    checkerDeps,
    reviewScope,
    { memberChecker: true, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "typesafe/jev-1.14" },
  );
  await provider.review(reviewRequest, reviewContext);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
    model: "typesafe/jev-1.14",
    provider: { zdr: true },
  });
});

it("refuses a decision-model checker whose host cannot restrict data retention", async () => {
  vi.mocked(resolveModelKey).mockResolvedValueOnce({
    apiKey: "fixture-model-key",
    zeroDataRetention: true,
  } as Awaited<ReturnType<typeof resolveModelKey>>);
  await expect(
    autoReviewCheckerProvider(
      checkerDeps,
      reviewScope,
      { memberChecker: true, registerSecrets: vi.fn() },
      { provider: "typesafe", model: "jev-1.14" },
    ),
  ).rejects.toMatchObject({
    code: "DATA_RETENTION_UNSUPPORTED",
    message: expect.stringContaining("cannot restrict data retention"),
  });
});

it("still builds a decision-model checker when data retention is not restricted", async () => {
  await expect(
    autoReviewCheckerProvider(
      checkerDeps,
      reviewScope,
      { memberChecker: true, registerSecrets: vi.fn() },
      { provider: "openrouter", model: "typesafe/jev-1.14" },
    ),
  ).resolves.toBeDefined();
});

it("passes the data retention choice and who pays to a language-model checker", async () => {
  const run = vi.fn(async function* (_request: AgentRunRequest) {
    yield { type: "done", text: '{"decision":"ask","reason":"Requires review."}' };
  });
  vi.mocked(resolveModelKey).mockResolvedValueOnce({
    apiKey: "fixture-model-key",
    zeroDataRetention: true,
    billing: "api_key",
  } as Awaited<ReturnType<typeof resolveModelKey>>);
  const provider = await autoReviewCheckerProvider(
    {
      ...checkerDeps,
      runtime: { describe: () => ({ capabilities: { scripted: false } }), run },
    } as unknown as ExecutorDeps,
    reviewScope,
    { memberChecker: true, registerSecrets: vi.fn() },
    { provider: "openrouter", model: "example/model" },
  );
  await provider.review(reviewRequest, reviewContext);
  expect(run.mock.calls[0]?.[0].model).toMatchObject({
    zeroDataRetention: true,
    billing: "api_key",
  });
});
