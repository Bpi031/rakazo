import type { AdapterContext, ComputerRef, RuntimeSessionRequest } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import {
  managedModelPhase,
  openComputerRuntime,
  runtimePostMayHaveArrived,
} from "./codex-transport.mjs";

function openFixture(fetcher: typeof fetch, inferenceBaseUrl = "https://provider.invalid") {
  const context: AdapterContext = {
    operationId: "operation",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    runId: "run",
    signal: new AbortController().signal,
  };
  const computer: ComputerRef = {
    kind: "docker",
    id: "private-computer",
    botId: "bot",
    providerRef: "fixture",
  };
  const request: RuntimeSessionRequest = {
    model: "fixture",
    runtime: "codex",
    runId: "run",
    capability: "synthetic",
    inferenceBaseUrl,
  };
  return openComputerRuntime(
    "https://supervisor.invalid",
    "synthetic",
    computer,
    request,
    context,
    fetcher,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  [400, false],
  [502, true],
  [504, true],
] as const)(
  "classifies runtime write HTTP %s without resending the result",
  async (status, ambiguous) => {
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "DELETE") return Response.json({ closed: true });
      if (url.endsWith("/agent-sessions")) return Response.json({ id: "a".repeat(36) });
      return Response.json({ error: "fixture write outcome" }, { status });
    });
    const runtime = await openFixture(fetcher as typeof fetch);
    try {
      const error = await runtime
        .send({ id: 42, result: { success: true } })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect(runtimePostMayHaveArrived(error)).toBe(ambiguous);
      expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "POST"]);
    } finally {
      await runtime.close();
    }
  },
);

it("passes multi-megabyte images in both directions without enlarging the text budget", async () => {
  const url = "data:image/png;base64," + Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2 * 1024 ** 2),
  ]).toString("base64");
  const input = [{ type: "image", url }];
  const echo = { method: "item/started", params: { item: { type: "userMessage", content: input } } };
  const fetcher = vi.fn(async (address: string, init: RequestInit) => {
    if (init.method === "GET")
      return Response.json({ events: [{ sequence: 1, message: echo }], closed: true });
    if (address.endsWith("/agent-sessions")) return Response.json({ id: "a".repeat(36) });
    return Response.json({ ok: true });
  });
  const session = await openFixture(fetcher as typeof fetch);
  try {
    await session.send({ id: 1, method: "turn/start", params: { input } });
    await session.send({ id: 2, result: { contentItems: [{ type: "inputImage", imageUrl: url }] } });
    await expect(session.send({ id: 3, method: "turn/start", params: {
      input: [...input, { type: "text", text: "x".repeat(1024 ** 2) }],
    } })).rejects.toThrow("ROST_RUNTIME_INPUT_FRAME_LIMIT");
    const seen = [];
    for await (const event of session.messages) seen.push(event);
    expect(seen).toEqual([echo]);
    expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "POST", "POST", "GET"]);
  } finally {
    await session.close();
  }
});

it("keeps the same session until a model reply arrives after the old idle limit", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const config = "https://provider.invalid/v1";
  vi.stubEnv("CODEX_INFERENCE_BASE_URL", config);
  vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "180000");
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url === `${config}/status`) {
      expect(init.headers).toEqual({ authorization: "Bearer synthetic" });
      expect(init.redirect).toBe("error");
      return Response.json(
        performance.now() < 255000
          ? {
              phase: "waiting_provider",
              requestId: "b".repeat(36),
              remainingMs: 300000 - Math.floor(performance.now()),
            }
          : { phase: "idle" },
      );
    }
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    const events =
      performance.now() < 256000 ? [] : [{ sequence: 1, message: { delivered: true } }];
    return Response.json({ events, closed: events.length > 0 });
  });
  const runtime = await openFixture(fetcher as typeof fetch, config);
  const messages = (async () => {
    const result = [];
    for await (const message of runtime.messages) result.push(message);
    return result;
  })();
  await vi.advanceTimersByTimeAsync(256001);
  expect(await messages).toEqual([
    { [managedModelPhase]: "waiting_provider" },
    { delivered: true },
  ]);
  await runtime.close();
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

it("does not renew the model deadline on repeated gateway status checks", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const config = "https://provider.invalid/v1";
  vi.stubEnv("CODEX_INFERENCE_BASE_URL", config);
  vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "200");
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url === `${config}/status`) {
      return Response.json({
        phase: "waiting_provider",
        requestId: "b".repeat(36),
        remainingMs: 1000,
      });
    }
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    return Response.json({ events: [] });
  });
  const runtime = await openFixture(fetcher as typeof fetch, config);
  const end = (async () => {
    const phases = [];
    for await (const message of runtime.messages) phases.push(message);
    return phases;
  })();
  const checked = expect(end).rejects.toThrow("ROST_RUNTIME_MODEL_WAIT_EXPIRED");
  await vi.advanceTimersByTimeAsync(12000);
  await checked;
  await runtime.close();
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

it("tracks a distinct queued request after the previous request goes idle in the same turn", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const config = "https://provider.invalid/v1";
  vi.stubEnv("CODEX_INFERENCE_BASE_URL", config);
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url === `${config}/status`) {
      const at = performance.now();
      if (at >= 10000 && at < 12500) return Response.json({ phase: "idle" });
      return Response.json({
        phase: "waiting_provider",
        requestId: (at < 10000 ? "b" : "c").repeat(36),
        remainingMs: 300000 - Math.floor(at),
      });
    }
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    const events = performance.now() < 25000 ? [] : [{ sequence: 1, message: { delivered: true } }];
    return Response.json({ events, closed: events.length > 0 });
  });
  const runtime = await openFixture(fetcher as typeof fetch, config);
  const consume = (async () => {
    const result = [];
    for await (const message of runtime.messages) result.push(message);
    return result;
  })().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(25100);
  expect(await consume).toEqual([
    { [managedModelPhase]: "waiting_provider" },
    { [managedModelPhase]: "waiting_provider" },
    { delivered: true },
  ]);
  await runtime.close();
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

it.each(["confirmed", "unconfirmed", "ambiguous"])(
  "correlates a follow-up only after the previous native operation completes (%s)",
  async (scenario) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const config = "https://provider.invalid/v1";
    vi.stubEnv("CODEX_INFERENCE_BASE_URL", config);
    vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "20000");
    const retiredId = "12345678-aaaa-4aaa-8aaa-123456789abc";
    const nextId = "12345678-bbbb-4bbb-8bbb-123456789abc";
    const schema = "rost/gateway-request-status/v2";
    const watch: Array<{ path: string; at: number }> = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      const at = performance.now();
      if (url.startsWith("https://provider.invalid/")) {
        const path = new URL(url).pathname;
        watch.push({ path, at });
        if (path === "/v1/status") {
          return Response.json(
            { phase: "idle" },
            { headers: { "X-Rost-Inference-Status-Version": "2" } },
          );
        }
        if (path === `/v2/status/${retiredId}` && at >= 19500)
          return Response.json({ schema, state: "unknown", requestId: retiredId });
        if (scenario === "ambiguous" && at >= 19500)
          return Response.json({ schema, state: "ambiguous" });
        return Response.json({
          schema,
          state: "active",
          requestId: at < 19500 ? retiredId : nextId,
          phase: "streaming",
          remainingMs: at < 19500 ? 20000 - Math.floor(at) : 52000 - Math.floor(at),
        });
      }
      if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
      if (init.method === "DELETE") return Response.json({ closed: true });
      const cursor = Number(new URL(url).searchParams.get("after"));
      const event =
        cursor === 0 && at >= 10000
          ? { sequence: 1, message: { method: "turn/completed" } }
          : cursor === 1 && at >= 50000
            ? { sequence: 2, message: { method: "fixture/next-turn" } }
            : undefined;
      return Response.json({ events: event ? [event] : [], closed: event?.sequence === 2 });
    });
    const runtime = await openFixture(fetcher as typeof fetch, config);
    const phases: unknown[] = [];
    const completion = (async () => {
      for await (const event of runtime.messages) {
        const phase: unknown = Reflect.get(event, managedModelPhase);
        if (phase) phases.push(phase);
        if (event.method === "turn/completed" && scenario !== "unconfirmed")
          runtime.retireManagedModelStatus?.();
        if (event.method === "fixture/next-turn") return event.method;
      }
    })().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(51000);
    const result = await completion;
    await runtime.close();
    expect(phases).toEqual(
      scenario === "ambiguous" ? ["waiting_provider"] : ["waiting_provider", "waiting_provider"],
    );
    if (scenario === "confirmed") {
      expect(result).toBe("fixture/next-turn");
      expect(watch.some(({ path }) => path === `/v2/status/${nextId}`)).toBe(true);
    } else {
      const code =
        scenario === "ambiguous" ? "ROST_RUNTIME_STREAM_IDLE" : "ROST_NATIVE_INTERRUPTED";
      expect(result).toMatchObject({ message: expect.stringContaining(code) });
    }
    expect(watch.some(({ at, path }) => at >= 10000 && path === `/v2/status/${retiredId}`)).toBe(
      scenario === "unconfirmed",
    );
    expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  },
);

it.each([
  { closedAt: 11200, outcome: "incomplete", matched: true, expectFailure: true },
  { closedAt: 9000, outcome: "incomplete", matched: true, expectFailure: true },
  { closedAt: 9000, outcome: "incomplete", matched: false, expectFailure: false },
  { closedAt: 9000, outcome: "completed", matched: true, expectFailure: false },
  { closedAt: 9000, outcome: "unknown", matched: true, expectFailure: true },
  { closedAt: 9000, outcome: "unknown", matched: false, expectFailure: false },
  { closedAt: 5000, outcome: "incomplete", matched: true, expectFailure: false },
  { closedAt: 9000, outcome: "incomplete", matched: true, expectFailure: true, tail: "delta" },
  { closedAt: 9000, outcome: "incomplete", matched: true, expectFailure: false, tail: "terminal" },
])(
  "uses only the owned terminal receipt at supervisor EOF ($closedAt, $outcome, matched=$matched, tail=$tail)",
  async ({ closedAt, outcome, matched, expectFailure, tail }) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const config = "https://provider.invalid/v1";
    vi.stubEnv("CODEX_INFERENCE_BASE_URL", config);
    const id = "12345678-aaaa-4aaa-8aaa-123456789abc";
    const schema = "rost/gateway-request-status/v2";
    const reads: string[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      if (url.startsWith("https://provider.invalid/")) {
        const path = new URL(url).pathname;
        reads.push(path);
        if (path === "/v1/status") {
          return Response.json(
            { phase: "idle" },
            { headers: { "X-Rost-Inference-Status-Version": "2" } },
          );
        }
        if (path === "/v2/status") {
          return Response.json({
            schema,
            state: "active",
            requestId: id,
            phase: "streaming",
            remainingMs: 40000,
          });
        }
        expect(path).toBe(`/v2/status/${id}`);
        return Response.json({
          schema,
          state: outcome === "unknown" ? "unknown" : "terminal",
          requestId: matched ? id : "12345678-bbbb-4bbb-8bbb-123456789abc",
          outcome,
          ...(outcome === "incomplete" ? { error: { code: "INFERENCE_OUTPUT_LIMIT" } } : {}),
        });
      }
      if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
      if (init.method === "DELETE") return Response.json({ closed: true });
      const closed = performance.now() >= closedAt;
      const method = tail === "terminal" ? "turn/completed" : "item/agentMessage/delta";
      return Response.json({
        events: closed && tail ? [{ sequence: 1, message: { method } }] : [],
        closed,
      });
    });
    const runtime = await openFixture(fetcher as typeof fetch, config);
    const delivered: unknown[] = [];
    const result = (async () => {
      for await (const message of runtime.messages) {
        delivered.push(message.method);
        if (message.method === "turn/completed") break;
      }
    })().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12000);
    if (expectFailure)
      expect(await result).toMatchObject({
        message: expect.stringContaining(
          outcome === "unknown" ? "ROST_NATIVE_INTERRUPTED" : "ROST_MODEL_OUTPUT_LIMIT",
        ),
      });
    else expect(await result).toBeUndefined();
    await runtime.close();
    if (tail)
      expect(delivered.at(-1)).toBe(
        tail === "terminal" ? "turn/completed" : "item/agentMessage/delta",
      );
    expect(reads).toEqual(
      closedAt <= 8000
        ? []
        : tail === "terminal"
          ? ["/v1/status", "/v2/status"]
          : ["/v1/status", "/v2/status", `/v2/status/${id}`],
    );
    expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  },
);

it.each([
  { method: "item/tool/call", closed: true, error: false },
  { method: "item/tool/requestUserInput", closed: true, error: false },
  { method: "item/tool/call", closed: false, error: true },
])("does not publish a queued $method after input closes", async ({ method, closed, error }) => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    return Response.json({
      closed,
      error,
      events: [
        { sequence: 1, message: { method: "item/agentMessage/delta" } },
        { sequence: 2, message: { id: 40, method } },
      ],
    });
  });
  const runtime = await openFixture(fetcher as typeof fetch);
  const delivered: unknown[] = [];
  try {
    await expect(
      (async () => {
        for await (const event of runtime.messages) delivered.push(event);
      })(),
    ).rejects.toThrow("ROST_NATIVE_INTERRUPTED");
    expect(delivered).toEqual([{ method: "item/agentMessage/delta" }]);
    await expect(runtime.send({ method: "turn/start" })).rejects.toThrow("ROST_NATIVE_INTERRUPTED");
  } finally {
    await runtime.close();
  }
  expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET", "DELETE"]);
});

it.each(["errored", "clean EOF"])(
  "drains buffered %s notifications without posting input",
  async (kind) => {
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
      if (init.method === "DELETE") return Response.json({ closed: true });
      const offset = Number(new URL(url).searchParams.get("after"));
      const method = offset === 0 ? "item/agentMessage/delta" : "turn/completed";
      return Response.json({
        error: kind === "errored",
        inputClosed: kind === "clean EOF",
        closed: offset === 1,
        events: [{ sequence: offset + 1, message: { method } }],
      });
    });
    const runtime = await openFixture(fetcher as typeof fetch);
    const observed: unknown[] = [];
    try {
      for await (const frame of runtime.messages) {
        observed.push(frame.method);
        if (frame.method === "turn/completed") break;
        await expect(runtime.send({ method: "turn/steer" })).rejects.toThrow(
          "ROST_NATIVE_INTERRUPTED",
        );
      }
      expect(observed).toEqual(["item/agentMessage/delta", "turn/completed"]);
    } finally {
      await runtime.close();
    }
    expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual([
      "POST",
      "GET",
      "GET",
      "DELETE",
    ]);
  },
);

it("never dispatches a queued tool in the first batch after clean EOF", async () => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    return Response.json({
      error: false,
      closed: false,
      inputClosed: true,
      events: [{ sequence: 1, message: { id: 42, method: "item/tool/call" } }],
    });
  });
  const runtime = await openFixture(fetcher as typeof fetch);
  const runTool = vi.fn();
  try {
    await expect(
      (async () => {
        for await (const frame of runtime.messages) {
          if (frame.method === "item/tool/call") runTool();
          break;
        }
      })(),
    ).rejects.toThrow("ROST_NATIVE_INTERRUPTED");
    expect(runTool).not.toHaveBeenCalled();
  } finally {
    await runtime.close();
  }
  expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET", "DELETE"]);
});

it("reconnects a lost read at the same cursor without posting input again", async () => {
  vi.useFakeTimers();
  const cursors: string[] = [];
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    cursors.push(url);
    if (cursors.length === 2) throw new TypeError("fetch failed");
    const sequence = cursors.length === 1 ? 1 : 2;
    return Response.json({
      events: [{ sequence, message: { step: sequence } }],
      closed: sequence === 2,
    });
  });
  const runtime = await openFixture(fetcher as typeof fetch);
  const events = (async () => {
    const result = [];
    for await (const message of runtime.messages) result.push(message);
    return result;
  })();
  await vi.advanceTimersByTimeAsync(300);
  expect(await events).toEqual([{ step: 1 }, { step: 2 }]);
  expect(cursors.map((url) => new URL(url).search)).toEqual(["?after=0", "?after=1", "?after=1"]);
  await runtime.close();
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

it("cancels an outstanding poll even with the idle timer disabled", async () => {
  vi.useFakeTimers();
  vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "0");
  const polling = deferred<AbortSignal>();
  const fetcher = vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") {
      expect(init.signal?.aborted).toBe(false);
      return Response.json({ closed: true });
    }
    const signal = init.signal!;
    polling.resolve(signal);
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const runtime = await openFixture(fetcher as typeof fetch);
  const next = runtime.messages[Symbol.asyncIterator]().next();
  const readSignal = await polling.promise;
  await vi.advanceTimersByTimeAsync(180_001);
  expect(readSignal.aborted).toBe(false);
  await runtime.close();
  expect(readSignal.aborted).toBe(true);
  expect((await next).done).toBe(true);
  expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET", "DELETE"]);
});

it("bounds repeated empty polls and cancels an in-flight poll on idle", async () => {
  vi.useFakeTimers();
  vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "200");
  let polls = 0;
  let readSignal: AbortSignal | undefined;
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") {
      expect(init.signal?.aborted).toBe(false);
      return Response.json({ closed: true });
    }
    if (++polls === 1) return Response.json({ events: [] });
    readSignal = init.signal!;
    const signal = readSignal;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const runtime = await openFixture(fetcher as typeof fetch);
  const next = runtime.messages[Symbol.asyncIterator]()
    .next()
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(201);
  const abortedWhileWaiting = readSignal?.aborted;
  await runtime.close();
  expect(await next).toMatchObject({
    message: expect.stringContaining("ROST_RUNTIME_STREAM_IDLE"),
  });
  expect(abortedWhileWaiting).toBe(true);
  expect(polls).toBe(2);
  expect(
    fetcher.mock.calls.filter(([, init]) => init.method !== "GET").map(([, init]) => init.method),
  ).toEqual(["POST", "DELETE"]);
});

it("does not count time that the caller spends handling an event as stream silence", async () => {
  vi.useFakeTimers();
  vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "200");
  let sequence = 0;
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    return Response.json({ events: [{ sequence: ++sequence, message: { step: sequence } }] });
  });
  const runtime = await openFixture(fetcher as typeof fetch);
  const iterator = runtime.messages[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toEqual({ step: 1 });
  await vi.advanceTimersByTimeAsync(2000);
  expect((await iterator.next()).value).toEqual({ step: 2 });
  await iterator.return?.();
  await runtime.close();
});
