import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  ImageContent,
  Model,
  SimpleStreamOptions,
  TextContent,
  ToolCall,
  ToolResultMessage,
  TranscriptContext,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  parseStreamingJson,
} from "@earendil-works/pi-ai";
import {
  splitErrorToolResultImages,
  transformMessages,
} from "@earendil-works/pi-ai/api/transform-messages";
import { MODEL_CONTEXT_TOO_SMALL_ERROR, MODEL_OUTPUT_CUT_ERROR } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { visit } from "jsonc-parser";
import { sanitizeSensitiveText } from "../../../runtime/pi/pi-runtime-errors.js";
import { modelStreamIdleTimeoutMs } from "../../../runtime/pi/pi-runtime-limits.js";
import type { ClaudeCodeProcess } from "./cli.js";
import {
  CLAUDE_CODE_NOT_INSTALLED_ERROR,
  CLAUDE_CODE_SIGNED_OUT_ERROR,
  checkClaudeCode,
  claudeCodeEnv,
  startClaudeCode,
} from "./cli.js";
import {
  cliConfigDir,
  entryBefore,
  forgetSessionFiles,
  saveSession,
  takeSession,
  tokenConfigFolder,
  transcriptHashes,
  workingFolder,
} from "./sessions.js";

/** The CLI lists each MCP tool as `mcp__<server>__<tool>`. */
const TOOL_SERVER = "rakazo";
const MESSAGE_STREAM_EVENTS = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
]);
const TOOL_PREFIX = `mcp__${TOOL_SERVER}__`;

/**
 * A stdio MCP server that only lists Rakazo's tools to the CLI. It never runs one: the CLI runs
 * in `dontAsk` mode with nothing allowed and stops after one turn, so a tool call comes back to
 * Rakazo, which runs it with its own approvals.
 */
const INVENTORY_SERVER = `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const tools = JSON.parse(readFileSync(process.argv[2], "utf8"));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (request === null || typeof request !== "object" || request.id === undefined) continue;
  const { id, method, params } = request;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "${TOOL_SERVER}", version: "1" },
    } });
  } else if (method === "tools/list") {
    send({ id, result: { tools } });
  } else if (method === "tools/call") {
    send({ id, result: { isError: true, content: [{ type: "text", text: "Rakazo runs its tools itself." }] } });
  } else if (method === "ping") {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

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

function assistantBlocks(message: AssistantMessage): Block[] {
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

const EFFORT: Record<NonNullable<SimpleStreamOptions["reasoning"]>, string> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** HTTP status for the CLI's error codes, in the shape the run error view classifies. */
const ERROR_STATUS: Record<string, number> = {
  authentication_failed: 401,
  billing_error: 402,
  invalid_request: 400,
  rate_limit: 429,
  server_error: 503,
  overloaded: 529,
};

const STREAM_ERROR_STATUS = new Map([
  ["authentication_error", 401],
  ["billing_error", 402],
  ["invalid_request_error", 400],
  ["not_found_error", 404],
  ["permission_error", 403],
  ["rate_limit_error", 429],
  ["api_error", 500],
  ["overloaded_error", 529],
]);

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function applyUsage(usage: Usage, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const value = raw as Record<string, unknown>;
  const count = (key: string, fallback: number) =>
    typeof value[key] === "number" ? (value[key] as number) : fallback;
  usage.input = count("input_tokens", usage.input);
  usage.output = count("output_tokens", usage.output);
  usage.cacheRead = count("cache_read_input_tokens", usage.cacheRead);
  usage.cacheWrite = count("cache_creation_input_tokens", usage.cacheWrite);
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function textOf(content: unknown): string {
  return Array.isArray(content)
    ? content
        .map((block) =>
          block && typeof block === "object" && typeof block.text === "string" ? block.text : "",
        )
        .filter(Boolean)
        .join("\n")
    : "";
}

function apiError(code: unknown, detail: string, reportedStatus?: unknown): Error {
  if (code === "max_output_tokens")
    return new Error("ROST_MODEL_OUTPUT_LIMIT: Claude Code reported an output limit.");
  const text = sanitizeSensitiveText(detail).trim();
  const status =
    (typeof code === "string" ? ERROR_STATUS[code] : undefined) ??
    (typeof reportedStatus === "number" ? reportedStatus : undefined) ??
    Number(/\bAPI Error:\s*(\d{3})\b/.exec(text)?.[1] ?? Number.NaN);
  if (status === 401) return new Error(CLAUDE_CODE_SIGNED_OUT_ERROR);
  return new Error(
    Number.isInteger(status)
      ? `Claude Code API error (${status}): ${text || code}`
      : `Claude Code error: ${text || code || "unknown error"}`,
  );
}

class Aborted extends Error {}
class UnusableSavedSession extends Error {}

function isProviderActivity(event: Record<string, unknown>): boolean {
  return (
    event.type === "assistant" ||
    event.type === "stream_event" ||
    (event.type === "system" && event.subtype === "api_retry")
  );
}

function sessionBoundary(event: Record<string, unknown>) {
  if (event.type === "conversation_reset") return "reset";
  if (event.type !== "system") return;
  switch (event.subtype) {
    case "model_refusal_fallback":
      return "fallback";
    case "model_refusal_no_fallback":
      return "refusal";
    case "session_writes_lost":
      return "writes-lost";
    case "compact_boundary":
      return "compact";
    case "worker_shutting_down":
      return "shutdown";
  }
}

function isNestedAssistant(event: Record<string, unknown>): boolean {
  if (event.type === "assistant" && typeof event.agent_id === "string" && event.agent_id)
    return true;
  return (
    (event.type === "assistant" || event.type === "stream_event") &&
    typeof event.parent_tool_use_id === "string" &&
    event.parent_tool_use_id.length > 0
  );
}

function belongsToDifferentPrompt(event: Record<string, unknown>, promptId: string): boolean {
  const answered = event.user_message_uuids;
  if (
    answered != null &&
    (!Array.isArray(answered) || answered.length !== 1 || answered[0] !== promptId)
  )
    return true;
  if (event.user_message_uuid != null && event.user_message_uuid !== promptId) return true;
  if (event.type !== "result") return false;
  const origin = (event.origin as { kind?: unknown } | null)?.kind;
  return (
    origin === "task-notification" ||
    origin === "peer" ||
    origin === "channel" ||
    origin === "auto-continuation" ||
    origin === "coordinator"
  );
}

function isLocalOnlyResult(event: Record<string, unknown>, sessionId: string): boolean {
  const usage = event.usage as Record<string, unknown> | null | undefined;
  const modelUsage = event.modelUsage;
  const emptyRecord = (value: unknown) =>
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0;
  const zeroCounters = (value: unknown) =>
    value == null ||
    (typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value).every((v) => v === 0));
  return (
    event.session_id === sessionId &&
    event.num_turns === 0 &&
    event.api_error_status == null &&
    event.request_sent_wall_ms == null &&
    event.stop_reason == null &&
    event.terminal_reason == null &&
    event.duration_api_ms === 0 &&
    event.total_cost_usd === 0 &&
    usage?.input_tokens === 0 &&
    usage.output_tokens === 0 &&
    (usage.cache_creation_input_tokens == null || usage.cache_creation_input_tokens === 0) &&
    (usage.cache_read_input_tokens == null || usage.cache_read_input_tokens === 0) &&
    zeroCounters(usage.cache_creation) &&
    zeroCounters(usage.server_tool_use) &&
    zeroCounters(usage.output_tokens_details) &&
    (usage.iterations == null ||
      (Array.isArray(usage.iterations) && usage.iterations.length === 0)) &&
    usage.fallback_credit == null &&
    emptyRecord(modelUsage) &&
    (event.model_usage_since_last_result == null ||
      emptyRecord(event.model_usage_since_last_result)) &&
    (event.permission_denials == null ||
      (Array.isArray(event.permission_denials) && event.permission_denials.length === 0))
  );
}

function cannotResumeSavedSession(
  event: Record<string, unknown>,
  sessionId: string,
  saved: { id: string; resumeAt: string },
): boolean {
  if (
    event.subtype !== "error_during_execution" ||
    event.is_error !== true ||
    !isLocalOnlyResult(event, sessionId) ||
    !Array.isArray(event.errors) ||
    event.errors.length !== 1 ||
    typeof event.errors[0] !== "string"
  )
    return false;
  const detail = event.errors[0].trim();
  if (event.startup_failure_reason === "resume_target_not_found") {
    return detail === `No conversation found with session ID: ${saved.id}`;
  }
  if (event.startup_failure_reason != null) return false;
  return (
    /^No conversation found with that session ID\.?$/i.test(detail) ||
    detail === `No message found with message.uuid of: ${saved.resumeAt}`
  );
}

/**
 * Waits for one exchange with the CLI: reading an event or writing a frame. A long silence
 * bounds the wait but does not prove the upstream did not accept the request.
 */
function exchange<T>(step: Promise<T>, signal: AbortSignal | undefined, idleMs: number) {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  return Promise.race([
    step,
    new Promise<never>((_, reject) => {
      if (idleMs > 0) {
        timer = setTimeout(
          () => reject(new Error("Claude Code stopped responding. Try again.")),
          idleMs,
        );
      }
      onAbort = () => reject(new Aborted("Request was aborted"));
      if (signal?.aborted) onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  });
}

const loneSurrogate = /[\uD800-\uDFFF]/u;

/** Validate keys before JSON.parse can collapse them, then retain native JSON values. */
function parseUnambiguousJson(json: string, strictStrings = false): unknown {
  const scopes: Set<string>[] = [];
  let depth = 0;
  const invalid = (): never => {
    throw new SyntaxError("Ambiguous Claude Code JSON");
  };
  const enter = () => {
    if (++depth > 128) invalid();
  };
  visit(
    json,
    {
      onObjectBegin() {
        enter();
        scopes.push(new Set());
      },
      onObjectProperty(key) {
        const names = scopes.at(-1)!;
        if (loneSurrogate.test(key) || names.has(key)) invalid();
        names.add(key);
      },
      onObjectEnd() {
        scopes.pop();
        depth--;
      },
      onArrayBegin: enter,
      onArrayEnd() {
        depth--;
      },
      onLiteralValue(value) {
        if (typeof value === "number" && !Number.isFinite(value)) invalid();
        if (strictStrings && typeof value === "string" && loneSurrogate.test(value)) invalid();
      },
      onError: invalid,
    },
    { disallowComments: true },
  );
  return JSON.parse(json);
}

/** Reads the CLI's next stream-json event. */
async function nextEvent(
  child: ClaudeCodeProcess,
  signal: AbortSignal | undefined,
  idleMs: number,
): Promise<Record<string, unknown> | undefined> {
  for (;;) {
    const line = await exchange(child.nextLine(), signal, idleMs);
    if (line === undefined) return undefined;
    if (!line.trim()) continue;
    try {
      const event = parseUnambiguousJson(line);
      if (event && typeof event === "object" && !Array.isArray(event))
        return event as Record<string, unknown>;
    } catch {
      // A malformed frame can contain private tool inputs. Do not echo it.
    }
    throw new Error(
      "Claude Code printed output that is not stream-json or contains ambiguous JSON.",
    );
  }
}

async function exitError(child: ClaudeCodeProcess, during: string): Promise<Error> {
  const code = await child.exitCode();
  const stderr = sanitizeSensitiveText(child.stderrTail()).slice(-500);
  return new Error(
    `Claude Code exited ${during} (exit code ${code ?? "unknown"}).${stderr ? ` ${stderr}` : ""}`,
  );
}

/** Read-only helpers the CLI adds for any MCP server; Rakazo's server offers no resources. */
const MCP_RESOURCE_TOOLS = new Set(["ListMcpResourcesTool", "ReadMcpResourceTool"]);
const CLAUDE_TOOL_SETUP_ERROR =
  "ROST_CLAUDE_TOOL_SETUP: Claude Code could not load Rakazo's tools.";

/**
 * An init can precede a refreshed inventory. Reject unexpected capabilities immediately but
 * allow an incomplete inventory to become ready before inference starts.
 */
function checkInit(event: Record<string, unknown>, offeredTools: ReadonlySet<string>): boolean {
  if (!Array.isArray(event.tools) || !Array.isArray(event.mcp_servers)) return false;
  const tools = event.tools;
  if (
    tools.some(
      (name) =>
        typeof name === "string" && !name.startsWith(TOOL_PREFIX) && !MCP_RESOURCE_TOOLS.has(name),
    )
  ) {
    throw new Error("ROST_CLAUDE_TOOL_SETUP: Claude Code started with its own tools enabled.");
  }
  if (
    tools.some(
      (name) => typeof name === "string" && name.startsWith(TOOL_PREFIX) && !offeredTools.has(name),
    )
  )
    throw new Error("ROST_CLAUDE_TOOL_SETUP: Claude Code advertised an unexpected Rakazo tool.");
  const servers = event.mcp_servers;
  if (servers.some((entry) => entry?.name !== TOOL_SERVER))
    throw new Error("ROST_CLAUDE_TOOL_SETUP: Claude Code advertised an unexpected MCP server.");
  if (tools.some((name) => typeof name !== "string")) return false;
  if (offeredTools.size === 0) return servers.length === 0;
  const advertised = new Set(tools);
  return (
    servers.length === 1 &&
    servers[0]?.status === "connected" &&
    [...offeredTools].every((name) => advertised.has(name))
  );
}

interface OpenBlock {
  // Opaque wire blocks still have a lifecycle but no incremental output.
  index: number | null;
  json: string;
}

function claudeBlockIndex(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Claude Code returned an invalid or repeated content block index.");
  }
  return value;
}

/**
 * Streams one model turn through the operator's signed-in Claude Code CLI. The CLI is only the
 * model: Rakazo keeps the conversation, runs every tool, and replays the history each turn.
 */
export function streamClaudeCode(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions & { assertAllowed?: () => Promise<void> } = {},
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const discardTools = () => {
    output.content = output.content.filter((part) => part.type !== "toolCall");
  };
  void (async () => {
    let child: ClaudeCodeProcess | undefined;
    let files: string | undefined;
    /** The session this step continues, and the sessions it started, settled at the end. */
    let taken: ReturnType<typeof takeSession>;
    let place: { configDir: string; cwd: string } | undefined;
    const launched: string[] = [];
    let saved: string | undefined;
    let discardPrevious = false;
    const stop = () => child?.stop();
    options.signal?.addEventListener("abort", stop, { once: true });
    try {
      await options.assertAllowed?.();
      if (options.signal?.aborted) throw new Aborted("Request was aborted");
      const system = getCurrentSystemPrompt(context.messages);
      const tools = getCurrentTools(context.messages);
      const offeredToolNames = new Set(tools.map((tool) => `${TOOL_PREFIX}${tool.name}`));
      const offeredCallNames = new Set(tools.map((tool) => tool.name));
      const frames = claudeCodeFrames(context, model);
      const manifest = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      }));
      const messages = frames.map((frame) => frame.message);
      files = await mkdtemp(join(tmpdir(), "rakazo-claude-code-request-"));
      const cwd = workingFolder();
      await checkClaudeCode(cwd, options.signal);
      const systemFile = join(files, "system.md");
      await writeFile(systemFile, system, { mode: 0o600 });
      const args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--model",
        model.id,
        "--system-prompt-file",
        systemFile,
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--permission-mode",
        "dontAsk",
        "--max-turns",
        "1",
        "--disable-slash-commands",
      ];
      if (tools.length) {
        const manifestFile = join(files, "tools.json");
        const server = join(files, "inventory.mjs");
        const config = join(files, "mcp.json");
        await writeFile(manifestFile, JSON.stringify(manifest), { mode: 0o600 });
        await writeFile(server, INVENTORY_SERVER, { mode: 0o600 });
        await writeFile(
          config,
          JSON.stringify({
            mcpServers: {
              [TOOL_SERVER]: {
                type: "stdio",
                command: process.execPath,
                args: [server, manifestFile],
              },
            },
          }),
          { mode: 0o600 },
        );
        args.push("--mcp-config", config);
      }
      if (model.reasoning && options.reasoning) args.push("--effort", EFFORT[options.reasoning]);
      const maxTokens = options.maxTokens ?? model.maxTokens;
      const requestFiles = files;
      let tokenConfig: ReturnType<typeof tokenConfigFolder> | undefined;
      const env = claudeCodeEnv(
        process.env,
        maxTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {},
        () => {
          tokenConfig = tokenConfigFolder(requestFiles);
          return tokenConfig.configDir;
        },
      );
      const configDir = tokenConfig?.sessionsDir ?? cliConfigDir(env, cwd);
      place = { configDir, cwd };
      // Pi supplies a host-owned conversation ID. Identical prompt bytes do not establish ownership.
      const seed = options.sessionId
        ? [options.sessionId, configDir, cwd, model.id, system, manifest]
        : undefined;
      taken = seed
        ? takeSession(
            transcriptHashes(seed, messages),
            (index) => frames[index]?.type === "assistant",
          )
        : undefined;
      if (taken) {
        const { session } = taken;
        const liveAnchor = await bestEffort(
          "Check the saved Claude Code session before continuing",
          entryBefore(session, session.replyId, session.promptId),
        );
        discardPrevious = liveAnchor !== session.resumeAt;
      }
      const resumable = discardPrevious ? undefined : taken;
      const idleMs = modelStreamIdleTimeoutMs();

      // Reload host history only after a confirmed missing session or fork point, before inference.
      for (const resume of resumable ? [resumable, undefined] : [undefined]) {
        let providerAttempted = false;
        try {
          options.signal?.throwIfAborted();
          const sessionId = randomUUID();
          const promptId = randomUUID();
          launched.push(sessionId);
          child = startClaudeCode(
            [
              ...args,
              "--session-id",
              sessionId,
              ...(resume
                ? [
                    "--resume",
                    resume.session.id,
                    "--fork-session",
                    // Before the previous reply, which is sent again without the CLI's refusals.
                    "--resume-session-at",
                    resume.session.resumeAt,
                  ]
                : []),
            ],
            { cwd, env },
          );
          const running = child;
          let transcriptWritesLost = false;
          let inventoryReady = false;
          let nextResultIndex = 0;
          let indexedResults = false;
          const read = async () => {
            const event = await nextEvent(running, options.signal, idleMs);
            if (!event || isNestedAssistant(event)) return event;
            const boundary = sessionBoundary(event);
            const isInit = event.type === "system" && event.subtype === "init";
            // Only the saved session's shutdown is historical. The fork has its own ID.
            if (
              boundary === "shutdown" &&
              resume &&
              !providerAttempted &&
              event.session_id === resume.session.id
            )
              return event;
            const isTurnEnvelope =
              event.type === "assistant" ||
              event.type === "stream_event" ||
              event.type === "result";
            const continuedInterruptedTurn =
              isTurnEnvelope &&
              typeof event.resume_reason === "string" &&
              event.resume_reason.length > 0;
            if (
              (boundary ||
                continuedInterruptedTurn ||
                isProviderActivity(event) ||
                isTurnEnvelope ||
                isInit) &&
              (boundary || continuedInterruptedTurn || isInit || event.session_id !== undefined) &&
              event.session_id !== sessionId
            )
              throw new Error("Claude Code returned output for a different session.");
            if (isInit) inventoryReady = checkInit(event, offeredToolNames);
            if (boundary === "fallback")
              throw new Error("ROST_MODEL_ROUTE_CHANGED: Unapproved model rerouting was blocked.");
            if (boundary === "reset")
              throw new Error(
                "ROST_NATIVE_CONTEXT_RESET: Unexpected Claude Code conversation reset.",
              );
            if (boundary === "compact")
              throw new Error("ROST_NATIVE_CONTEXT_RESET: Unexpected Claude Code compaction.");
            if (boundary === "shutdown")
              throw new Error("ROST_RUNTIME_RESTARTING: Claude Code shut down during the turn.");
            if (continuedInterruptedTurn)
              throw new Error(
                "ROST_NATIVE_INTERRUPTED: Unexpected automatic Claude Code continuation.",
              );
            if (isTurnEnvelope && belongsToDifferentPrompt(event, promptId))
              throw new Error(
                "ROST_NATIVE_TURN_MISMATCH: Claude Code answered a different request.",
              );
            if (event.type === "result") {
              if (event.result_index !== undefined || indexedResults) {
                if (event.result_index !== nextResultIndex)
                  throw new Error(
                    "ROST_NATIVE_TURN_MISMATCH: Claude Code lost or repeated a result.",
                  );
                indexedResults = true;
              }
              nextResultIndex += 1;
              if (
                event.terminal_reason === "aborted_streaming" ||
                event.terminal_reason === "aborted_tools"
              )
                throw new Aborted("Claude Code interrupted the turn.");
              if (
                event.terminal_reason === "tool_deferred" ||
                event.terminal_reason === "tool_deferred_unavailable" ||
                event.stop_reason === "tool_deferred" ||
                event.deferred_tool_use != null
              )
                throw new Error("ROST_CLAUDE_TOOL_DEFERRED: Claude Code deferred tool execution.");
            }
            if (boundary === "refusal")
              throw new Error("The model refused to complete the request");
            if (
              boundary === "writes-lost" &&
              Array.isArray(event.lost) &&
              event.lost.includes("transcript")
            ) {
              transcriptWritesLost = true;
              if (
                resume &&
                Array.isArray(event.transcript_session_ids) &&
                event.transcript_session_ids.includes(resume.session.id)
              )
                discardPrevious = true;
            }
            return event;
          };

          for (const frame of resume ? frames.slice(resume.held) : frames) {
            options.signal?.throwIfAborted();
            // Only the live prompt has an ID to echo; historical acknowledgements stay anonymous.
            const input = frame === frames.at(-1) ? { ...frame, uuid: promptId } : frame;
            const write = running.write(`${JSON.stringify(input)}\n`).then(
              () => true,
              () => false,
            );
            if (!(await exchange(write, options.signal, idleMs))) {
              throw await exitError(running, "while loading the conversation");
            }
            if (frame.shouldQuery !== false) continue;
            // A history turn is acknowledged with a result that used no model turn.
            for (;;) {
              const event = await read();
              if (!event) throw await exitError(running, "while loading the conversation");
              if (isProviderActivity(event)) {
                throw new Error(
                  "Claude Code attempted inference while loading conversation history.",
                );
              }
              if (event.type !== "result") continue;
              if (resume && cannotResumeSavedSession(event, sessionId, resume.session))
                throw new UnusableSavedSession();
              if (
                event.subtype !== "success" ||
                event.is_error !== false ||
                event.result !== "" ||
                event.startup_failure_reason != null ||
                !isLocalOnlyResult(event, sessionId)
              ) {
                throw new Error(
                  "ROST_NATIVE_TURN_MISMATCH: Claude Code cannot load conversation history without a verified acknowledgement.",
                );
              }
              break;
            }
          }
          running.closeInput();

          const blocks = new Map<number, OpenBlock>();
          const seenBlocks = new Set<number>();
          const closedTools = new Map<number, string>();
          const streamedToolNames = new Map<number, string>();
          const confirmedTools = new Map<
            string,
            { responseId: unknown; name: unknown; input: unknown }
          >();
          const confirmedText: { responseId: unknown; text: string }[] = [];
          const mismatchedText = () =>
            new Error(
              "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code did not confirm the streamed text.",
            );
          const mismatchedToolBatch = () =>
            new Error(
              "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code did not confirm the streamed tools.",
            );
          let started = false;
          const start = () => {
            if (started) return;
            started = true;
            stream.push({ type: "start", partial: output });
          };
          let messageComplete = false;
          let receivedMessageStart = false;
          let receivedStopReason: unknown = null;
          /** The CLI's id for the first part of the reply it saved. */
          let replyId: string | undefined;
          /** The session holds this reply from `resumeAt` on, where the next step continues. */
          const finish = (resumeAt?: string) => {
            options.signal?.throwIfAborted();
            start();
            if (output.stopReason === "error") {
              discardTools();
              stream.push({ type: "error", reason: "error", error: output });
            } else {
              if (output.stopReason !== "length") {
                const text = output.content.flatMap((part) =>
                  part.type === "text" && part.text.trim()
                    ? [{ responseId: output.responseId, text: part.text }]
                    : [],
                );
                if (
                  (text.length && !output.responseId) ||
                  !isDeepStrictEqual(confirmedText, text)
                ) {
                  throw mismatchedText();
                }
              }
              if (output.stopReason === "toolUse") {
                // A closed content block still can be truncated, or followed by a CLI failure.
                // Validate the entire batch before giving any call to the agent.
                const ids = new Set<string>();
                if (!closedTools.size)
                  throw new Error("The model requested tools without providing any calls.");
                if (
                  closedTools.size !==
                  output.content.filter((part) => part.type === "toolCall").length
                )
                  throw new Error("Claude Code ended a reply with incomplete content blocks.");
                const calls = [...closedTools].map(([contentIndex, json]) => {
                  const toolCall = output.content[contentIndex] as ToolCall;
                  if (!toolCall.id.trim() || ids.has(toolCall.id))
                    throw new Error("The model returned invalid tool call identifiers.");
                  ids.add(toolCall.id);
                  let args: unknown;
                  try {
                    args = parseUnambiguousJson(json, true);
                  } catch {
                    throw new Error("The model returned malformed tool arguments.");
                  }
                  if (!args || typeof args !== "object" || Array.isArray(args))
                    throw new Error("The model returned malformed tool arguments.");
                  const confirmed = confirmedTools.get(toolCall.id);
                  if (
                    !confirmed ||
                    !output.responseId ||
                    confirmed.responseId !== output.responseId ||
                    confirmed.name !== streamedToolNames.get(contentIndex) ||
                    !isDeepStrictEqual(confirmed.input, args)
                  )
                    throw mismatchedToolBatch();
                  return { contentIndex, toolCall, args: args as ToolCall["arguments"] };
                });
                if (confirmedTools.size !== calls.length) throw mismatchedToolBatch();
                for (const { contentIndex, toolCall, args } of calls) {
                  toolCall.arguments = args;
                  stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
                }
              } else if (closedTools.size) {
                throw new Error("The model returned a tool without requesting execution.");
              } else if (output.stopReason === "stop" && confirmedTools.size) {
                throw mismatchedToolBatch();
              }
              const content = assistantBlocks(output);
              if (seed && replyId && resumeAt && content.length && output.stopReason !== "length") {
                const reply = { role: "assistant", content };
                saved = sessionId;
                saveSession(transcriptHashes(seed, [...messages, reply]).at(-1)!, {
                  id: sessionId,
                  resumeAt,
                  replyId,
                  promptId,
                  configDir,
                  cwd,
                  savedAt: Date.now(),
                });
              }
              stream.push({
                type: "done",
                reason: output.stopReason as "stop" | "length" | "toolUse",
                message: output,
              });
            }
            stream.end();
          };
          for (;;) {
            const event = await read();
            if (!event) throw await exitError(running, "before replying");
            if (isProviderActivity(event)) providerAttempted = true;
            // A subagent envelope is not the root reply or a continuation anchor.
            if (isNestedAssistant(event)) continue;
            if (event.type === "system") {
              if (event.subtype === "api_retry") {
                throw new Error(
                  "ROST_NATIVE_INTERRUPTED: Claude Code reported an unexpected API retry.",
                );
              }
              continue;
            }
            if (event.type === "assistant") {
              if (event.aborted === true) throw new Aborted("Claude Code interrupted the reply.");
              const message = (event.message ?? {}) as Record<string, unknown>;
              if (event.error || message.error) {
                throw apiError(event.error ?? message.error, textOf(message.content));
              }
              // The pinned CLI emits a finalized assistant block for each tool, even for parallel calls.
              if (Array.isArray(message.content)) {
                for (const block of message.content as (Block | null)[]) {
                  if (block?.type === "text") {
                    if (message.role !== "assistant" || typeof block.text !== "string") {
                      throw mismatchedText();
                    }
                    if (block.text.trim()) {
                      confirmedText.push({ responseId: message.id, text: block.text });
                    }
                    continue;
                  }
                  if (block?.type !== "tool_use") continue;
                  if (
                    message.role !== "assistant" ||
                    typeof block.id !== "string" ||
                    !block.id.trim() ||
                    confirmedTools.has(block.id)
                  )
                    throw mismatchedToolBatch();
                  confirmedTools.set(block.id, {
                    responseId: message.id,
                    name: block.name,
                    input: block.input,
                  });
                }
              }
              if (typeof event.uuid === "string") replyId ??= event.uuid;
              continue;
            }
            if (event.type === "result") {
              if (
                resume &&
                !providerAttempted &&
                cannotResumeSavedSession(event, sessionId, resume.session)
              )
                throw new UnusableSavedSession();
              // The CLI's one-turn limit is the only confirmed handoff for an unexecuted tool.
              const turnLimit =
                messageComplete &&
                output.stopReason === "toolUse" &&
                event.subtype === "error_max_turns" &&
                event.is_error === true;
              if ((event.is_error === true && !turnLimit) || event.api_error_status != null) {
                const detail =
                  typeof event.result === "string"
                    ? event.result
                    : Array.isArray(event.errors)
                      ? event.errors.join("; ")
                      : String(event.subtype ?? "");
                throw apiError(undefined, detail, event.api_error_status);
              }
              if (!inventoryReady) throw new Error(CLAUDE_TOOL_SETUP_ERROR);
              if (!messageComplete) throw new Error("Claude Code finished without a reply.");
              const terminal = event.terminal_reason;
              const validResult = turnLimit
                ? terminal == null || terminal === "max_turns"
                : output.stopReason !== "toolUse" &&
                  event.subtype === "success" &&
                  event.is_error === false &&
                  (terminal == null || terminal === "completed");
              if (
                !validResult ||
                !receivedMessageStart ||
                // The CLI can count the loop stopped by max_turns in addition to the model reply.
                (event.num_turns !== 1 && !(turnLimit && event.num_turns === 2)) ||
                (event.stop_reason != null && event.stop_reason !== receivedStopReason)
              )
                throw new Error(
                  "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code did not confirm its streamed reply.",
                );
              const saving = { id: sessionId, configDir, cwd };
              const resumeAt =
                !transcriptWritesLost && seed && replyId
                  ? await bestEffort(
                      "Find where the Claude Code session continues",
                      entryBefore(saving, replyId, promptId),
                    )
                  : undefined;
              if (seed && transcriptWritesLost) {
                getLogger().warn(
                  "Claude Code could not persist the transcript; the next step uses Rakazo's stored conversation",
                );
              } else if (seed && !resumeAt) {
                getLogger().warn(
                  "Claude Code's session could not be found; the next step replays the conversation",
                );
              }
              finish(resumeAt);
              return;
            }
            if (event.type !== "stream_event") continue;
            const native = (event.event ?? {}) as Record<string, unknown>;
            if (native.type === "error") {
              const type = (native.error as { type?: unknown } | null)?.type;
              throw apiError(
                undefined,
                "The model stream failed.",
                typeof type === "string" ? STREAM_ERROR_STATUS.get(type) : undefined,
              );
            }
            if (typeof native.type !== "string" || !MESSAGE_STREAM_EVENTS.has(native.type))
              continue;
            if (!inventoryReady) throw new Error(CLAUDE_TOOL_SETUP_ERROR);
            if (
              messageComplete ||
              (native.type === "message_start" ? receivedMessageStart : !receivedMessageStart) ||
              (receivedStopReason !== null && native.type.startsWith("content_block_"))
            ) {
              throw new Error(
                "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code streamed an out-of-order reply.",
              );
            }
            if (native.type === "message_start") receivedMessageStart = true;
            switch (native.type) {
              case "message_start": {
                const message = (native.message ?? {}) as Record<string, unknown>;
                if (typeof message.id === "string") output.responseId = message.id;
                if (typeof message.model === "string") output.responseModel = message.model;
                applyUsage(output.usage, message.usage);
                start();
                break;
              }
              case "content_block_start": {
                const index = claudeBlockIndex(native.index);
                if (seenBlocks.has(index))
                  throw new Error(
                    "Claude Code returned an invalid or repeated content block index.",
                  );
                seenBlocks.add(index);
                start();
                const block = (native.content_block ?? {}) as Record<string, unknown>;
                const contentIndex = output.content.length;
                blocks.set(index, { index: null, json: "" });
                if (block.type === "text") {
                  const text = typeof block.text === "string" ? block.text : "";
                  output.content.push({ type: "text", text });
                  blocks.set(index, { index: contentIndex, json: "" });
                  stream.push({ type: "text_start", contentIndex, partial: output });
                  if (text)
                    stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
                } else if (block.type === "thinking") {
                  const thinking = typeof block.thinking === "string" ? block.thinking : "";
                  const thinkingSignature =
                    typeof block.signature === "string" ? block.signature : "";
                  output.content.push({ type: "thinking", thinking, thinkingSignature });
                  blocks.set(index, { index: contentIndex, json: "" });
                  stream.push({ type: "thinking_start", contentIndex, partial: output });
                  if (thinking)
                    stream.push({
                      type: "thinking_delta",
                      contentIndex,
                      delta: thinking,
                      partial: output,
                    });
                } else if (block.type === "redacted_thinking") {
                  output.content.push({
                    type: "thinking",
                    thinking: "[Reasoning redacted]",
                    thinkingSignature: String(block.data ?? ""),
                    redacted: true,
                  });
                  stream.push({ type: "thinking_start", contentIndex, partial: output });
                  stream.push({
                    type: "thinking_end",
                    contentIndex,
                    content: "[Reasoning redacted]",
                    partial: output,
                  });
                } else if (block.type === "tool_use") {
                  const input = block.input === undefined ? {} : block.input;
                  if (!input || typeof input !== "object" || Array.isArray(input))
                    throw new Error("The model returned malformed tool arguments.");
                  const name = String(block.name ?? "");
                  // A call the request did not offer (the CLI's own MCP resource tools, or a deferred
                  // tool named before find_tool lists it) goes to the agent loop under a name no offered
                  // tool has, so the loop answers "not found" and the model can recover. The name keeps
                  // to the API's tool-name characters and leaves room for the prefix when replayed.
                  let callName = name.slice(TOOL_PREFIX.length);
                  if (!offeredToolNames.has(name)) {
                    const called = name.startsWith(TOOL_PREFIX) ? callName : name;
                    const base = `${called.slice(0, 36)}_not_offered`;
                    callName = base;
                    for (let suffix = 2; offeredCallNames.has(callName); suffix += 1) {
                      callName = `${base}${suffix}`;
                    }
                  }
                  output.content.push({
                    type: "toolCall",
                    id: typeof block.id === "string" ? block.id : "",
                    name: callName,
                    arguments: input as ToolCall["arguments"],
                  });
                  streamedToolNames.set(contentIndex, name);
                  blocks.set(index, { index: contentIndex, json: "" });
                  stream.push({ type: "toolcall_start", contentIndex, partial: output });
                }
                break;
              }
              case "content_block_delta": {
                const open = blocks.get(claudeBlockIndex(native.index));
                const delta = (native.delta ?? {}) as Record<string, unknown>;
                if (!open)
                  throw new Error(
                    "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code sent a delta for a block that is not open.",
                  );
                if (open.index === null) break;
                const block = output.content[open.index]!;
                if (delta.type === "text_delta" && block.type === "text") {
                  const text = String(delta.text ?? "");
                  block.text += text;
                  stream.push({
                    type: "text_delta",
                    contentIndex: open.index,
                    delta: text,
                    partial: output,
                  });
                } else if (delta.type === "thinking_delta" && block.type === "thinking") {
                  const text = String(delta.thinking ?? "");
                  block.thinking += text;
                  stream.push({
                    type: "thinking_delta",
                    contentIndex: open.index,
                    delta: text,
                    partial: output,
                  });
                } else if (delta.type === "signature_delta" && block.type === "thinking") {
                  if (typeof delta.signature === "string")
                    block.thinkingSignature = delta.signature;
                } else if (delta.type === "input_json_delta" && block.type === "toolCall") {
                  if (typeof delta.partial_json !== "string")
                    throw new Error("The model returned malformed tool arguments.");
                  const json = delta.partial_json;
                  open.json += json;
                  block.arguments = parseStreamingJson(open.json);
                  stream.push({
                    type: "toolcall_delta",
                    contentIndex: open.index,
                    delta: json,
                    partial: output,
                  });
                } else if (
                  delta.type === "text_delta" ||
                  delta.type === "thinking_delta" ||
                  delta.type === "signature_delta" ||
                  delta.type === "input_json_delta"
                ) {
                  throw new Error(
                    "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code sent a delta for a different block type.",
                  );
                }
                break;
              }
              case "content_block_stop": {
                const key = claudeBlockIndex(native.index);
                const open = blocks.get(key);
                if (!open)
                  throw new Error(
                    "ROST_CLAUDE_TERMINAL_MISMATCH: Claude Code stopped a block that is not open.",
                  );
                blocks.delete(key);
                if (open.index === null) break;
                const block = output.content[open.index]!;
                if (block.type === "text") {
                  stream.push({
                    type: "text_end",
                    contentIndex: open.index,
                    content: block.text,
                    partial: output,
                  });
                } else if (block.type === "thinking") {
                  stream.push({
                    type: "thinking_end",
                    contentIndex: open.index,
                    content: block.thinking,
                    partial: output,
                  });
                } else {
                  closedTools.set(open.index, open.json || JSON.stringify(block.arguments));
                }
                break;
              }
              case "message_delta": {
                const delta = (native.delta ?? {}) as Record<string, unknown>;
                applyUsage(output.usage, native.usage);
                const reason = delta.stop_reason;
                if (reason == null) break;
                if (receivedStopReason !== null && receivedStopReason !== reason) {
                  throw new Error("Claude Code returned conflicting stop reasons.");
                }
                receivedStopReason = reason;
                if (reason === "max_tokens") {
                  if (output.content.some((part) => part.type === "toolCall")) {
                    output.stopReason = "error";
                    output.errorMessage = MODEL_OUTPUT_CUT_ERROR;
                  } else {
                    output.stopReason = "length";
                  }
                } else if (reason === "model_context_window_exceeded") {
                  output.stopReason = "error";
                  output.errorMessage = MODEL_CONTEXT_TOO_SMALL_ERROR;
                } else if (reason === "tool_use") {
                  output.stopReason = "toolUse";
                } else if (reason === "refusal") {
                  output.stopReason = "error";
                  output.errorMessage = "The model refused to complete the request";
                } else if (reason === "pause_turn") {
                  output.stopReason = "error";
                  output.errorMessage = "The model paused before completing its reply.";
                } else if (reason === "end_turn" || reason === "stop_sequence") {
                  output.stopReason = "stop";
                } else {
                  output.stopReason = "error";
                  output.errorMessage = "The model returned an unsupported stop reason.";
                }
                break;
              }
              case "message_stop": {
                if (receivedStopReason === null)
                  throw new Error("Claude Code ended a reply without a stop reason.");
                if (blocks.size && output.stopReason !== "error" && output.stopReason !== "length")
                  throw new Error("Claude Code ended a reply with incomplete content blocks.");
                messageComplete = true;
                if (output.stopReason === "error") {
                  finish();
                  return;
                }
                break;
              }
            }
          }
        } catch (error) {
          if (
            !resume ||
            providerAttempted ||
            options.signal?.aborted ||
            !(error instanceof UnusableSavedSession)
          ) {
            throw error;
          }
          discardPrevious = true;
          getLogger().warn(
            "Claude Code could not resume its saved session; loading the stored conversation",
          );
          child?.stop();
        }
      }
    } catch (error) {
      discardTools();
      const aborted = options.signal?.aborted || error instanceof Aborted;
      output.stopReason = aborted ? "aborted" : "error";
      output.errorMessage = aborted
        ? "Request was aborted"
        : (error as NodeJS.ErrnoException)?.code === "ENOENT"
          ? CLAUDE_CODE_NOT_INSTALLED_ERROR
          : error instanceof Error
            ? error.message
            : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    } finally {
      options.signal?.removeEventListener("abort", stop);
      // One turn is all Rakazo asks for: the CLI is done once the reply is complete.
      child?.stop();
      if (place) {
        for (const id of launched) if (id !== saved) void forgetSessionFiles({ id, ...place });
      }
      // Keep an earlier prefix only if it was not replaced, missing, or reported incomplete.
      if (taken && (saved || discardPrevious)) void forgetSessionFiles(taken.session);
      else if (taken) saveSession(taken.key, taken.session);
      if (files)
        await bestEffort(
          "Remove Claude Code request files",
          rm(files, { recursive: true, force: true }),
        );
    }
  })();
  return stream;
}
