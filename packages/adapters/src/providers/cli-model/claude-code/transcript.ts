import { createHash } from "node:crypto";
import type {
  Api,
  AssistantMessage,
  ImageContent,
  Model,
  TextContent,
  ToolResultMessage,
  TranscriptContext,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  splitErrorToolResultImages,
  transformMessages,
} from "@earendil-works/pi-ai/api/transform-messages";
import { TOOL_PREFIX } from "./tool-inventory.js";

type Block = Record<string, unknown>;
interface Frame {
  type: "user" | "assistant";
  message: { role: "user" | "assistant"; content: Block[] };
  shouldQuery?: false;
  client_composed?: true;
}

/** Anthropic tool-use ids allow letters, digits, `_` and `-`, up to 64 characters. */
function normalizeToolCallId(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

function imageBlock(image: ImageContent): Block {
  return {
    type: "image",
    source: { type: "base64", media_type: image.mimeType, data: image.data },
  };
}

function contentBlocks(content: string | (TextContent | ImageContent)[]): Block[] {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  return content.flatMap((block) =>
    block.type === "image"
      ? [imageBlock(block)]
      : block.text.trim()
        ? [{ type: "text", text: block.text }]
        : [],
  );
}

export function assistantBlocks(message: AssistantMessage): Block[] {
  return message.content.flatMap((block): Block[] => {
    if (block.type === "text") return block.text.trim() ? [{ type: "text", text: block.text }] : [];
    if (block.type === "thinking") {
      // Only signed thinking from this same model can go back; transformMessages drops the rest.
      if (!block.thinkingSignature) return [];
      return block.redacted
        ? [{ type: "redacted_thinking", data: block.thinkingSignature }]
        : [{ type: "thinking", thinking: block.thinking, signature: block.thinkingSignature }];
    }
    return [
      {
        type: "tool_use",
        id: block.id,
        name: `${TOOL_PREFIX}${block.name}`,
        input: block.arguments,
      },
    ];
  });
}

function toolResultBlocks(message: ToolResultMessage): { result: Block; after: Block[] } {
  // Anthropic rejects images in an error result; they follow the turn's results instead.
  const split = message.isError ? splitErrorToolResultImages(message) : undefined;
  const content = contentBlocks(split?.content ?? message.content);
  return {
    result: {
      type: "tool_result",
      tool_use_id: message.toolCallId,
      ...(content.length ? { content } : {}),
      ...(message.isError ? { is_error: true } : {}),
    },
    after: split ? [{ type: "text", text: split.caption }, ...split.images.map(imageBlock)] : [],
  };
}

/** The transcript as stream-json input frames; the CLI answers the last one. */
export function claudeCodeFrames(context: TranscriptContext, model: Model<Api>): Frame[] {
  const frames: Frame[] = [];
  const pendingToolIds = new Set<string>();
  let after: Block[] = [];
  let mergeNextUser = false;
  const addUser = (blocks: Block[], merge = true) => {
    if (!blocks.length) return;
    const last = frames.at(-1);
    if (merge && last?.type === "user") last.message.content.push(...blocks);
    else {
      // Rakazo owns attachments and tool results; the CLI must not expand host file mentions.
      frames.push({
        type: "user",
        client_composed: true,
        message: { role: "user", content: blocks },
      });
    }
  };
  const flushAfter = () => {
    addUser(after);
    after = [];
  };
  for (const message of transformMessages(context.messages, model, normalizeToolCallId)) {
    if (message.role === "toolResult") {
      // Pi can drop an interrupted assistant reply but leave its results in the transcript.
      if (!pendingToolIds.delete(message.toolCallId)) continue;
      const blocks = toolResultBlocks(message);
      addUser([blocks.result]);
      after.push(...blocks.after);
      mergeNextUser = true;
      continue;
    }
    flushAfter();
    pendingToolIds.clear();
    if (message.role === "user") {
      addUser(contentBlocks((message as UserMessage).content), mergeNextUser);
    } else if (message.role === "assistant") {
      const content = assistantBlocks(message);
      for (const block of content) {
        if (block.type === "tool_use" && typeof block.id === "string") pendingToolIds.add(block.id);
      }
      if (content.length)
        frames.push({ type: "assistant", message: { role: "assistant", content } });
    }
    mergeNextUser = false;
  }
  flushAfter();
  if (frames.at(-1)?.type !== "user") {
    throw new Error("Claude Code can only answer a conversation that ends with a user message.");
  }
  // Every earlier user turn is history: the CLI records it without asking the model.
  return frames.map((frame, index) =>
    frame.type === "user" && index < frames.length - 1 ? { ...frame, shouldQuery: false } : frame,
  );
}
