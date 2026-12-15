// Used by both the native Rakazo worker and the pinned legacy build overlay.
const schema = "rost/gateway-request-status/v2";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const v1Phases = new Set(["queued", "waiting_provider", "checking_reply"]);
const v2Phases = new Map([
  ["queued", "queued"],
  ["connecting", "waiting_provider"],
  ["awaiting_event", "waiting_provider"],
  ["streaming", "waiting_provider"],
  ["checking_reply", "checking_reply"],
  ["publishing", "checking_reply"],
]);
const terminalOutcomes = new Set([
  "completed",
  "incomplete",
  "failed",
  "cancelled",
  "rejected",
  "outcome_unknown",
]);
const modelCodes = new Set([
  "INFERENCE_MODEL_WAIT_EXPIRED",
  "INFERENCE_UNAVAILABLE",
  "INFERENCE_OUTPUT_LIMIT",
  "INFERENCE_RESPONSE_FILTERED",
  "INFERENCE_REPLY_BYTES",
  "INFERENCE_RESPONSE_INVALID",
  "INFERENCE_REQUEST_AUTH",
  "INFERENCE_REQUEST_INVALID",
  "INFERENCE_UPSTREAM_REQUEST_INVALID",
  "INFERENCE_MODEL_NOT_FOUND",
  "INFERENCE_COOLDOWN",
  "INFERENCE_CONTEXT_LIMIT",
  "INFERENCE_CONTEXT_BYTES",
  "INFERENCE_CREDITS",
]);

export function gatewayStatusReader({
  base,
  configuredBase,
  capability,
  fetcher,
  readJson,
  deadline,
  maxRemainingMs,
}) {
  if (
    typeof base !== "string" ||
    base !== configuredBase ||
    typeof capability !== "string" ||
    !capability ||
    capability.length > 4096
  )
    return;
  const origin = URL.parse(base);
  if (
    !origin ||
    !["https:", "http:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname.replace(/\/$/, "") !== "/v1"
  )
    return;

  let version;
  let tracked;
  let legacyTracked;
  const retired = new Set();
  const read = async (path) => {
    const response = await fetcher(new URL(path, origin).href, {
      method: "GET",
      headers: { authorization: `Bearer ${capability}` },
      redirect: "error",
      signal: deadline(),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { code: response.status };
    }
    return {
      value: await readJson(response, 1024),
      advertised: response.headers.get("X-Rost-Inference-Status-Version"),
    };
  };
  const hasBudget = (value) =>
    Number.isInteger(value?.remainingMs) &&
    value.remainingMs >= 0 &&
    value.remainingMs <= maxRemainingMs;
  const poll = async ({ terminalOnly = false } = {}) => {
    if (version === 0 || (terminalOnly && (version !== 2 || !tracked))) return;
    try {
      if (version !== 2) {
        const { code, value, advertised } = await read("/v1/status");
        if (code === 404) {
          version = 0;
          return;
        }
        if (code) return;
        if (advertised === "2") version = 2;
        else if (
          value?.phase === "idle" ||
          (v1Phases.has(value?.phase) &&
            /^[a-f0-9-]{36}$/.test(value.requestId ?? "") &&
            hasBudget(value) &&
            !retired.has(value.requestId))
        ) {
          if (value.phase !== "idle") legacyTracked = value.requestId;
          return value;
        } else return;
      }
      // Do not use v1's oldest-active choice after a gateway advertises v2.
      const { value } = await read(tracked ? `/v2/status/${tracked}` : "/v2/status");
      if (value?.schema !== schema) return;
      if (
        !terminalOnly &&
        value.state === "active" &&
        uuid.test(value.requestId ?? "") &&
        hasBudget(value) &&
        v2Phases.has(value.phase) &&
        !retired.has(value.requestId) &&
        (!tracked || value.requestId === tracked)
      ) {
        tracked = value.requestId;
        return {
          phase: v2Phases.get(value.phase),
          requestId: tracked,
          remainingMs: value.remainingMs,
        };
      }
      if (
        tracked &&
        value.state === "terminal" &&
        value.requestId === tracked &&
        terminalOutcomes.has(value.outcome)
      ) {
        if (value.outcome === "completed") tracked = undefined;
        const code = value.error?.code;
        return {
          phase: "terminal",
          outcome: value.outcome,
          code: modelCodes.has(code)
            ? code
            : code === "INFERENCE_TERMINAL_MISSING_OR_INVALID"
              ? "INFERENCE_RESPONSE_INVALID"
              : undefined,
        };
      }
      // An ambiguous, expired, missing or foreign receipt cannot extend the wait.
      if (tracked && value.state === "unknown" && value.requestId === tracked)
        return { phase: "unknown", requestId: tracked };
      if (!tracked && value.state === "idle") return { phase: "idle" };
    } catch {
      // Unreachable or malformed status is not evidence of progress or failure.
    }
  };
  return Object.assign(poll, {
    retire() {
      if (tracked) retired.add(tracked);
      if (legacyTracked) retired.add(legacyTracked);
      tracked = undefined;
      legacyTracked = undefined;
    },
  });
}
