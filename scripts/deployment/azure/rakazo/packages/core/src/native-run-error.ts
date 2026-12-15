const modelReplies = new Map([
  ["ROST_MODEL_OUTPUT_LIMIT", "The model reached its output limit before finishing."],
  ["ROST_MODEL_RESPONSE_FILTERED", "The model service did not deliver a complete reply."],
  ["ROST_MODEL_RESPONSE_INVALID", "The model service returned a reply Rost could not use."],
  ["ROST_MODEL_REPLY_TOO_LARGE", "The model's reply exceeded the gateway size limit."],
  ["ROST_MODEL_IMAGE_BYTES", "The connected model service could not accept this image request. Try sending fewer images together."],
  ["ROST_MODEL_IMAGE_INVALID", "An image could not be read. Try attaching it again as a PNG, JPEG, or WebP."],
  ["ROST_IMAGE_ROUTE_UNAVAILABLE", "This model cannot read images. Choose a model that supports images."],
  ["ROST_MODEL_UNAVAILABLE", "Rost's model service is temporarily unavailable."],
  ["ROST_MODEL_CONTEXT_LIMIT", "This request is too large for the model."],
  ["ROST_MODEL_REQUEST_REJECTED", "The model service rejected the request after it was sent."],
  ["ROST_MODEL_NOT_FOUND", "The configured model or endpoint was not found."],
  ["ROST_RUNTIME_MODEL_WAIT_EXPIRED", "The model request did not finish in time."],
  ["ROST_MODEL_BUDGET", "The model service reached a credit or spending limit."],
  ["ROST_MODEL_RATE_LIMIT", "The model service reported a rate or capacity limit."],
]);

/** Classify managed Codex failures without exposing raw diagnostics. */
export function nativeRunError(details: string): { summary: string; details: string } | null {
  const [code = ""] = details.trim().split(":", 1);
  const summary = modelReplies.get(code);
  if (summary) {
    return {
      summary,
      details: "No automatic retry or model change was made. Check any existing roster job before continuing.",
    };
  }
  if (details.trim() !== 'Native session already owned' && !details.trim().startsWith('ROST_NATIVE_SESSION_BUSY:')) return null;
  return {
    summary: 'Another agent turn was using this private session.',
    details: 'ROST_NATIVE_SESSION_BUSY: Rakazo prevented overlapping agent turns. Check the current chat and owned job before continuing. This is not a model-provider failure and does not mean the roster solve failed.',
  };
}
