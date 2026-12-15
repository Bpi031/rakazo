import { abortableDelay, deadlineSignal } from "@rakazo/core";
import { gatewayStatusReader } from "./codex-gateway-status.mjs";
import { fitsSessionInput, SESSION_BATCH_BYTES } from "../../core/src/codex-media.mjs";
import { MAX_FRAME_BYTES, runtimeFailure } from "./codex-protocol-wire.mjs";
import { modelStreamIdleTimeoutMs } from "./runtime/pi/pi-runtime-limits.js";

export const managedModelPhase = Symbol("managed-model-phase");
const modelWaitMaxMs = 380_000;
const drainMs = 10_000;

class SessionHttpError extends Error {
  constructor(status) {
    super(`Computer runtime request failed: ${status}`);
    this.status = status;
  }
}

export function runtimePostMayHaveArrived(error) {
  return (
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    error?.name === "TimeoutError" ||
    (error instanceof SessionHttpError && [408, 502, 503, 504].includes(error.status))
  );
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
  let closed = false;
  let poll = false;
  let inputEnded = false;
  const inputClosed = () =>
    new Error("ROST_NATIVE_INTERRUPTED: The computer stopped accepting agent input.");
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
    return readJson(response, method === "GET" ? SESSION_BATCH_BYTES : MAX_FRAME_BYTES);
  };
  const started = await call(root, "POST", request);
  if (typeof started.id !== "string" || !/^[a-f0-9-]{36}$/.test(started.id))
    throw new Error("Invalid computer session identity");
  const url = `${root}/${started.id}`;
  const idleMs = modelStreamIdleTimeoutMs();
  let statusCutoff = 0;
  const readStatus = gatewayStatusReader({
    base: request.inferenceBaseUrl,
    configuredBase: process.env.CODEX_INFERENCE_BASE_URL,
    capability: request.capability,
    fetcher,
    readJson,
    maxRemainingMs: modelWaitMaxMs,
    deadline: () =>
      deadlineSignal(Math.max(1, Math.ceil(statusCutoff - performance.now())), activeSignal),
  });
  const unknownDelivery = () =>
    new Error("ROST_NATIVE_INTERRUPTED: Model reply delivery could not be verified.");
  const statusFailure = (status) => {
    if (status?.phase === "unknown") return unknownDelivery();
    if (status?.phase !== "terminal" || status.outcome === "completed") return;
    return status.code ? runtimeFailure({ code: status.code }) : unknownDelivery();
  };
  // Arm only while reading; the caller may be executing a tool between events.
  const drainBatch = async function* (cursor) {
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
    let receiptUnknown = false;
    let terminalFailure;
    const expired = () =>
      terminalFailure ??
      (receiptUnknown ? unknownDelivery() : undefined) ??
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
      activeSignal.throwIfAborted();
      failures = 0;
      if (!Array.isArray(result?.events) || result.events.length > 128)
        throw new Error("Invalid runtime event batch");
      inputEnded ||= result.inputClosed === true || result.closed === true || result.error === true;
      for (const event of result.events) {
        if (closed) return;
        activeSignal.throwIfAborted();
        if (event.sequence !== cursor + 1 || !event.message || typeof event.message !== "object")
          throw new Error("Runtime event sequence drift");
        // Buffered notifications can prove completion. A queued server request
        // still needs a live computer before it can cause any new work.
        if (inputEnded && event.message.id !== undefined && event.message.method !== undefined)
          throw inputClosed();
        cursor = event.sequence;
        yield event.message;
      }
      if (closed) return;
      if (result.closed || (inputEnded && !result.events.length)) {
        if (terminalFailure) throw terminalFailure;
        // A native terminal frame takes precedence if the consumer already stopped.
        if (readStatus && performance.now() < deadline) {
          statusCutoff = Math.min(deadline, performance.now() + 1500);
          const receipt = await readStatus({ terminalOnly: true });
          if (closed) return;
          activeSignal.throwIfAborted();
          const failure = statusFailure(receipt);
          if (failure) throw failure;
        }
        if (result.error) throw new Error("Computer runtime failed");
        return;
      }
      if (result.events.length) return cursor;

      if (readStatus && performance.now() >= nextStatusAt) {
        const lookupStarted = performance.now();
        statusCutoff = Math.min(deadline, lookupStarted + 1500);
        const status = await readStatus();
        if (closed) return;
        activeSignal.throwIfAborted();
        if (performance.now() >= deadline) throw expired();
        nextStatusAt = performance.now() + 2500;
        if (status?.phase === "terminal") {
          receiptUnknown = false;
          settling = true;
          deadline = Math.min(deadline, performance.now() + drainMs);
          terminalFailure ??= statusFailure(status);
        } else if (status?.phase === "unknown") {
          receiptUnknown = true;
        } else if (status?.phase === "idle" && modelDeadline !== undefined) {
          settling = true;
          deadline = Math.min(deadline, performance.now() + drainMs);
        } else if (status && status.phase !== "idle") {
          receiptUnknown = false;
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
    retireManagedModelStatus() {
      readStatus?.retire();
    },
    async send(message) {
      if (closed) throw new Error("Computer runtime input session is closed");
      if (inputEnded) throw inputClosed();
      const bytes = Buffer.byteLength(JSON.stringify(message));
      if (!fitsSessionInput(message, bytes))
        throw new Error(
          "ROST_RUNTIME_INPUT_FRAME_LIMIT: Agent message exceeds the transport budget. Use smaller batches. No automatic retry occurred.",
        );
      await call(url, "POST", message);
    },
    messages: {
      async *[Symbol.asyncIterator]() {
        if (poll) throw new Error("Runtime transport has a single consumer");
        poll = true;
        let cursor = 0;
        while (!closed) {
          const next = yield* drainBatch(cursor);
          if (next === undefined) return;
          cursor = next;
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
