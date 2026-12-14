import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { managedModelPhase, openComputerRuntime } from "./codex-transport.mjs";

const inference = "https://fixture-gateway.invalid/v1";
const supervisor = "https://fixture-supervisor.invalid";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(["missing", "v1", "v2", "v2-drain-timeout", "v2-completed-without-codex", "v2-foreign", "v2-ambiguous", "v2-unavailable"])(
  "December timeout through the packaged worker: %s", async (mode) => {
  const report = JSON.parse(readFileSync(process.env.ROST_GATEWAY_SMOKE_REPORT!, "utf8"));
  expect(report.schema).toBe("rost/gateway-status-smoke/v1");
  expect(report.samples.map(({ elapsedMs, status }: { elapsedMs: number; status: { remainingMs: number } }) =>
    [elapsedMs, status.remainingMs])).toEqual([
    [0, 300_000], [180_000, 120_000], [300_000, 0],
  ]);
  expect([report.httpStatus, report.errorCode, report.upstreamRequests]).toEqual([504, "INFERENCE_MODEL_WAIT_EXPIRED", 1]);
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  vi.stubEnv("CODEX_INFERENCE_BASE_URL", inference);
  vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "180000");
  const versioned = mode.startsWith("v2");
  const supervisorSilent = ["v2-drain-timeout", "v2-completed-without-codex", "v2-foreign"].includes(mode);
  const receipt = report.v2Terminal;
  const nativeTerminal = { method: "turn/completed", params: { threadId: "fixture-thread",
    turn: { id: "fixture-turn", status: "failed", error: { code: report.errorCode } } } };
  const statusPaths: string[] = [];
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const elapsed = performance.now();
    if (new URL(url).origin === new URL(inference).origin) {
      expect(init).toMatchObject({ method: "GET", headers: { authorization: "Bearer fixture" }, redirect: "error" });
      const { pathname } = new URL(url);
      statusPaths.push(pathname);
      if (pathname === "/v1/status") {
        if (mode === "missing") return new Response(null, { status: 404 });
        const { status } = report.samples[0];
        return Response.json(elapsed < 300_000 ? { ...status, remainingMs: 300_000 - Math.floor(elapsed) } : { phase: "idle" },
          versioned ? { headers: { "X-Rost-Inference-Status-Version": "2" } } : undefined);
      }
      if (pathname === "/v2/status") {
        if (mode === "v2-ambiguous") return Response.json({ schema: receipt.schema, state: "ambiguous" });
        if (mode === "v2-unavailable") return new Response(null, { status: 503 });
      } else {
        expect(pathname).toBe(`/v2/status/${receipt.requestId}`);
        if (mode === "v2-foreign") return Response.json({ ...receipt, requestId: "1".repeat(36),
          error: { code: "INFERENCE_MODEL_NOT_FOUND" } });
      }
      const terminal = mode === "v2-completed-without-codex" ? { ...receipt, outcome: "completed", error: undefined } : receipt;
      return Response.json(elapsed < 300_000 ? { schema: receipt.schema, state: "active", phase: "connecting",
        requestId: receipt.requestId, remainingMs: 300_000 - Math.floor(elapsed) } : terminal);
    }
    expect(new URL(url).origin).toBe(supervisor);
    if (init.method === "POST") return Response.json({ id: "a".repeat(36) });
    if (init.method === "DELETE") return Response.json({ closed: true });
    const events = elapsed < 300_000 || supervisorSilent ? [] : [{ sequence: 1, message: nativeTerminal }];
    return Response.json({ events, closed: events.length > 0 });
  });
  const runtime = await openComputerRuntime(supervisor, "fixture-supervisor",
    { kind: "docker", id: "computer", botId: "bot", providerRef: "fixture" },
    { model: "fixture", runtime: "codex", runId: "run", capability: "fixture", inferenceBaseUrl: inference },
    { operationId: "operation", traceId: "trace", spaceId: "space", userId: "user", botId: "bot", runId: "run",
      signal: new AbortController().signal }, fetcher as typeof fetch);
  const messages: unknown[] = [];
  let settledAt = -1;
  const outcome = (async () => {
    for await (const message of runtime.messages) {
      messages.push(message);
      if (message.method === "turn/completed") break;
    }
  })().catch((error: unknown) => error).finally(() => { settledAt = performance.now(); });
  await vi.advanceTimersByTimeAsync(311_000);
  if (mode === "v1" || mode === "v2") {
    expect(await outcome).toBeUndefined();
    expect(settledAt).toBe(300_000);
    expect(messages).toEqual([{ [managedModelPhase]: "waiting_provider" }, nativeTerminal]);
  } else if (supervisorSilent) {
    const expected = mode === "v2-completed-without-codex" ? "ROST_RUNTIME_STREAM_IDLE" : "ROST_RUNTIME_MODEL_WAIT_EXPIRED";
    expect(await outcome).toMatchObject({ message: expect.stringContaining(expected) });
    expect(settledAt).toBe(310_000);
    expect(messages).toEqual([{ [managedModelPhase]: "waiting_provider" }]);
  } else {
    expect(await outcome).toMatchObject({ message: expect.stringContaining("ROST_RUNTIME_STREAM_IDLE") });
    expect(settledAt).toBe(180_000);
    expect(messages).toEqual([]);
  }
  if (versioned) {
    expect(statusPaths.filter((path) => path === "/v1/status")).toHaveLength(1);
    expect(statusPaths).toContain("/v2/status");
    expect(statusPaths.includes(`/v2/status/${receipt.requestId}`)).toBe(mode === "v2" || supervisorSilent);
  }
  await runtime.close();
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});
