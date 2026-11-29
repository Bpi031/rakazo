import { readFileSync } from "node:fs";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { hasInvalidJsonbText } from "@rakazo/contracts/managed-text";
import { z } from "zod";
import { issueCapability } from "../codex-protocol.mjs";
import { managedEffort, managedReasoning } from "../managed-reasoning.mjs";
import { managedCodexModels } from "./deployment-model.js";

export type ManagedTextScope = {
  userId: string;
  spaceId: string;
  botId: string;
  runId: string;
};

const inferenceResponse = z.object({
  status: z.literal("completed"),
  output: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("reasoning") }),
      z.object({
        type: z.literal("message"),
        role: z.literal("assistant"),
        content: z.array(z.object({ type: z.literal("output_text"), text: z.string() })).min(1),
      }),
    ]),
  ),
  usage: z.record(z.string(), z.unknown()).nullish(),
});

// This route cannot open a computer session, read workspace files, or execute tools.
export async function requestManagedModelText(
  input: ManagedTextScope & {
    modelId: string;
    instructions: string;
    message: string;
    maxOutputTokens: number;
    thinkingLevel?: AgentRunModel["thinkingLevel"];
    signal: AbortSignal;
  },
  fetcher = fetch,
): Promise<{ text: string; usage?: Record<string, unknown> }> {
  input.signal.throwIfAborted();
  const base = process.env.CODEX_INFERENCE_BASE_URL;
  if (!managedCodexModels().includes(input.modelId) || base !== "http://rost-inference:8080/v1")
    throw new Error("Approved managed model required");
  const key = readFileSync(
    process.env.CODEX_CAPABILITY_KEY_FILE ?? "/run/secrets/capability_key",
    "utf8",
  ).trim();
  const effort = managedEffort(
    input.modelId,
    input.thinkingLevel ?? null,
    managedReasoning(process.env),
  );
  const token = issueCapability(key, {
    user: input.userId,
    space: input.spaceId,
    bot: input.botId,
    run: input.runId,
    model: input.modelId,
    ...(effort ? { effort } : {}),
  });
  const response = await fetcher(`${base}/responses`, {
    method: "POST",
    redirect: "error",
    signal: input.signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: input.modelId,
      stream: false,
      store: false,
      tools: [],
      max_output_tokens: input.maxOutputTokens,
      instructions: input.instructions,
      input: [{ role: "user", content: input.message }],
      ...(effort ? { reasoning: { effort } } : {}),
    }),
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.includes("application/json")
  ) {
    await response.body?.cancel();
    throw new Error("Managed text inference failed");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.length;
      if (bytes > 1024 * 1024) {
        await reader.cancel();
        throw new Error("Managed text response cap");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  input.signal.throwIfAborted();
  const document = inferenceResponse.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
  );
  const messages = document.output.filter((item) => item.type === "message");
  if (messages.length !== 1) throw new Error("Expected one managed text response");
  const text = messages[0]!.content.map((part) => part.text).join("");
  if (hasInvalidJsonbText(text)) throw new Error("Invalid managed response text");
  return { text, usage: document.usage ?? undefined };
}
