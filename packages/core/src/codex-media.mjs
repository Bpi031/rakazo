// The transport is finite, but an inline image is not text, a tool summary or a control command.
export const SESSION_WIRE_BYTES = 32 * 1024 * 1024;
export const SESSION_BATCH_BYTES = SESSION_WIRE_BYTES + 64 * 1024;
const CONTROL_BYTES = 1024 * 1024;

function matchesImage(raw, mime) {
  switch (mime) {
    case "image/png":
      return raw.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case "image/jpeg":
      return raw[0] === 255 && raw[1] === 216;
    case "image/gif":
      return /^GIF8[79]a$/.test(raw.subarray(0, 6).toString());
    case "image/webp":
      return raw.subarray(0, 4).toString() === "RIFF" && raw.subarray(8, 12).toString() === "WEBP";
    default:
      return false;
  }
}

export function codexImages(images, allowed = false) {
  if (!images?.length) return [];
  if (!allowed)
    throw new Error(
      "ROST_IMAGE_ROUTE_UNAVAILABLE: Select an operator-qualified image model. No provider was changed.",
    );
  return images.flatMap((image) => {
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mimeType))
      throw new Error("ROST_MODEL_IMAGE_INVALID: Invalid image input");
    const raw =
      image.data instanceof Uint8Array
        ? Buffer.from(image.data)
        : typeof image.data === "string"
          ? Buffer.from(image.data, "base64")
          : null;
    const encoded = raw?.toString("base64");
    if (!raw?.length || (typeof image.data === "string" && encoded !== image.data))
      throw new Error("ROST_MODEL_IMAGE_INVALID: Invalid image bytes");
    if (!matchesImage(raw, image.mimeType))
      throw new Error("ROST_MODEL_IMAGE_INVALID: Image signature mismatch");
    return [
      { type: "text", text: "Attached image: " + String(image.name ?? "image").slice(0, 200) },
      { type: "image", url: `data:${image.mimeType};base64,${encoded}` },
    ];
  });
}

function imageBytes(parts) {
  if (!Array.isArray(parts)) return 0;
  let bytes = 0;
  for (const part of parts) {
    const url = part?.type === "image" ? part.url : part?.type === "inputImage" ? part.imageUrl : null;
    if (typeof url !== "string") continue;
    const prefix = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(url);
    if (!prefix) continue;
    const encoded = url.slice(prefix[0].length);
    if (encoded.length % 4 === 0 && matchesImage(Buffer.from(encoded.slice(0, 16), "base64"), prefix[1])
        && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
      bytes += encoded.length;
  }
  return bytes;
}

export function fitsToolReply(result, bytes) {
  return bytes <= SESSION_WIRE_BYTES - CONTROL_BYTES &&
    bytes - imageBytes(result.contentItems) <= CONTROL_BYTES / 2;
}

export function fitsSessionInput(frame, bytes) {
  if (bytes <= CONTROL_BYTES) return true;
  if (bytes > SESSION_WIRE_BYTES) return false;
  const parts = frame.method === "turn/start" || frame.method === "turn/steer"
    ? frame.params?.input
    : frame.method === undefined && frame.id !== undefined ? frame.result?.contentItems : null;
  return bytes - imageBytes(parts) <= CONTROL_BYTES;
}

// Codex echoes user input and dynamic tool output in item events and resumed threads.
function itemImages(item) {
  if (item?.type === "userMessage") return imageBytes(item.content);
  if (item?.type === "dynamicToolCall") return imageBytes(item.contentItems);
  return 0;
}

function turnImages(turn) {
  return Array.isArray(turn?.items) ? turn.items.reduce((n, item) => n + itemImages(item), 0) : 0;
}

function echoedBytes(frame) {
  if (frame.method === "item/started" || frame.method === "item/completed")
    return itemImages(frame.params?.item);
  if (frame.method === "turn/started" || frame.method === "turn/completed")
    return turnImages(frame.params?.turn);
  if (frame.method !== undefined) return 0;
  const turns = frame.result?.thread?.turns;
  return Array.isArray(turns)
    ? turns.reduce((n, turn) => n + turnImages(turn), 0)
    : turnImages(frame.result?.turn);
}

export function fitsSessionEvent(frame, limit) {
  const bytes = Buffer.byteLength(JSON.stringify(frame));
  return bytes <= limit || (bytes <= SESSION_WIRE_BYTES && bytes - echoedBytes(frame) <= limit);
}

export class SessionQueue {
  constructor() {
    this.events = [];
    this.bytes = 0;
    this.controlBytes = 0;
    this.sequence = 0;
    this.ack = 0;
    this.closed = false;
  }
  push(message, wireBytes) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    const control = Math.max(bytes, wireBytes ?? 0) - echoedBytes(message);
    if (bytes > SESSION_WIRE_BYTES || control > CONTROL_BYTES ||
        this.bytes + bytes > 2 * SESSION_WIRE_BYTES ||
        this.controlBytes + control > 2 * CONTROL_BYTES || this.events.length >= 4096)
      throw new Error("Agent session queue exceeded finite cap");
    this.bytes += bytes;
    this.controlBytes += control;
    this.events.push({ sequence: ++this.sequence, message, bytes, control });
  }
  read(after) {
    if (!Number.isSafeInteger(after) || after < this.ack || after > this.sequence)
      throw new Error("Invalid session acknowledgement");
    this.ack = after;
    while (this.events[0]?.sequence <= after) {
      const event = this.events.shift();
      this.bytes -= event.bytes;
      this.controlBytes -= event.control;
    }
    const batch = [];
    let bytes = 0;
    for (const event of this.events) {
      // A large echo travels alone; never strand the first event behind a small batch budget.
      if (batch.length >= 128 || (batch.length && bytes + event.bytes > CONTROL_BYTES)) break;
      bytes += event.bytes;
      batch.push({ sequence: event.sequence, message: event.message });
    }
    return {
      events: batch,
      inputClosed: this.closed,
      closed: this.closed && batch.length === this.events.length,
      error: this.error === true,
    };
  }
}
