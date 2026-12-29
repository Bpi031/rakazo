// A stand-in for the `claude` CLI that speaks its stream-json protocol, for offline tests.
// Usage: node fake-cli.test-support.mjs <scenario> <record file> ...cli args
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [scenario, recordPath, ...args] = process.argv.slice(2);
const sessionArg = args.indexOf("--session-id");
const sessionId = sessionArg < 0 ? undefined : args[sessionArg + 1];
const foreignSession = "00000000-0000-4000-8000-000000000001";
let promptId;
let resultIndex = 0;
const out = (event, ending = "\n") => {
  const line = JSON.stringify({
    session_id: sessionId,
    ...(event.type === "result" ? { result_index: resultIndex++ } : {}),
    ...event,
  });
  if (scenario === "tool-envelope-duplicate-key" && event.type === "assistant")
    return process.stdout.write(
      `{"session_id":"PRIVATE_STREAM_DIAGNOSTIC",${line.slice(1)}${ending}`,
    );
  return process.stdout.write(`${line}${ending}`);
};
const streamRecord = (event) => ({
  type: "stream_event",
  parent_tool_use_id: null,
  event,
  ...(scenario === "tool-interrupted-reply" && event.type === "message_start"
    ? { resume_reason: "interrupted_turn" }
    : {}),
  ...(scenario === "wrong-prompt-stream" && event.type === "message_start"
    ? { user_message_uuid: foreignSession }
    : {}),
  ...(scenario === "foreign-tool-stream" && event.type === "content_block_start"
    ? { session_id: foreignSession }
    : {}),
});
const stream = (event) => out(streamRecord(event));

/** Prints a subcommand's output and exits once it is flushed. */
const reply = (text, code = 0) => process.stdout.write(text, () => process.exit(code));

if (
  (scenario === "hang-version" && args[0] === "--version") ||
  (scenario === "hang-auth" && args[0] === "auth")
) {
  writeFileSync(recordPath, JSON.stringify({ args }));
  setTimeout(() => writeFileSync(`${recordPath}.survived`, ""), 1_000);
  setInterval(() => {}, 1_000);
} else if (args[0] === "--version") {
  reply(scenario === "old-version" ? "2.0.1 (Claude Code)\n" : "2.1.311 (Claude Code)\n");
} else if (args[0] === "auth") {
  // The real command also names the account; the bridge must read only `loggedIn`.
  const signedIn = scenario !== "signed-out";
  reply(
    `${JSON.stringify({ loggedIn: signedIn, authMethod: "claude.ai", email: "someone@example.com" })}\n`,
    signedIn ? 0 : 1,
  );
} else {
  await chat();
}

/** Talks to the tool inventory server the way the CLI would. */
async function inventory() {
  const at = args.indexOf("--mcp-config");
  if (at < 0) return { tools: [] };
  const server = JSON.parse(readFileSync(args[at + 1], "utf8")).mcpServers.rakazo;
  const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return JSON.parse((await lines.next()).value);
  };
  const init = await request(1, "initialize", { protocolVersion: "2025-06-18" });
  const { result } = await request(2, "tools/list", {});
  const call = await request(3, "tools/call", { name: result.tools[0]?.name, arguments: {} });
  child.kill();
  return { init: init.result, tools: result.tools, call: call.result };
}

/** Answers one stream-json request the way the CLI would, by scenario. */
async function chat() {
  writeFileSync(`${recordPath}.spawned`, "");
  if (scenario === "slow-reply") await new Promise((resolve) => setTimeout(resolve, 300));
  const tools = await inventory();
  const names = tools.tools.map((tool) => `mcp__rakazo__${tool.name}`);
  const init = (toolNames = names) =>
    out({
      type: "system",
      subtype: "init",
      tools:
        scenario === "built-in-tools"
          ? ["Bash", "Read"]
          : scenario === "unexpected-inventory-tool"
            ? ["mcp__rakazo__PRIVATE_UNOFFERED_TOOL"]
            : toolNames,
      mcp_servers:
        tools.tools.length && scenario !== "no-tool-server"
          ? [
              { name: "rakazo", status: "connected" },
              ...(scenario === "foreign-mcp-server"
                ? [{ name: "PRIVATE_UNOFFERED_SERVER", status: "connected" }]
                : []),
            ]
          : [],
    });
  if (scenario !== "missing-tool-init") {
    init(
      ["partial-tool-inventory", "late-tool-inventory"].includes(scenario)
        ? names.slice(0, 1)
        : names,
    );
  }
  if (scenario === "replayed-shutdown" && args.includes("--resume")) {
    out({
      type: "system",
      subtype: "worker_shutting_down",
      reason: "host_exit",
      session_id: args[args.indexOf("--resume") + 1],
    });
  }
  if (
    [
      "lost-session",
      "missing-session-after-api-retry",
      "missing-anchor",
      "missing-anchor-after-api-retry",
      "unrelated-missing-anchor",
      "missing-anchor-after-inference",
      "unowned-missing-anchor",
      "missing-session-with-usage",
      "missing-session-without-duration",
      "missing-session-policy-denial",
      "missing-unrelated-target",
    ].includes(scenario) &&
    args.includes("--resume")
  ) {
    writeFileSync(`${recordPath}.resumed`, "");
    if (scenario.endsWith("after-api-retry")) {
      out({
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        retry_delay_ms: 10,
        error_status: 429,
      });
    }
    out({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
      duration_api_ms:
        scenario === "missing-anchor-after-inference"
          ? 8
          : scenario === "missing-session-without-duration"
            ? undefined
            : 0,
      total_cost_usd: 0,
      usage: { input_tokens: scenario === "missing-session-with-usage" ? 3 : 0, output_tokens: 0 },
      modelUsage: {},
      startup_failure_reason:
        scenario === "missing-session-policy-denial"
          ? "provider_not_allowed"
          : scenario === "missing-unrelated-target"
            ? "resume_target_not_found"
            : undefined,
      ...(scenario === "unowned-missing-anchor" ? { session_id: undefined } : {}),
      errors: [
        scenario === "missing-unrelated-target"
          ? `No conversation found with session ID: ${foreignSession}`
          : scenario.includes("anchor")
            ? `No message found with message.uuid of: ${scenario === "unrelated-missing-anchor" ? foreignSession : args[args.indexOf("--resume-session-at") + 1]}`
            : "No conversation found with that session ID",
      ],
    });
    return;
  }
  if (scenario === "deaf") {
    // Stays up without reading its input, so a large write never completes.
    setInterval(() => {}, 60_000);
    return;
  }

  const frames = [];
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (frame.type === "user" && frame.shouldQuery === false) {
      out({
        type: "result",
        subtype: scenario === "replay-error-subtype" ? "error_during_execution" : "success",
        is_error: false,
        num_turns: scenario === "no-replay" ? 1 : 0,
        result: "",
        duration_api_ms: 0,
        total_cost_usd: 0,
        usage: { input_tokens: scenario === "replay-billed" ? 5 : 0, output_tokens: 0 },
        modelUsage: {},
        ...(scenario === "replay-duplicate-result" ? { result_index: 0 } : {}),
      });
    } else if (frame.type === "user" && frame.uuid) {
      writeFileSync(`${recordPath}.live-prompt`, "");
    }
  }
  promptId = frames.at(-1)?.uuid;
  // Claude Code can insert a prompt snapshot between the live user frame and the assistant.
  if (process.env.CLAUDE_CONFIG_DIR?.startsWith(tmpdir()) && promptId) {
    const folder = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-rakazo");
    mkdirSync(folder, { recursive: true });
    const entries = [{ type: "user", uuid: promptId, parentUuid: null }];
    if (scenario === "tool-with-foreign-anchor")
      entries.unshift({ type: "user", uuid: "different-prompt", parentUuid: null });
    for (const n of [1, 2]) {
      const anchor = { type: "attachment", uuid: `before-reply-${n}`, parentUuid: promptId };
      if (scenario !== "tool-with-missing-anchor") entries.push(anchor);
      if (scenario === "tool-with-duplicate-anchor") entries.push(anchor);
      if (scenario === "tool-with-foreign-anchor") anchor.parentUuid = "different-prompt";
      entries.push({ type: "assistant", uuid: `reply-${n}`, parentUuid: anchor.uuid });
    }
    const transcript = entries.map((entry) => JSON.stringify({ ...entry, sessionId })).join("\n");
    writeFileSync(
      join(folder, `${sessionId}.jsonl`),
      scenario === "tool-with-partial-reply" ? transcript : `${transcript}\n`,
    );
  }
  const system = readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8");
  writeFileSync(
    recordPath,
    JSON.stringify({
      args,
      env: process.env,
      cwd: process.cwd(),
      cwdEntries: readdirSync(process.cwd()),
      cwdMode: statSync(process.cwd()).mode & 0o777,
      system,
      frames,
      tools,
    }),
  );

  if (scenario === "rate-limit-on-resume" && args.includes("--resume")) {
    out({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      api_error_status: 429,
      errors: ["Fixture API rate limit"],
    });
    return;
  }

  /** Writes a marker if the process is still running later, which it should not be. */
  function lingerAfter(ms) {
    setTimeout(() => {
      writeFileSync(`${recordPath}.survived`, "still running");
      process.exit(0);
    }, ms);
  }

  const usage = {
    input_tokens: 12,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 4,
    output_tokens: 1,
  };
  const failWith = (error, text) => {
    out({
      type: "assistant",
      error,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    out({ type: "result", subtype: "success", is_error: true, num_turns: 1, result: text });
  };

  switch (scenario) {
    case "slow-reply":
    case "late-error":
    case "result-aborted-streaming":
    case "result-hook-stopped":
    case "result-mismatched-stop":
    case "text-envelope-missing":
    case "text-envelope-extra":
    case "text-envelope-wrong-message":
    case "content-before-message-start":
    case "content-after-message-stop":
    case "future-stream-event":
    case "lost-session":
    case "missing-session-after-api-retry":
    case "missing-anchor":
    case "missing-anchor-after-api-retry":
    case "unrelated-missing-anchor":
    case "missing-anchor-after-inference":
    case "unowned-missing-anchor":
    case "missing-session-with-usage":
    case "missing-session-without-duration":
    case "missing-session-policy-denial":
    case "missing-unrelated-target":
    case "rate-limit-on-resume":
    case "context-limit":
    case "text-limit":
    case "paused-provider-turn":
    case "missing-stop-reason":
    case "unknown-stop-reason":
    case "seeded-text":
    case "seeded-text-signature-update":
    case "nested-assistant-error":
    case "agent-id-assistant-error":
    case "foreign-result":
    case "api-retry-reply":
    case "versioned-reply":
    case "conversation-reset":
    case "model-refusal-no-fallback":
    case "transcript-writes-lost":
    case "parent-transcript-writes-lost":
    case "config-writes-lost":
    case "replayed-shutdown":
    case "owned-prompt-reply":
    case "replay-billed":
    case "replay-duplicate-result":
    case "replay-error-subtype":
    case "reply": {
      const seeded = scenario.startsWith("seeded-text");
      if (scenario === "api-retry-reply") {
        out({ type: "system", subtype: "api_retry", attempt: 1, error_status: 529 });
      }
      if (scenario === "nested-assistant-error" || scenario === "agent-id-assistant-error") {
        out({
          type: "assistant",
          ...(scenario === "nested-assistant-error"
            ? { parent_tool_use_id: "toolu_nested" }
            : { parent_tool_use_id: null, agent_id: "fixture-agent" }),
          uuid: "nested-reply",
          error: "server_error",
          message: { role: "assistant", content: [{ type: "text", text: "PRIVATE_NESTED_ERROR" }] },
        });
      }
      if (scenario === "content-before-message-start") {
        stream({
          type: "content_block_start",
          index: 21,
          content_block: { type: "text", text: "Wrong turn" },
        });
        stream({ type: "content_block_stop", index: 21 });
      }
      stream({
        type: "message_start",
        message: {
          id: "msg_1",
          model: scenario === "versioned-reply" ? "claude-sonnet-5-20261101" : "claude-sonnet-5",
          usage,
        },
      });
      stream({
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "thinking",
          ...(seeded ? { thinking: "First. ", signature: "sig-initial" } : {}),
        },
      });
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Let me think." },
      });
      if (scenario !== "seeded-text")
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-1" },
        });
      stream({ type: "content_block_stop", index: 0 });
      stream({
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: seeded ? "Prefix: " : "" },
      });
      stream({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Hello" },
      });
      stream({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: " there" },
      });
      stream({ type: "content_block_stop", index: 1 });
      stream({
        type: "message_delta",
        delta: {
          stop_reason:
            scenario === "missing-stop-reason"
              ? null
              : ({
                  "context-limit": "model_context_window_exceeded",
                  "text-limit": "max_tokens",
                  "paused-provider-turn": "pause_turn",
                  "unknown-stop-reason": "future_stop_reason",
                }[scenario] ?? "end_turn"),
        },
        usage: { output_tokens: 7 },
      });
      stream({ type: "message_stop" });
      if (scenario === "content-after-message-stop") {
        stream({
          type: "content_block_start",
          index: 22,
          content_block: { type: "text", text: "Wrong turn" },
        });
      }
      if (scenario === "future-stream-event") stream({ type: "fixture_future_notice" });
      const textBlock = { type: "text", text: seeded ? "Prefix: Hello there" : "Hello there" };
      out({
        type: "assistant",
        uuid: "reply-1",
        message: {
          id: scenario === "text-envelope-wrong-message" ? "msg_other" : "msg_1",
          role: "assistant",
          content:
            scenario === "text-envelope-missing"
              ? []
              : scenario === "text-envelope-extra"
                ? [textBlock, textBlock]
                : [textBlock],
        },
      });
      if (scenario === "conversation-reset") {
        out({ type: "conversation_reset", new_conversation_id: foreignSession, trigger: "clear" });
      }
      if (scenario === "model-refusal-no-fallback") {
        out({
          type: "system",
          subtype: "model_refusal_no_fallback",
          original_model: "PRIVATE_ROUTE",
        });
      }
      if (scenario.endsWith("writes-lost")) {
        out({
          type: "system",
          subtype: "session_writes_lost",
          error_code: "ENOSPC",
          lost: [scenario === "config-writes-lost" ? "global_config" : "transcript"],
          ...(scenario === "parent-transcript-writes-lost"
            ? { transcript_session_ids: [args[args.indexOf("--resume") + 1]] }
            : {}),
        });
      }
      out({
        type: "result",
        subtype: "success",
        is_error: scenario === "late-error",
        num_turns: 1,
        ...(scenario === "owned-prompt-reply"
          ? {
              user_message_uuid: promptId ?? foreignSession,
              user_message_uuids: [promptId ?? foreignSession],
            }
          : {}),
        ...(scenario === "foreign-result" ? { session_id: foreignSession } : {}),
        ...(scenario === "late-error" ? { result: "API Error: 503 final result failed" } : {}),
        ...(scenario === "result-aborted-streaming"
          ? { terminal_reason: "aborted_streaming" }
          : {}),
        ...(scenario === "result-hook-stopped" ? { terminal_reason: "hook_stopped" } : {}),
        ...(scenario === "result-mismatched-stop"
          ? { terminal_reason: "completed", stop_reason: "tool_use" }
          : {}),
      });
      break;
    }
    case "unoffered-tool":
    case "wrong-prefix":
    case "bare-tool":
    case "incomplete-tool":
    case "invalid-utf8-tool":
    case "split-utf8-tool":
    case "oversized-tool-frame":
    case "unterminated-tool-terminal":
    case "cut-tool":
    case "malformed-tool":
    case "tool-late-error":
    case "tool-result-aborted":
    case "tool-result-deferred":
    case "tool-result-api-error":
    case "tool-result-unverified":
    case "tool-result-index-gap":
    case "tool-envelope-different-input":
    case "tool-envelope-missing-call":
    case "tool-envelope-wrong-message":
    case "tool-envelope-extra-call":
    case "tool-envelope-duplicate-key":
    case "tool-args-nested-duplicate":
    case "tool-args-lone-surrogate":
    case "tool-args-nonfinite":
    case "tool-args-distinct-scopes":
    case "tool-result-multiple-replies":
    case "tool-stream-error":
    case "tool-late-api-retry":
    case "tool-conflicting-terminal":
    case "duplicate-tool-id":
    case "duplicate-block-index":
    case "missing-tool-id":
    case "seeded-tool":
    case "tool-closed-block-delta":
    case "tool-orphan-delta":
    case "tool-wrong-delta-type":
    case "tool-duplicate-block-stop":
    case "tool-with-unclosed-unknown-block":
    case "tool-with-unknown-block":
    case "tool-with-missing-anchor":
    case "tool-with-duplicate-anchor":
    case "tool-with-foreign-anchor":
    case "tool-with-partial-reply":
    case "foreign-tool-stream":
    case "tool-aborted":
    case "model-fallback":
    case "foreign-model-fallback":
    case "tool-compaction":
    case "tool-worker-shutdown":
    case "tool-interrupted-reply":
    case "tool-interrupted-result":
    case "wrong-prompt-stream":
    case "wrong-prompt-result":
    case "merged-prompt-result":
    case "notification-result":
    case "missing-tool-init":
    case "partial-tool-inventory":
    case "late-tool-inventory":
    case "tool-inventory-shrinks":
    case "foreign-mcp-server":
    case "tool-archived":
    case "tool-first":
    case "tool": {
      process.on("SIGTERM", () => {});
      if (scenario === "late-tool-inventory") init();
      if (scenario.endsWith("model-fallback")) {
        out({
          type: "system",
          subtype: "model_refusal_fallback",
          original_model: "PRIVATE_ROUTE",
          fallback_model: "PRIVATE_FALLBACK",
          ...(scenario === "foreign-model-fallback" ? { session_id: foreignSession } : {}),
        });
      }
      const wireToolName =
        {
          "tool-first": names[0],
          "tool-archived": names[0],
          "unoffered-tool": "mcp__rakazo__feedback",
          "wrong-prefix": "mcp__other__lookup",
          "bare-tool": "lookup",
        }[scenario] ?? "mcp__rakazo__lookup";
      const injectedJson = {
        "tool-first": '{"month":"2027-02"}',
        "tool-archived": '{"month":"2020-02","corpId":"TEST"}',
        "tool-args-nested-duplicate": '{"city":"Taipei","nested":[{"city":"A","c\\u0069ty":"B"}]}',
        "tool-args-lone-surrogate": '{"city":"\\ud800"}',
        "tool-args-nonfinite": '{"city":"Taipei","limit":1e999}',
        "tool-args-distinct-scopes":
          '{"city":"Taipei","other":{"city":"Osaka"},"note":"\\ud83d\\ude00"}',
      }[scenario];
      stream({ type: "message_start", message: { id: "msg_2", usage } });
      stream({
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: scenario === "missing-tool-id" ? undefined : "toolu_1",
          name: wireToolName,
          input: scenario === "seeded-tool" ? { city: "Taipei" } : {},
        },
      });
      if (injectedJson) {
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: injectedJson },
        });
      } else if (scenario !== "seeded-tool") {
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"city":' },
        });
        if (scenario === "oversized-tool-frame") {
          process.stdout.write(`{"type":"stream_event","fixture":"${"x".repeat(4 * 1024 * 1024)}`);
          lingerAfter(800);
          return;
        }
        if (scenario === "invalid-utf8-tool" || scenario === "split-utf8-tool") {
          const delta = streamRecord({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '"\u53f0\u5317"}' },
          });
          const bytes = Buffer.from(`${JSON.stringify({ session_id: sessionId, ...delta })}\r\n`);
          const offset = bytes.indexOf(Buffer.from("\u53f0"));
          if (scenario === "invalid-utf8-tool") bytes[offset + 1] = 0xff;
          await new Promise((resolve) =>
            process.stdout.write(bytes.subarray(0, offset + 1), resolve),
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
          process.stdout.write(bytes.subarray(offset + 1));
        } else if (scenario !== "cut-tool" && scenario !== "malformed-tool") {
          stream({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '"Taipei"}' },
          });
        }
      }
      if (scenario === "tool-wrong-delta-type") {
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "not tool JSON" },
        });
      }
      if (!["incomplete-tool", "duplicate-block-index"].includes(scenario))
        stream({ type: "content_block_stop", index: 0 });
      if (scenario === "tool-closed-block-delta" || scenario === "tool-orphan-delta") {
        stream({
          type: "content_block_delta",
          index: scenario === "tool-closed-block-delta" ? 0 : 11,
          delta: { type: "input_json_delta", partial_json: '{"city":"elsewhere"}' },
        });
      }
      if (scenario === "tool-duplicate-block-stop")
        stream({ type: "content_block_stop", index: 0 });
      if (["tool-with-unknown-block", "tool-with-unclosed-unknown-block"].includes(scenario)) {
        stream({
          type: "content_block_start",
          index: 1,
          content_block: { type: "fixture_opaque_block" },
        });
        stream({ type: "content_block_delta", index: 1, delta: { type: "fixture_future_delta" } });
        if (scenario === "tool-with-unknown-block")
          stream({ type: "content_block_stop", index: 1 });
      }
      if (["duplicate-tool-id", "duplicate-block-index"].includes(scenario)) {
        const index = scenario === "duplicate-tool-id" ? 1 : 0;
        stream({
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: scenario === "duplicate-tool-id" ? "toolu_1" : "toolu_2",
            name: "mcp__rakazo__lookup",
            input: {},
          },
        });
        stream({
          type: "content_block_delta",
          index,
          delta: {
            type: "input_json_delta",
            partial_json: '{"city":"Paris"}',
          },
        });
        stream({ type: "content_block_stop", index });
      }
      stream({
        type: "message_delta",
        delta: { stop_reason: scenario === "cut-tool" ? "max_tokens" : "tool_use" },
        usage: { output_tokens: 9 },
      });
      if (scenario === "tool-stream-error") {
        stream({
          type: "error",
          error: { type: "overloaded_error", message: "PRIVATE_STREAM_DIAGNOSTIC" },
        });
      }
      if (scenario === "tool-conflicting-terminal") {
        stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
      }
      if (scenario !== "tool-aborted") stream({ type: "message_stop" });
      if (scenario === "tool-late-api-retry") {
        out({ type: "system", subtype: "api_retry", attempt: 1, error_status: 529 });
      }
      out({
        type: "assistant",
        uuid: "reply-2",
        ...(scenario === "tool-aborted" ? { aborted: true } : {}),
        message: {
          id: scenario === "tool-envelope-wrong-message" ? "other-message" : "msg_2",
          role: "assistant",
          content:
            scenario === "tool-envelope-missing-call"
              ? []
              : [
                  {
                    type: "tool_use",
                    id: "toolu_1",
                    name: wireToolName,
                    input: injectedJson
                      ? JSON.parse(injectedJson)
                      : {
                          city:
                            scenario === "tool-envelope-different-input"
                              ? "Tokyo"
                              : scenario === "split-utf8-tool"
                                ? "\u53f0\u5317"
                                : "Taipei",
                        },
                  },
                  ...(scenario === "tool-envelope-extra-call"
                    ? [
                        {
                          type: "tool_use",
                          id: "toolu_extra",
                          name: "mcp__rakazo__lookup",
                          input: {},
                        },
                      ]
                    : []),
                ],
        },
      });
      if (scenario === "tool-worker-shutdown") {
        out({ type: "system", subtype: "worker_shutting_down", reason: "host_exit" });
        return;
      }
      if (scenario === "tool-compaction") {
        out({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 123000 },
        });
      }
      if (scenario === "tool-inventory-shrinks") init(names.slice(0, 1));
      if (scenario === "tool-result-multiple-replies")
        stream({ type: "message_start", message: { id: "second-provider-reply", usage } });
      // The CLI refuses to run the tool and stops at its turn limit.
      out(
        {
          type: "result",
          subtype: scenario === "tool-late-error" ? "success" : "error_max_turns",
          is_error: true,
          num_turns: 1,
          ...(scenario === "tool-interrupted-result" ? { resume_reason: "interrupted_turn" } : {}),
          ...(scenario === "wrong-prompt-result" ? { user_message_uuid: foreignSession } : {}),
          ...(scenario === "merged-prompt-result"
            ? { user_message_uuid: promptId, user_message_uuids: [foreignSession, promptId] }
            : {}),
          ...(scenario === "notification-result"
            ? { origin: { kind: "task-notification", subkind: "scheduled-trigger" } }
            : {}),
          ...(scenario === "tool-late-error"
            ? { result: "API Error: 503 final result failed" }
            : {}),
          ...(scenario === "tool-result-aborted" ? { terminal_reason: "aborted_tools" } : {}),
          ...(scenario === "tool-result-deferred"
            ? {
                subtype: "success",
                is_error: false,
                terminal_reason: "tool_deferred",
                stop_reason: "tool_deferred",
                deferred_tool_use: {
                  id: "toolu_1",
                  name: "mcp__rakazo__lookup",
                  input: { city: "PRIVATE_CITY" },
                },
              }
            : {}),
          ...(scenario === "tool-result-api-error"
            ? { terminal_reason: "api_error", api_error_status: 503 }
            : {}),
          ...(scenario === "tool-result-unverified"
            ? {
                subtype: "success",
                is_error: false,
                terminal_reason: "completed",
                stop_reason: "tool_use",
              }
            : {}),
          ...(scenario === "tool-result-index-gap" ? { result_index: 1 } : {}),
          ...(scenario === "tool"
            ? {
                num_turns: 2,
                terminal_reason: "max_turns",
                stop_reason: "tool_use",
                api_error_status: null,
              }
            : {}),
        },
        scenario === "unterminated-tool-terminal" ? "" : "\n",
      );
      if (scenario === "unterminated-tool-terminal") return;
      // A CLI that kept going would run the tool or ask the model again.
      lingerAfter(800);
      break;
    }
    case "unexpected-inventory-tool":
      failWith("server_error", "PRIVATE_SENTINEL_MODEL_ERROR");
      break;
    case "hang": {
      stream({ type: "message_start", message: { id: "msg_3", usage } });
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Partial" },
      });
      lingerAfter(800);
      break;
    }
    case "assistant-output-limit":
      failWith("max_output_tokens", "PRIVATE_LIMIT_DIAGNOSTIC");
      break;
    case "rate-limit":
      failWith(
        "rate_limit",
        'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of requests has exceeded your rate limit"}}',
      );
      break;
    case "usage-limit":
      failWith("rate_limit", "You've hit your usage limit for this plan.");
      break;
    case "billing":
      failWith("billing_error", "Your credit balance is too low to access the API.");
      break;
    case "rejected-login":
      failWith("authentication_failed", "Invalid API key · Please run /login");
      break;
    case "not-json":
      process.stdout.write("Welcome to Claude Code!\n");
      break;
    case "crash":
      process.stderr.write("fatal: token sk-fake-123 was rejected\n");
      process.exit(3);
      break;
    default:
      out({ type: "result", subtype: "success", is_error: false, num_turns: 1 });
  }
}
