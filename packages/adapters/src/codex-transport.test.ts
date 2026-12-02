import type { AdapterContext, ComputerRef, RuntimeSessionRequest } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { openComputerRuntime } from "./codex-transport.mjs";

function openFixture(fetcher: typeof fetch) {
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
    inferenceBaseUrl: "https://provider.invalid",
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
