import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { expect, it, vi } from "vitest";
import * as nativeCli from "./cli.js";
import { CLAUDE_CODE_PROVIDER_ID, registerClaudeCodeProvider } from "./provider.js";

const binary = process.env.RAKAZO_TEST_CLAUDE;
const modelId = "claude-sonnet-4-6";
const fixtureKey = "offline-fixture";
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

it
  .skipIf(!binary || process.platform === "win32")
  .each([
    "complete",
    "unavailable",
    "cut-stream",
    "bad-request",
    "injected-thinking-rejected",
    "adaptive-thinking-rejected",
    "evicted-session",
    "evicted-anchor",
    "parallel-tools",
    "ambiguous-tool-json",
    "misconfirmed-text",
    "multiple-text",
    "literal-file-mention",
  ] as const)(
  "round-trips a host tool through the real Claude CLI with a %s follow-up",
  { timeout: 30_000 },
  async (scenario) => {
    const home = await mkdtemp(join(tmpdir(), "rakazo-claude-wire-"));
    const evicted = scenario === "evicted-session" || scenario === "evicted-anchor";
    const parallel = scenario === "parallel-tools";
    const multipleText = scenario === "multiple-text";
    const priorThinking = scenario === "injected-thinking-rejected";
    const rejectAdaptive = scenario === "adaptive-thinking-rejected";
    const literalPrompt = scenario === "literal-file-mention" || scenario === "evicted-session";
    const fixtureFile = join(home, "local-only-note.txt");
    const fixtureFileBody = "OFFLINE_ATTACHMENT_NOT_PROVIDED_BY_RAKAZO";
    const mention = `Compare @${fixtureFile} as literal text.`;
    const sentAssistantParts: string[] = [];
    const confirmedTools: unknown[] = [];
    const confirmedText: unknown[] = [];
    const startCli = nativeCli.startClaudeCode;
    const callsFromStdout = vi.spyOn(nativeCli, "startClaudeCode").mockImplementation((...args) => {
      const child = startCli(...args);
      return {
        ...child,
        async write(line) {
          const entry = JSON.parse(line);
          if (entry.type === "assistant")
            sentAssistantParts.push(
              ...entry.message.content.map((part: { type: string }) => part.type),
            );
          return child.write(line);
        },
        async nextLine() {
          const line = await child.nextLine();
          if (line?.trim()) {
            const entry = JSON.parse(line);
            if (entry.type === "assistant" && entry.parent_tool_use_id == null) {
              for (const part of entry.message?.content ?? []) {
                if (part.type === "tool_use")
                  confirmedTools.push({ responseId: entry.message.id, part });
                if (part.type === "text") {
                  confirmedText.push({ responseId: entry.message.id, text: part.text });
                  if (scenario === "misconfirmed-text" && part.text === "Offline verified answer") {
                    part.text = "CONTRADICTORY_TEXT_FIXTURE";
                    return JSON.stringify(entry);
                  }
                }
              }
            }
          }
          return line;
        },
      };
    });
    const calls: Array<{
      tools: string[];
      replayed: boolean;
      replayedThinking: boolean;
      thinkingType: unknown;
      effort: string;
      experimental: boolean;
      hasLiteralMention: boolean;
      hasUnrequestedAttachment: boolean;
    }> = [];
    const server = createServer(async (req, res) => {
      try {
        if (
          req.method !== "POST" ||
          req.url?.split("?")[0] !== "/v1/messages" ||
          req.headers["x-api-key"] !== fixtureKey ||
          calls.length >= 4
        ) {
          res.writeHead(404).end();
          return;
        }
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 256_000) throw new Error("Unexpected fixture request size");
        }
        const request = JSON.parse(raw);
        const first = calls.length === 0;
        calls.push({
          tools: request.tools.map((tool: { name: string }) => tool.name),
          replayed:
            raw.includes("fixture-result") &&
            raw.includes("toolu_fixture") &&
            (!parallel || (raw.includes("fixture-other-result") && raw.includes("toolu_other"))),
          replayedThinking: request.messages.some(
            (message: { content: unknown }) =>
              Array.isArray(message.content) &&
              message.content.some(
                (part) => part.type === "thinking" && part.signature === "sig_fixture",
              ),
          ),
          thinkingType: request.thinking?.type,
          effort: request.output_config?.effort,
          experimental:
            request.context_management !== undefined ||
            /thinking-token-count-|thinking-display-updates-/.test(
              String(req.headers["anthropic-beta"]),
            ),
          hasLiteralMention: raw.includes(mention),
          hasUnrequestedAttachment: raw.includes(fixtureFileBody),
        });
        if (request.model !== modelId) throw new Error("Wrong fixture model");
        if (calls.length === 2 && scenario === "unavailable") {
          res.writeHead(503, { "content-type": "application/json" }).end(
            JSON.stringify({
              type: "error",
              error: { type: "api_error", message: "Synthetic service unavailable" },
            }),
          );
          return;
        }
        if (
          (scenario === "bad-request" && calls.length === 2) ||
          (priorThinking && !first) ||
          (rejectAdaptive && calls.length === 2)
        ) {
          res.writeHead(400, { "content-type": "application/json", "x-should-retry": "false" }).end(
            JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message: rejectAdaptive
                  ? "thinking.type.adaptive is not supported for this model"
                  : "Synthetic upstream rejected this request",
              },
            }),
          );
          return;
        }
        const cut = calls.length === 2 && scenario === "cut-stream";
        const index = first && priorThinking ? 1 : 0;
        const block =
          first || cut
            ? {
                type: "tool_use",
                id: cut ? "toolu_unconfirmed" : "toolu_fixture",
                name: "mcp__rakazo__lookup",
                input: {},
              }
            : { type: "text", text: "" };
        const delta =
          first || cut
            ? {
                type: "input_json_delta",
                partial_json:
                  scenario === "ambiguous-tool-json"
                    ? '{"city":"Taipei","c\\u0069ty":"Tokyo"}'
                    : '{"city":"Taipei"}',
              }
            : { type: "text_delta", text: "Offline verified answer" };
        const events = [
          {
            type: "message_start",
            message: {
              id: `msg_fixture_${calls.length}`,
              type: "message",
              role: "assistant",
              model: modelId,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 6, output_tokens: 1 },
            },
          },
          ...(first && priorThinking
            ? [
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "thinking", thinking: "", signature: "" },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "Synthetic reasoning." },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "signature_delta", signature: "sig_fixture" },
                },
                { type: "content_block_stop", index: 0 },
              ]
            : []),
          { type: "content_block_start", index, content_block: block },
          { type: "content_block_delta", index, delta },
          { type: "content_block_stop", index },
          ...(first && parallel
            ? [
                {
                  type: "content_block_start",
                  index: 1,
                  content_block: {
                    type: "tool_use",
                    id: "toolu_other",
                    name: "mcp__rakazo__lookup",
                    input: {},
                  },
                },
                {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "input_json_delta", partial_json: '{"city":"Tokyo"}' },
                },
                { type: "content_block_stop", index: 1 },
              ]
            : []),
          ...(!first && multipleText
            ? [
                {
                  type: "content_block_start",
                  index: 1,
                  content_block: { type: "text", text: "" },
                },
                {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "text_delta", text: "\nSecond block." },
                },
                { type: "content_block_stop", index: 1 },
              ]
            : []),
          {
            type: "message_delta",
            delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null },
            usage: { output_tokens: 3 },
          },
          { type: "message_stop" },
        ];
        if (request.stream !== true) {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              ...events[0]!.message,
              content: [{ type: "text", text: "A replayed request completed" }],
              stop_reason: "end_turn",
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const payload = (cut ? events.slice(0, 4) : events)
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join("");
        if (cut) {
          res.write(payload);
          setTimeout(() => res.destroy(), 100);
        } else res.end(payload);
      } catch {
        res.writeHead(400).end();
      }
    });
    try {
      if (literalPrompt) await writeFile(fixtureFile, fixtureFileBody, { mode: 0o600 });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback listener");
      const cli = await realpath(binary!);
      const path = process.env.PATH ?? "";
      const env = [
        `HOME=${quote(home)}`,
        `PATH=${quote(path)}`,
        `CLAUDE_CONFIG_DIR=${quote(home)}`,
        "DISABLE_UPDATES=1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
        "DISABLE_TELEMETRY=1",
        `ANTHROPIC_BASE_URL=http://127.0.0.1:${address.port}`,
        `ANTHROPIC_API_KEY=${fixtureKey}`,
        "HTTPS_PROXY=http://127.0.0.1:1",
        "HTTP_PROXY=http://127.0.0.1:1",
        "NO_PROXY=127.0.0.1",
      ];
      const cliPolicy = [
        "CLAUDE_CODE_MAX_RETRIES",
        "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK",
        "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
      ]
        .map((name) => `\${${name}+"${name}=$${name}"}`)
        .join(" ");
      // This test-only launcher does not relax the production CLI environment allowlist.
      const launches = join(home, "launches");
      // Reproduce a disappearance after Rakazo's preflight, but before the pinned CLI opens it.
      const evict = evicted
        ? `${quote(process.execPath)} -e ${quote(`
const fs = require("node:fs"), { join } = require("node:path");
const [projects, scenario, ...args] = process.argv.slice(1);
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const session = flag("--resume"), anchor = flag("--resume-session-at");
if (!session || !anchor) process.exit(0);
const files = fs.readdirSync(projects).map((dir) => join(projects, dir, session + ".jsonl"))
  .filter((file) => fs.existsSync(file));
if (files.length !== 1) throw new Error("Expected exactly one synthetic transcript");
const [file] = files;
if (scenario === "evicted-session") fs.renameSync(file, file + ".fixture-evicted");
else {
  const lines = fs.readFileSync(file, "utf8").split("\\n");
  const kept = lines.filter((line) => !line || JSON.parse(line).uuid !== anchor);
  if (kept.length !== lines.length - 1) throw new Error("Expected one synthetic anchor");
  fs.writeFileSync(file, kept.join("\\n"));
}`)} ${quote(join(home, "projects"))} ${quote(scenario)} "$@" || exit 2\n`
        : "";
      await writeFile(
        join(home, "claude"),
        `#!/bin/sh\nif [ "$1" = -p ]; then printf '%s\\n' --fixture-launch "$@" >> ${quote(launches)}; fi\n${evict}exec /usr/bin/env -i ${env.join(" ")} ${cliPolicy} ${quote(cli)} "$@"\n`,
        {
          mode: 0o700,
        },
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("CLAUDE_CONFIG_DIR", home);
      vi.stubEnv("PATH", `${home}${delimiter}${path}`);
      const models = registerClaudeCodeProvider(builtinModels(), {
        modelId,
        accessCheck: async () => undefined,
      });
      const model = models.getModel(CLAUDE_CODE_PROVIDER_ID, modelId)!;
      const context: Context = {
        messages: [
          { role: "user", content: literalPrompt ? mention : "Read the fixture.", timestamp: 1 },
        ],
        tools: [
          {
            name: "lookup",
            description: "Look up a fixture",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        ],
      };
      const run = (value: Context) =>
        models
          .streamSimple(model, value, {
            sessionId: "cli-qualification",
            reasoning: "medium",
            signal: AbortSignal.timeout(12_000),
          })
          .result();
      const first = await run(context);
      if (scenario === "ambiguous-tool-json") {
        expect(first.stopReason).toBe("error");
        expect(first.errorMessage).toContain("malformed tool arguments");
        expect(first.content.some((part) => part.type === "toolCall")).toBe(false);
        expect(calls).toHaveLength(1);
        expect(confirmedTools).toEqual([
          expect.objectContaining({ part: expect.objectContaining({ input: { city: "Tokyo" } }) }),
        ]);
        return;
      }
      expect(first.errorMessage).toBeUndefined();
      if (literalPrompt) {
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          hasLiteralMention: true,
          hasUnrequestedAttachment: false,
        });
      }
      expect(first.stopReason).toBe("toolUse");
      expect(first.content).toEqual([
        ...(priorThinking
          ? [
              expect.objectContaining({
                type: "thinking",
                thinking: "Synthetic reasoning.",
                thinkingSignature: "sig_fixture",
              }),
            ]
          : []),
        expect.objectContaining({
          type: "toolCall",
          name: "lookup",
          id: "toolu_fixture",
          arguments: { city: "Taipei" },
        }),
        ...(parallel
          ? [
              expect.objectContaining({
                type: "toolCall",
                name: "lookup",
                id: "toolu_other",
                arguments: { city: "Tokyo" },
              }),
            ]
          : []),
      ]);
      expect(confirmedTools).toEqual([
        expect.objectContaining({
          responseId: "msg_fixture_1",
          part: expect.objectContaining({
            id: "toolu_fixture",
            name: "mcp__rakazo__lookup",
            input: { city: "Taipei" },
          }),
        }),
        ...(parallel
          ? [
              expect.objectContaining({
                responseId: "msg_fixture_1",
                part: expect.objectContaining({
                  id: "toolu_other",
                  name: "mcp__rakazo__lookup",
                  input: { city: "Tokyo" },
                }),
              }),
            ]
          : []),
      ]);
      const firstArgs = (await readFile(launches, "utf8")).trimEnd().split("\n");
      const savedId = firstArgs[firstArgs.indexOf("--session-id") + 1];
      const projects = join(home, "projects");
      const [project] = (await readdir(projects, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      const saved = (await readFile(join(projects, project!, `${savedId}.jsonl`), "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const followUp: Context["messages"] = [
        ...context.messages,
        first,
        {
          role: "toolResult",
          toolCallId: "toolu_fixture",
          toolName: "lookup",
          timestamp: 2,
          content: [
            { type: "text", text: literalPrompt ? `fixture-result\n${mention}` : "fixture-result" },
          ],
          isError: false,
        },
        ...(parallel
          ? [
              {
                role: "toolResult" as const,
                toolCallId: "toolu_other",
                toolName: "lookup",
                timestamp: 3,
                content: [{ type: "text" as const, text: "fixture-other-result" }],
                isError: false,
              },
            ]
          : []),
      ];
      const last = await run({ ...context, messages: followUp });
      if (literalPrompt) {
        expect(calls[1]).toMatchObject({
          hasLiteralMention: true,
          hasUnrequestedAttachment: false,
        });
      }
      if (scenario === "misconfirmed-text") {
        expect(confirmedText).toEqual([
          { responseId: "msg_fixture_2", text: "Offline verified answer" },
        ]);
        expect(calls.map(({ replayed }) => replayed)).toEqual([false, true]);
        expect(last.stopReason).toBe("error");
        expect(last.errorMessage).toContain("did not confirm the streamed text");
        expect(last.errorMessage).not.toContain("CONTRADICTORY_TEXT_FIXTURE");
        return;
      }
      if (priorThinking) {
        expect(sentAssistantParts).toEqual(["thinking", "tool_use"]);
        // A synthetic signature on an injected assistant frame does not prove provider replay.
        expect(calls.map(({ replayedThinking }) => replayedThinking)).toEqual([false, false]);
      }
      if (rejectAdaptive) {
        // The native CLI can resend after a definitive capability rejection, not a host retry.
        expect(calls.map(({ replayed }) => replayed)).toEqual([false, true, true]);
        expect(calls.map(({ thinkingType }) => thinkingType)).toEqual([
          "adaptive",
          "adaptive",
          "enabled",
        ]);
      } else {
        expect(calls.map(({ replayed }) => replayed)).toEqual([false, true]);
        expect(calls.map(({ thinkingType }) => thinkingType)).toEqual(["adaptive", "adaptive"]);
      }
      const readLaunches = async () =>
        (await readFile(launches, "utf8"))
          .split("--fixture-launch\n")
          .slice(1)
          .map((args) => args.trimEnd().split("\n"));
      const [firstLaunch, secondLaunch, ...extraLaunches] = await readLaunches();
      if (evicted) {
        expect(extraLaunches).toHaveLength(1);
        expect(extraLaunches[0]).not.toContain("--resume");
        expect(last.errorMessage).toBeUndefined();
        expect(last.stopReason).toBe("stop");
        expect(last.content).toEqual([{ type: "text", text: "Offline verified answer" }]);
      } else expect(extraLaunches).toEqual([]);
      expect(firstLaunch).not.toContain("--resume");
      expect(secondLaunch).toContain("--fork-session");
      expect(secondLaunch?.[secondLaunch.indexOf("--resume") + 1]).toBe(
        firstLaunch?.[firstLaunch.indexOf("--session-id") + 1],
      );
      const anchor = secondLaunch?.[secondLaunch.indexOf("--resume-session-at") + 1];
      expect(saved.filter(({ uuid }) => uuid === anchor)).toEqual([
        expect.objectContaining({ sessionId: savedId, uuid: anchor }),
      ]);
      for (const call of calls) {
        expect(call).toMatchObject({
          tools: ["mcp__rakazo__lookup"],
          effort: "medium",
          experimental: false,
        });
      }
      if (multipleText) {
        expect(last.stopReason).toBe("stop");
        expect(last.content).toEqual([
          { type: "text", text: "Offline verified answer" },
          { type: "text", text: "\nSecond block." },
        ]);
        expect(confirmedText).toEqual([
          { responseId: "msg_fixture_2", text: "Offline verified answer" },
          { responseId: "msg_fixture_2", text: "\nSecond block." },
        ]);
        return;
      }
      if (
        scenario === "complete" ||
        parallel ||
        rejectAdaptive ||
        scenario === "literal-file-mention"
      ) {
        expect(last.errorMessage).toBeUndefined();
        expect(last.stopReason).toBe("stop");
        expect(last.content).toEqual([{ type: "text", text: "Offline verified answer" }]);
        if (rejectAdaptive) return;
        const continued = await run({
          ...context,
          messages: [
            ...followUp,
            last,
            { role: "user", content: "Continue the fixture.", timestamp: 3 },
          ],
        });
        expect(continued.stopReason).toBe("stop");
        expect(calls.map(({ replayed }) => replayed)).toEqual([false, true, true]);
        if (literalPrompt) {
          expect(calls.map(({ hasUnrequestedAttachment }) => hasUnrequestedAttachment)).toEqual([
            false,
            false,
            false,
          ]);
        }
        const [, , thirdLaunch, ...laterLaunches] = await readLaunches();
        expect(laterLaunches).toEqual([]);
        expect(thirdLaunch).toContain("--fork-session");
        expect(thirdLaunch?.[thirdLaunch.indexOf("--resume") + 1]).toBe(
          secondLaunch?.[secondLaunch.indexOf("--session-id") + 1],
        );
      } else if (!evicted) {
        expect(last.stopReason).toBe("error");
        expect(last.content.some((part) => part.type === "toolCall")).toBe(false);
        if (scenario === "unavailable") expect(last.errorMessage).toMatch(/503|unavailable/i);
        if (scenario === "bad-request" || priorThinking)
          expect(last.errorMessage).toMatch(/400|rejected/i);
      }
    } finally {
      callsFromStdout.mockRestore();
      vi.unstubAllEnvs();
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true });
    }
  },
);
