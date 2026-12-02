import { expect, it } from "vitest";
import { normalizeRunError } from "./run-error.js";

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
  [
    "ROST_RUNTIME_STREAM_IDLE: private diagnostic",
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
  ["ROST_MODEL_OUTPUT_LIMIT", "The model reached its output limit before finishing."],
  ["ROST_MODEL_RESPONSE_FILTERED", "The model service did not deliver a complete reply."],
  ["ROST_MODEL_RESPONSE_INVALID", "The model service returned a reply Rost could not use."],
  ["ROST_MODEL_UNAVAILABLE", "Rost's model service is temporarily unavailable."],
  ["ROST_MODEL_CONTEXT_LIMIT", "This request is too large for the model."],
])("reports %s with a safe summary and no retry", (code, summary) => {
  const result = normalizeRunError(`${code}: private diagnostic`);
  expect(result.summary).toBe(summary);
  expect(result.details).toContain("No automatic retry");
  expect(result.details).not.toContain("private diagnostic");
});
