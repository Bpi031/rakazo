const modelReplies = new Map([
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
]);

/** Classify runtime and native CLI failures without exposing raw diagnostics. */
export function nativeRunError(details: string): { summary: string; details: string } | null {
  const reason = details.trim();
  const [code = ""] = reason.split(":", 1);
  if (code === "ROST_NATIVE_REQUEST_INVALID") {
    return {
      summary: "Rakazo rejected a stale or invalid Codex request.",
      details:
        "Rakazo did not act on that request or restart the turn. Check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_CLAUDE_TOOL_SETUP") {
    return {
      summary: "Rakazo could not verify the tools available to Claude Code.",
      details:
        "Rakazo did not run any tools from the reply or repeat the turn. Ask the operator to check the Claude Code tool setup.",
    };
  }
  if (code === "ROST_CLAUDE_TOOL_DEFERRED" || code === "ROST_CLAUDE_TERMINAL_MISMATCH") {
    return {
      summary:
        code === "ROST_CLAUDE_TOOL_DEFERRED"
          ? "Claude Code deferred a tool, so Rakazo did not execute it."
          : "Rakazo could not verify that Claude Code finished its reply.",
      details:
        "Rakazo did not run any tools from the reply or repeat the turn. Check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_NATIVE_TURN_MISMATCH") {
    return {
      summary: "The agent runtime returned a reply for a different request.",
      details:
        "Rakazo discarded the reply and did not replay the turn. Check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_MODEL_ROUTE_CHANGED" || code === "ROST_NATIVE_CONTEXT_RESET") {
    return {
      summary:
        code === "ROST_MODEL_ROUTE_CHANGED"
          ? "Rakazo blocked an unexpected model switch."
          : "The agent runtime unexpectedly changed the conversation history.",
      details:
        "Rakazo discarded the reply and did not replay the turn. Check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_NATIVE_PROVIDER_MISMATCH") {
    return {
      summary: "The saved agent session cannot use the current model connection.",
      details:
        "No automatic retry or model change was made. Ask the operator to check the model connection and check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_RUNTIME_RESTARTING") {
    return {
      summary: "The bot's agent runtime is shutting down or restarting.",
      details:
        "No automatic retry was made. Wait for the bot's computer to be available and check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_NATIVE_INTERRUPTED") {
    return {
      summary: "The previous agent turn was interrupted.",
      details:
        "Rakazo did not replay the interrupted turn. Check any existing roster job or saved output before sending a new request.",
    };
  }
  if (code === "ROST_RUNTIME_MODEL_WAIT_EXPIRED") {
    return {
      summary: "The model request did not finish in time.",
      details: "No automatic retry was made. Check any existing roster job before continuing.",
    };
  }
  if (code === "ROST_RUNTIME_STREAM_IDLE" || code === "ROST_RUNTIME_CONNECTION_LOST") {
    return {
      summary: "Rakazo stopped receiving updates from the bot's computer.",
      details:
        "No automatic retry was made. Check the bot's computer and any existing roster job before continuing.",
    };
  }
  if (code === "ROST_TOOL_DELIVERY_UNKNOWN") {
    return {
      summary: "Rakazo could not confirm that Codex received a tool result.",
      details:
        "The tool may already have run. No automatic retry was made. Check existing work and saved outputs before continuing.",
    };
  }
  if (code === "ROST_STEERING_REQUEUE_UNKNOWN") {
    return {
      summary: "Rakazo could not confirm that your follow-up was queued.",
      details: "Check the chat and any ongoing work before resending your message.",
    };
  }
  if (code === "ROST_STEERING_DELIVERY_UNKNOWN") {
    return {
      summary: "Rakazo could not confirm that Codex received your follow-up.",
      details:
        "Your message remains in the chat. Rakazo did not resend it. Check existing work before continuing.",
    };
  }
  if (
    reason === "Claude Code ended a reply without a stop reason." ||
    reason === "Claude Code returned conflicting stop reasons." ||
    reason === "Claude Code returned an invalid or repeated content block index." ||
    reason === "Claude Code ended a reply with incomplete content blocks." ||
    reason === "The model returned an unsupported stop reason."
  ) {
    return {
      summary: "Rakazo could not verify that the model finished its reply.",
      details: "No automatic retry was made. Check any existing roster job before continuing.",
    };
  }
  if (
    reason === "Authorized managed computer is required" ||
    reason === "Managed runtime sessions are not supported on this computer"
  ) {
    return {
      summary: "Rakazo could not open the bot's computer.",
      details:
        "The agent did not reach the model for this turn. Check the bot's computer connection and any existing job before retrying.",
    };
  }
  if (
    /^Computer runtime request failed: [45][0-9]{2}$/.test(reason) ||
    reason === "Computer runtime failed"
  ) {
    return {
      summary: "Rakazo could not communicate with the bot's computer.",
      details:
        "Check the computer connection and any existing roster job before continuing. This is not a model-provider error.",
    };
  }
  const summary = modelReplies.get(code);
  if (summary) {
    return {
      summary,
      details:
        "No automatic retry or model change was made. Check any existing roster job before continuing.",
    };
  }
  if (reason !== "Native session already owned" && !reason.startsWith("ROST_NATIVE_SESSION_BUSY:"))
    return null;
  return {
    summary: "Another agent turn was using this private session.",
    details:
      "ROST_NATIVE_SESSION_BUSY: Rakazo prevented overlapping agent turns. Check the current chat and owned job before continuing. This is not a model-provider failure and does not mean the roster solve failed.",
  };
}
