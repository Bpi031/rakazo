import { abortableDelay, deadlineSignal } from "@rakazo/core";
import { MAX_FRAME_BYTES } from "./codex-protocol-wire.mjs";
import { modelStreamIdleTimeoutMs } from "./runtime/pi/pi-runtime-limits.js";

export const managedModelPhase = Symbol("managed-model-phase");
const modelPhases = new Set(["queued", "waiting_provider", "checking_reply"]);
const modelWaitMaxMs = 380_000;
const drainMs = 10_000;

class SessionHttpError extends Error {
  constructor(status) {
    super(`Computer runtime request failed: ${status}`);
    this.status = status;
  }
}

function gatewayStatusUrl(base) {
  if (typeof base !== "string" || base !== process.env.CODEX_INFERENCE_BASE_URL) return;
  const url = URL.parse(base);
  if (
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname.replace(/\/$/, "") !== "/v1"
  )
    return;
  return new URL("/v1/status", url);
}

async function readJson(response, limit) {
  const reader = response.body?.getReader();
  let bytes = 0;
  const chunks = [];
  if (!reader) throw new Error("Empty computer runtime response");
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.length;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error("Computer runtime response exceeds cap");
      }
      chunks.push(Buffer.from(item.value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function openComputerRuntime(
  base,
  token,
  computer,
  request,
  context,
  fetcher = fetch,
) {
  if (
    computer.kind !== "docker" ||
    !context.userId ||
    !context.spaceId ||
    !context.botId ||
    computer.botId !== context.botId ||
    request.runId !== context.runId ||
    request.runtime !== "codex"
  )
    throw new Error("Invalid runtime computer scope");
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "x-rakazo-bot-id": computer.botId,
    "x-rakazo-space-id": context.spaceId,
    "x-rakazo-user-id": context.userId,
    "x-rakazo-run-id": request.runId,
  };
  const root = `${base.replace(/\/$/, "")}/computers/${encodeURIComponent(computer.id)}/agent-sessions`;
  const stop = new AbortController();
  const activeSignal = context.signal
    ? AbortSignal.any([context.signal, stop.signal])
    : stop.signal;
  let closed = false,
    poll = false;
  const call = async (url, method, body, signal = activeSignal) => {
    const response = await fetcher(url, {
      method,
      headers,
      redirect: "error",
      signal: deadlineSignal(15000, signal),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SessionHttpError(response.status);
    }
    return readJson(response, MAX_FRAME_BYTES);
  };
  const started = await call(root, "POST", request);
  if (typeof started.id !== "string" || !/^[a-f0-9-]{36}$/.test(started.id))
    throw new Error("Invalid computer session identity");
  const url = `${root}/${started.id}`;
  const idleMs = modelStreamIdleTimeoutMs();
  let statusUrl = gatewayStatusUrl(request.inferenceBaseUrl);
  const readStatus = async () => {
    if (!statusUrl) return;
    try {
      const response = await fetcher(statusUrl.href, {
        method: "GET",
        headers: { authorization: `Bearer ${request.capability}` },
        redirect: "error",
        signal: deadlineSignal(1500, activeSignal),
      });
      if (!response.ok) {
        // Older gateways can be rolled back independently. No capability leaves the configured host.
        if (response.status === 404) statusUrl = undefined;
        await response.body?.cancel();
        return;
      }
      const data = await readJson(response, 1024);
      if (data?.phase === "idle") return data;
      if (
        modelPhases.has(data?.phase) &&
        /^[a-f0-9-]{36}$/.test(data?.requestId ?? "") &&
        Number.isInteger(data?.remainingMs) &&
        data.remainingMs >= 0 &&
        data.remainingMs <= modelWaitMaxMs
      ) {
        return data;
      }
    } catch {
      // A failed status read supplies no evidence of active provider work.
    }
  };
  // Arm only while reading; the caller may be executing a tool between events.
  const waitForBatch = async function* (cursor) {
    const start = performance.now();
    let deadline = idleMs ? start + idleMs : Infinity;
    let nextStatusAt = start + Math.min(8000, idleMs ? idleMs / 2 : 8000);
    let modelDeadline;
    let requestId;
    const observedRequests = new Set();
    // Compaction followed by inference may be quiet across two distinct requests.
    const quietModelLimit = start + 2 * modelWaitMaxMs;
    let phase;
    let failures = 0;
    let settling = false;
    const expired = () =>
      new Error(
        modelDeadline !== undefined && !settling
          ? "ROST_RUNTIME_MODEL_WAIT_EXPIRED: The inference gateway did not finish within its request deadline."
          : "ROST_RUNTIME_STREAM_IDLE: The bot's computer stopped sending agent events.",
      );
    while (!closed) {
      activeSignal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw expired();
      const idle = new AbortController();
      const timer = Number.isFinite(remaining)
        ? setTimeout(() => idle.abort(), remaining)
        : undefined;
      let result;
      try {
        result = await call(
          `${url}?after=${cursor}`,
          "GET",
          undefined,
          AbortSignal.any([activeSignal, idle.signal]),
        );
      } catch (error) {
        if (closed) return;
        activeSignal.throwIfAborted();
        if (idle.signal.aborted || performance.now() >= deadline) throw expired();
        const transient =
          error instanceof TypeError ||
          error?.name === "TimeoutError" ||
          (error instanceof SessionHttpError && [502, 503, 504].includes(error.status));
        // Re-read the same cursor, never repeat a POST or open a second session.
        if (!transient) throw error;
        if (++failures > 3)
          throw new Error(
            "ROST_RUNTIME_CONNECTION_LOST: Could not reconnect to the same bot session.",
          );
        await abortableDelay(250 * failures, activeSignal);
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (closed) return;
      failures = 0;
      if (!Array.isArray(result?.events) || result.events.length > 128)
        throw new Error("Invalid runtime event batch");
      if (result.events.length || result.error || result.closed) return result;

      if (statusUrl && performance.now() >= nextStatusAt) {
        const lookupStarted = performance.now();
        const status = await readStatus();
        if (closed) return;
        activeSignal.throwIfAborted();
        nextStatusAt = performance.now() + 2500;
        if (status?.phase === "idle" && modelDeadline !== undefined) {
          settling = true;
          deadline = Math.min(deadline, performance.now() + drainMs);
        } else if (status && status.phase !== "idle") {
          if (status.requestId !== requestId && !observedRequests.has(status.requestId)) {
            observedRequests.add(status.requestId);
            requestId = status.requestId;
            modelDeadline = undefined;
            settling = false;
            phase = undefined;
          }
          if (status.requestId !== requestId || settling) continue;
          const nextDeadline = Math.min(quietModelLimit, lookupStarted + status.remainingMs);
          modelDeadline = Math.min(modelDeadline ?? nextDeadline, nextDeadline);
          // A fresh status documents a finite request, not a renewable heartbeat.
          deadline = modelDeadline + drainMs;
          if (status.phase !== phase && status.remainingMs > 0) {
            phase = status.phase;
            yield { [managedModelPhase]: phase };
          }
        }
      }
      await abortableDelay(Math.max(0, Math.min(100, deadline - performance.now())), activeSignal);
    }
  };
  return {
    async send(message) {
      if (closed) throw new Error("Computer runtime input session is closed");
      const bytes = Buffer.byteLength(JSON.stringify(message));
      if (bytes > MAX_FRAME_BYTES / 2)
        throw new Error(
          `ROST_RUNTIME_INPUT_FRAME_LIMIT: ${bytes} bytes exceeds ${MAX_FRAME_BYTES / 2}. Use bounded tool summaries/pages; inspect owned job state before retrying. No automatic numerical retry occurred.`,
        );
      await call(url, "POST", message);
    },
    messages: {
      async *[Symbol.asyncIterator]() {
        if (poll) throw new Error("Runtime transport has a single consumer");
        poll = true;
        let cursor = 0;
        while (!closed) {
          const result = yield* waitForBatch(cursor);
          if (!result || closed) return;
          for (const event of result.events) {
            if (closed) return;
            if (
              event.sequence !== cursor + 1 ||
              !event.message ||
              typeof event.message !== "object"
            )
              throw new Error("Runtime event sequence drift");
            cursor = event.sequence;
            yield event.message;
          }
          if (result.error) throw new Error("Computer runtime failed");
          if (result.closed) return;
        }
      },
    },
    async close() {
      if (closed) return;
      closed = true;
      stop.abort();
      // Cleanup must still run after the caller's turn signal was cancelled.
      await call(url, "DELETE", undefined, AbortSignal.timeout(10000));
    },
  };
}
