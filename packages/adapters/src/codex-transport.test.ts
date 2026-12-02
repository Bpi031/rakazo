import type { AdapterContext, ComputerRef, RuntimeSessionRequest } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { managedModelPhase, openComputerRuntime } from "./codex-transport.mjs";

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
