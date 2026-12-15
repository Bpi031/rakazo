import { expect, it } from "vitest";
import { normalizeRunError } from "./run-error.js";

it.each([
  ["ROST_CLAUDE_TERMINAL_MISMATCH", "Rakazo could not verify that Claude Code finished its reply."],
  ["ROST_CLAUDE_TOOL_DEFERRED", "Claude Code deferred a tool, so Rakazo did not execute it."],
])("explains %s without exposing deferred arguments or suggesting replay", (code, summary) => {
  const result = normalizeRunError(`${code}: private tool input`);
  expect(result.summary).toBe(summary);
  expect(result.details).toContain("did not run any tools from the reply or repeat the turn");
  expect(result.details).not.toContain("private tool input");
  expect(result.recovery).toBeUndefined();
});

it("reports a stale CLI request without suggesting a replay or model switch", () => {
  const result = normalizeRunError("ROST_NATIVE_REQUEST_INVALID: private request detail");
  expect(result.summary).toBe("Rakazo rejected a stale or invalid Codex request.");
  expect(result.details).toContain("did not act on that request or restart the turn");
  expect(result.details).not.toContain("private request detail");
  expect(result.recovery).toBeUndefined();
});

it("reports a Claude tool setup failure without exposing the inventory", () => {
  const result = normalizeRunError("ROST_CLAUDE_TOOL_SETUP: private inventory");
  expect(result.summary).toBe("Rakazo could not verify the tools available to Claude Code.");
  expect(result.details).not.toContain("private inventory");
  expect(result.recovery).toBeUndefined();
});

it.each([
  "Native session already owned",
  "ROST_NATIVE_SESSION_BUSY: Another owned agent turn is using this private session.",
])("classifies local ownership contention without blaming the provider: %s", (details) => {
  expect(normalizeRunError(details)).toMatchObject({
    summary: "Another agent turn was using this private session.",
  });
  expect(normalizeRunError(details).details).toContain("does not mean the roster solve failed");
});
it("does not relabel unrelated provider failures", () => {
  expect(normalizeRunError("unrelated failure").summary).toBe(
    "The model provider returned an error.",
  );
});
it.each([
  ["ROST_MODEL_ROUTE_CHANGED", "Rakazo blocked an unexpected model switch."],
  ["ROST_NATIVE_CONTEXT_RESET", "The agent runtime unexpectedly changed the conversation history."],
  ["ROST_NATIVE_TURN_MISMATCH", "The agent runtime returned a reply for a different request."],
])("reports %s without releasing native details or suggesting a model change", (code, summary) => {
  const result = normalizeRunError(`${code}: private diagnostic`);
  expect(result.summary).toBe(summary);
  expect(result.details).toContain("did not replay");
  expect(result.details).not.toContain("private diagnostic");
  expect(result.recovery).toBeUndefined();
});
it("explains an interrupted native turn without replay or model recovery", () => {
  const result = normalizeRunError("ROST_NATIVE_INTERRUPTED: private diagnostic");
  expect(result.summary).toBe("The previous agent turn was interrupted.");
  expect(result.details).toContain("did not replay");
  expect(result.details).toContain("existing roster job");
  expect(result.details).not.toContain("private diagnostic");
  expect(result.recovery).toBeUndefined();
});
it.each([
  [
    "ROST_NATIVE_PROVIDER_MISMATCH",
    "The saved agent session cannot use the current model connection.",
  ],
  ["ROST_RUNTIME_RESTARTING", "The bot's agent runtime is shutting down or restarting."],
])(
  "reports the local restart or resume rejection %s with recovery context only",
  (code, summary) => {
    const result = normalizeRunError(`${code}: private diagnostic`);
    expect(result.summary).toBe(summary);
    expect(result.details).toContain("No automatic retry");
    expect(result.details).toContain("existing roster job");
    expect(result.details).not.toContain("private diagnostic");
    expect(result.recovery).toBeUndefined();
  },
);
it.each([
  [
    "ROST_RUNTIME_STREAM_IDLE: private diagnostic",
    "Rakazo stopped receiving updates from the bot's computer.",
  ],
  [
    "ROST_RUNTIME_MODEL_WAIT_EXPIRED: private diagnostic",
    "The model request did not finish in time.",
  ],
  [
    "ROST_RUNTIME_CONNECTION_LOST: private diagnostic",
    "Rakazo stopped receiving updates from the bot's computer.",
  ],
  [
    "Claude Code ended a reply without a stop reason.",
    "Rakazo could not verify that the model finished its reply.",
  ],
  [
    "The model returned an unsupported stop reason.",
    "Rakazo could not verify that the model finished its reply.",
  ],
])("does not report %s as a generic provider error", (failure, summary) => {
  const result = normalizeRunError(failure);
  expect(result.summary).toBe(summary);
  expect(result.details).toContain("No automatic retry");
  expect(result.details).not.toContain("private diagnostic");
  expect(result.recovery).toBeUndefined();
});
it("warns not to repeat work when delivery of a completed tool result is unconfirmed", () => {
  const result = normalizeRunError("ROST_TOOL_DELIVERY_UNKNOWN: private diagnostic");
  expect(result.summary).toBe("Rakazo could not confirm that Codex received a tool result.");
  expect(result.details).toContain("The tool may already have run.");
  expect(result.details).toContain("No automatic retry");
  expect(result.details).not.toContain("private diagnostic");
  expect(result.recovery).toBeUndefined();
});
it.each([
  "Computer runtime request failed: 409",
  "Computer runtime request failed: 503",
  "Computer runtime failed",
])("identifies a local transport failure without blaming the provider: %s", (failure) => {
  expect(normalizeRunError(failure)).toMatchObject({
    summary: "Rakazo could not communicate with the bot's computer.",
  });
});
it.each([
  "Authorized managed computer is required",
  "Managed runtime sessions are not supported on this computer",
])("shows a local computer startup error for %s", (details) => {
  const error = normalizeRunError(details);
  expect(error.summary).toBe("Rakazo could not open the bot's computer.");
  expect(error.details).toContain("The agent did not reach the model");
  expect(error.recovery).toBeUndefined();
});
it.each([
  ["ROST_MODEL_RUNTIME", "Rakazo could not finish the agent turn."],
  ["ROST_INFERENCE_BUDGET", "Rost reached its configured model usage allowance."],
  ["ROST_INFERENCE_AUTH", "The model connection could not authorize this request."],
  ["ROST_INFERENCE_REQUEST_REJECTED", "The gateway rejected the model request before sending it."],
  [
    "ROST_MODEL_IMAGE_BYTES",
    "The connected model service could not accept this image request. Try sending fewer images together.",
  ],
  [
    "ROST_MODEL_IMAGE_INVALID",
    "An image could not be read. Try attaching it again as a PNG, JPEG, or WebP.",
  ],
  [
    "ROST_IMAGE_ROUTE_UNAVAILABLE",
    "This model cannot read images. Choose a model that supports images.",
  ],
  ["ROST_MODEL_OUTPUT_LIMIT", "The model reached its output limit before finishing."],
  ["ROST_MODEL_RESPONSE_FILTERED", "The model service did not deliver a complete reply."],
  ["ROST_MODEL_RESPONSE_INVALID", "The model service returned a reply Rost could not use."],
  ["ROST_MODEL_REPLY_TOO_LARGE", "The model's reply exceeded the gateway size limit."],
  ["ROST_MODEL_UNAVAILABLE", "Rost's model service is temporarily unavailable."],
  ["ROST_MODEL_CONTEXT_LIMIT", "This request is too large for the model."],
  ["ROST_MODEL_REQUEST_REJECTED", "The model service rejected the request after it was sent."],
  ["ROST_MODEL_NOT_FOUND", "The configured model or endpoint was not found."],
  ["ROST_MODEL_BUDGET", "The model service reached a credit or spending limit."],
  ["ROST_MODEL_RATE_LIMIT", "The model service reported a rate or capacity limit."],
])("reports %s with a safe summary and no retry", (code, summary) => {
  const result = normalizeRunError(`${code}: private diagnostic`);
  expect(result.summary).toBe(summary);
  expect(result.details).toContain("No automatic retry");
  expect(result.details).not.toContain("private diagnostic");
});
it("reports a failed follow-up handoff without exposing database details", () => {
  const result = normalizeRunError("ROST_STEERING_REQUEUE_UNKNOWN: private diagnostic");
  expect(result.summary).toBe("Rakazo could not confirm that your follow-up was queued.");
  expect(result.details).not.toContain("private diagnostic");
});
it("describes ambiguous steering without exposing the underlying transport error", () => {
  expect(normalizeRunError("ROST_STEERING_DELIVERY_UNKNOWN: private diagnostic")).toMatchObject({
    summary: "Rakazo could not confirm that Codex received your follow-up.",
    details: expect.stringContaining("Rakazo did not resend it"),
  });
});
