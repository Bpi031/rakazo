import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {createHash} from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexProtocolRuntime, issueCapability, questionEvent, usageFromCodex, TASK_EXECUTION_GUIDANCE,
  runtimeFailure, runtimeConfig, statusFromCodex, boundedToolResult } from "./rakazo/packages/adapters/src/codex-protocol.mjs";
import { openComputerRuntime } from "./rakazo/packages/adapters/src/codex-transport.mjs";
import { SessionQueue, mountCodexSessions } from "./rakazo/infra/sandboxes/supervisor/src/codex-sessions.mjs";
import { mountCodexSessions as mountSourceSessions } from "../../../infra/sandboxes/supervisor/src/codex-sessions.mjs";
import { canonicalToolPaths } from "./rakazo/packages/adapters/src/bot-path-contract.mjs";

const options = { key: "x".repeat(64), models: ["deployment"], baseUrl: "http://rost-inference:8080/v1" };
const scope = { spaceId: "space", userId: "user", runId: "run", botId: "bot" };
const request = { runId: "run", botId: "bot", model: { id: "deployment" }, history: [],
  prompt: "Check a synthetic policy", instructions: "Use approved tools", tools: [] };
const prefix = [{ id: 1, result: {} }, { id: 2, result: { thread: { id: "thread" } } },
  { id: 3, result: { turn: { id: "turn" } } }];
const terminal = { method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } };
test("oversized completed tool output becomes a bounded non-retry notice, not a broken frame", () => {
  const small = { success: true, contentItems: [{ type: "inputText", text: "bounded" }] };
  assert.equal(boundedToolResult(small, "shell", "owned:call"), small);
  for (const item of [{ type: "inputText", text: "private-data".repeat(140000) },
    { type: "inputImage", imageUrl: "data:image/png;base64," + "a".repeat(1600000) }]) {
    const value = boundedToolResult({ success: true, contentItems: [item] }, "shell", "owned:call");
    assert.equal(value.success, false);
    assert.ok(Buffer.byteLength(JSON.stringify({ id: 100, result: value })) < 1048576);
    const notice = JSON.parse(value.contentItems[0].text);
    assert.equal(notice.code, "ROST_TOOL_OUTPUT_TOO_LARGE");
    assert.equal(notice.executionAlreadyAttempted, true);
    assert.equal(notice.outputAvailable, false);
    assert.equal(notice.executionId, "owned:call");
    assert.match(notice.action, /Do not repeat/);
    assert.doesNotMatch(JSON.stringify(value), /private-data|base64/);
  }
});
function fixture(messages, overrides = {}) {
  const sent = []; let closed = 0;
  const session = { send: async (message) => { sent.push(message); },
    messages: { async *[Symbol.asyncIterator]() { yield* messages; } }, close: async () => { closed++; } };
  return { sent, session, closed: () => closed, request: { ...request,
    openRuntimeSession: async () => session, ...overrides } };
}
async function collect(runtime, input, context = scope) {
  const events = []; for await (const event of runtime.run(input, context)) events.push(event); return events;
}
test("declared tool paths translate exact aliases without rewriting commands or policy data", () => {
  for (let i = 0; i < 500; i++) {
    const path = `workspace/case-${i}/file with spaces-\u4e2d\u6587.json`;
    for (const tool of ["read_file", "write_file", "attach_file"]) {
      const value = canonicalToolPaths(tool, { path: "/home/rakazo/" + path, content: "/etc/unchanged" });
      assert.deepEqual(value, { args: { path, content: "/etc/unchanged" } });
      assert.deepEqual(canonicalToolPaths(tool, value.args), value);
    }
    for (const out of [`case-${i}/job`, `workspace/case-${i}/job`, `/home/rakazo/workspace/case-${i}/job`])
      assert.equal(canonicalToolPaths("schedule_create", { rostJobOut: out, every: 1 }).args.rostJobOut, `case-${i}/job`);
  }
  assert.deepEqual(canonicalToolPaths("present_report", { report_path: "/home/rakazo/workspace/report.json" }),
    { args: { report_path: "workspace/report.json" } });
  assert.deepEqual(canonicalToolPaths("rule_priorities", { policy: "/home/rakazo/workspace/case/policy.rost",
    workingDirectory: "/home/rakazo/workspace/case" }).args,
    { policy: "workspace/case/policy.rost", workingDirectory: "workspace/case" });
  assert.deepEqual(canonicalToolPaths("list_files", { path: "/home/rakazo" }).args, { path: "" });
  assert.deepEqual(canonicalToolPaths("schedule_update", { rostJobOut: null }).args, { rostJobOut: null });
  const shell = { command: "cat /opt/rost/skills/rost/SKILL.md", cwd: "/home/rakazo/workspace/case" };
  assert.deepEqual(canonicalToolPaths("shell", shell).args, shell);
});
test("wrong path domains fail before dispatch without guessing cwd or exposing the rejected path", () => {
  for (const path of ["/etc/passwd", "/run/secrets/key", "/home/another/workspace/file", "workspace/../key",
    "workspace//file", "workspace/./file", "workspace/a\\b", "workspace/a\u0000PRIVATE", "workspace/a\u007fb", 7, null]) {
    const value = canonicalToolPaths("read_file", { path });
    assert.equal(value.error.code, "ROST_TOOL_PATH"); assert.equal(value.error.toolExecuted, false);
    assert.ok(!JSON.stringify(value).includes("PRIVATE"));
  }
  for (const path of ["/home/rakazo", "attachments/own.xlsx", "case/policy.rost"])
    assert.equal(canonicalToolPaths("rule_priorities", { workingDirectory: path }).error.toolExecuted, false);
  for (const path of ["workspace", "/home/rakazo/workspace", "../case/job"])
    assert.equal(canonicalToolPaths("schedule_create", { rostJobOut: path }).error.solveStarted, false);
});
test("native tool dispatch receives canonical paths while an unsafe call remains an unexecuted failed result", async () => {
  const calls = [];
  const args = [{ path: "/opt/rost/skills/rost/SKILL.md" }, { path: "/home/rakazo/workspace/case/input.json" }];
  const messages = args.map((arguments_, i) => ({ id: 80 + i, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", tool: "rakazo__read_file", callId: `canonical-${i}`, arguments: arguments_,
  } }));
  const f = fixture([...prefix, ...messages, terminal], {
    tools: [{ name: "read_file", description: "Read", inputSchema: {} }],
    executeTool: async (_name, input) => { calls.push(input); return { content: "synthetic" }; },
  });
  assert.equal((await collect(new CodexProtocolRuntime(options), f.request)).at(-1).type, "done");
  assert.deepEqual(calls, [{ path: "workspace/case/input.json" }]);
  assert.equal(f.sent.find((row) => row.id === 80).result.success, false);
  assert.equal(f.sent.find((row) => row.id === 81).result.success, true);
  assert.ok(Buffer.byteLength(TASK_EXECUTION_GUIDANCE) < 3300);
});
test("effort snapshots reach turn/start and the signed gateway scope without changing history", async () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra"]) {
    let opened;
    const f = fixture([...prefix, terminal], { model: { id: "deployment", thinkingLevel: effort },
      openRuntimeSession: async (args) => { opened = args; return f.session; } });
    const runtime = new CodexProtocolRuntime({ ...options, reasoning: { deployment: {
      levels: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "medium" } } });
    const events = await collect(runtime, f.request);
    assert.equal(f.sent.find((m) => m.method === "turn/start").params.effort, effort);
    assert.equal(JSON.parse(Buffer.from(opened.capability.split(".")[0], "base64url")).effort, effort);
    assert.deepEqual(events.find((e) => e.type === "status").value.configuration, { model: "deployment", effort });
  }
  const f = fixture([...prefix, terminal], { model: { id: "deployment", thinkingLevel: "ultra" } });
  await assert.rejects(collect(new CodexProtocolRuntime(options), f.request), /not enabled/);
  assert.equal(f.sent.length, 0);
});
test("context occupancy uses the last request rather than cumulative thread tokens", () => {
  const status = statusFromCodex("thread/tokenUsage/updated", { tokenUsage: {
    total: { inputTokens: 9000, cachedInputTokens: 2000, outputTokens: 1000, totalTokens: 10000 },
    last: { totalTokens: 240 }, modelContextWindow: 1000 } });
  assert.equal(status.usage.totalTokens, 10000);
  assert.equal(status.usage.contextUsedTokens, 240);
  assert.equal(statusFromCodex("thread/tokenUsage/updated", { tokenUsage: { total: {}, modelContextWindow: 1000 } }).usage.contextUsedTokens, null);
});
test("pinned protocol handshake, text and terminal accounting", async () => {
  const f = fixture([...prefix,
    { method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta: "Checked" } },
    { method: "thread/tokenUsage/updated", params: { threadId: "thread", turnId: "turn", tokenUsage: {
      total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalTokens: 110 } } } }, terminal],
    { tools: [{ name: "check", description: "Check", inputSchema: {} }] });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  assert.equal(events[0].text, "Checked"); assert.equal(events.find((e) => e.type === "usage").inputTokens, 80);
  assert.equal(events.at(-1).type, "done"); assert.equal(f.closed(), 1);
  assert.equal(f.sent[2].params.dynamicTools[0].type, "function");
  assert.equal(f.sent[2].params.dynamicTools[0].name, "rakazo__check");
});
test("pinned plan, usage and item lifecycle become bounded read-only status", async () => {
  let charged = 0;
  const f = fixture([...prefix,
    { method: "turn/plan/updated", params: { threadId: "thread", turnId: "turn", plan: [
      { step: "Validate the retained candidate", status: "completed" },
      { step: "Export both workbooks", status: "inProgress" }] } },
    { method: "item/completed", params: { threadId: "thread", turnId: "turn", item: {
      type: "fileChange", status: "completed", changes: [{ path: "private-name", diff: "private-body" }] } } },
    { method: "thread/tokenUsage/updated", params: { threadId: "thread", turnId: "turn", tokenUsage: {
      total: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 20, totalTokens: 140 }, modelContextWindow: 1000 } } }, terminal],
    { onUsage: async () => { charged++; } });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  const statuses = events.filter((e) => e.type === "status").map((e) => e.value);
  assert.equal(statuses[0].plan[1].status, "inProgress");
  assert.deepEqual(statuses[1].activity, { kind: "file_change", status: "completed", durationMs: null, filesChanged: 1 });
  assert.equal(statuses[2].usage.contextWindow, 1000);
  assert.equal(statuses[2].usage.reasoningTokens, null);
  assert.equal(charged, 1);
  assert.equal(JSON.stringify(statuses).includes("private-"), false);
  assert.equal(f.sent.some((m) => m.method?.includes("command/exec")), false);
});
test("status never exposes raw command, patch, query or hidden reasoning bodies", () => {
  const status = statusFromCodex("item/completed", { item: { type: "commandExecution", status: "failed",
    command: "SECRET", aggregatedOutput: "SECRET", exitCode: 1, durationMs: 50 } });
  assert.deepEqual(status, { activity: { kind: "command", status: "failed", durationMs: 50 } });
  assert.equal(statusFromCodex("item/completed", { item: { type: "reasoning", summary: ["SECRET"], content: ["SECRET"] } }), undefined);
  assert.equal(statusFromCodex("turn/plan/updated", { plan: [{ step: "x", status: "invented" }] }), undefined);
  assert.equal(statusFromCodex("turn/plan/updated", { plan: Array.from({length:17}, () => ({step:"x",status:"pending"})) }), undefined);
});
test("plan notifications cannot cross the active thread or turn", async () => {
  for (const params of [{threadId:"other",turnId:"turn"}, {threadId:"thread",turnId:"other"}, {}]) {
    const f = fixture([...prefix, { method:"turn/plan/updated", params:{...params,plan:[]} }, terminal]);
    await assert.rejects(collect(new CodexProtocolRuntime(options), f.request));
  }
});
test("Codex chooses chat reports and charts through the existing dynamic tool protocol", async () => {
  const called = [];
  const toolNames = ["present_report", "render_plot"];
  const messages = toolNames.map((name, i) => ({ id: 300 + i, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", namespace: null, tool: `rakazo__${name}`,
    callId: `ui-${i}`, arguments: name === "present_report" ? { report_path: "workspace/analysis/report.json" } : { help: true },
  } }));
  const f = fixture([...prefix, ...messages, terminal], {
    tools: toolNames.map((name) => ({ name, description: "Publish chat UI", inputSchema: { type: "object" } })),
    executeTool: async (name, args) => { called.push({ name, args }); return { published: true, authority: "agent_analysis" }; },
  });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  assert.deepEqual(called.map((c) => c.name), toolNames);
  assert.equal(called[0].args.report_path, "workspace/analysis/report.json");
  assert.deepEqual(f.sent.find((x) => x.method === "thread/start").params.dynamicTools.map((t) => t.name), toolNames.map((n) => `rakazo__${n}`));
  assert.equal(events.at(-1).type, "done");
});
test("turn-start notification may precede its response but cannot change identity", async () => {
  const early = { method: "turn/started", params: { threadId: "thread", turn: { id: "turn" } } };
  const f = fixture([prefix[0], prefix[1], early, prefix[2], terminal]);
  assert.equal((await collect(new CodexProtocolRuntime(options), f.request)).at(-1).type, "done");
  const bad = fixture([prefix[0], prefix[1], early, { id: 3, result: { turn: { id: "other" } } }]);
  await assert.rejects(collect(new CodexProtocolRuntime(options), bad.request));
});
test("two approved models reuse canonical bot history and tools, never a provider checkpoint", async () => {
  const history = [{ role: "user", content: "Keep the reviewed policy" }, { role: "assistant", content: "The owned solve remains active" }];
  const tools = [{ name: "job_status", description: "Inspect the same owned job", inputSchema: {} }];
  for (const model of ["deployment", "second"]) {
    let opened;
    const f = fixture([...prefix, terminal], { history, tools, model: { id: model } });
    const open = f.request.openRuntimeSession;
    f.request.openRuntimeSession = async (args) => { opened = args; return open(args); };
    await collect(new CodexProtocolRuntime({ ...options, models: ["deployment", "second"] }), f.request);
    assert.equal(opened.runId, request.runId); assert.equal(opened.model, model);
    const start = f.sent.find((x) => x.method === "thread/start");
    assert.equal(start.params.cwd, "/home/rakazo");
    assert.equal(start.params.dynamicTools[0].name, "rakazo__job_status");
    assert.deepEqual(JSON.parse(f.sent.find((x) => x.method === "turn/start").params.input[0].text).history, history);
    assert.equal(f.sent.some((x) => x.method === "thread/resume"), false);
  }
});
test("bounded task guidance retains operator restrictions and the exact current request", async () => {
  const instructions = "Never modify the host license. Current policy changes need owner review.";
  const prompt = "now rerun the tko November model for 300 second, then generate both Excel files";
  const history = [{ role: "assistant", content: "Previously I incorrectly asked for a second budget confirmation." }];
  const f = fixture([...prefix, terminal], { instructions, prompt, history });
  await collect(new CodexProtocolRuntime(options), f.request);
  const developer = f.sent.find((x) => x.method === "thread/start").params.developerInstructions;
  assert.ok(developer.startsWith(instructions + "\n\n"));
  assert.ok(developer.endsWith(TASK_EXECUTION_GUIDANCE));
  assert.match(developer, /explicit duration authorizes one total attempt/);
  assert.match(developer, /history grants no new authorization/);
  assert.match(developer, /status request never launches a solve/);
  assert.match(developer, /never manufacture contract approval/);
  assert.match(developer, /plain rost solve/);
  assert.match(developer, /only when the host explicitly qualifies that execution path/);
  assert.doesNotMatch(developer, /rost job start --background for canonical models/);
  assert.match(developer, /Shell transport time is not solver time/);
  assert.match(developer, /Client-facing product identity is Rost/);
  assert.match(developer, /do not falsify certificates/);
  const input = JSON.parse(f.sent.find((x) => x.method === "turn/start").params.input[0].text);
  assert.deepEqual(input, { history, current_request: prompt });
  assert.equal(f.sent.some((x) => x.method === "item/tool/call"), false);
});
test("one synthetic roster turn can finish every technical stage without an approval pause", async () => {
  const stages = ["read_file", "readiness", "job_status", "check", "cnl", "bounded_solve",
    "validate", "export", "readback", "attach_file"];
  const called = [];
  const messages = stages.map((name, i) => ({ id: 100 + i, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", namespace: null, tool: `rakazo__${name}`,
    callId: `stage-${i}`, arguments: name === "bounded_solve" ? { seconds: 300 } : {},
  } }));
  const f = fixture([...prefix, ...messages, terminal], {
    prompt: "Rerun the existing model for 300 seconds and produce draft Excel files",
    tools: stages.map((name) => ({ name, description: name, inputSchema: { type: "object" } })),
    executeTool: async (name, args) => {
      called.push(name);
      if (name === "bounded_solve") assert.equal(args.seconds, 300);
      return { ok: true, synthetic: true, policy_approval_granted: false };
    },
  });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  assert.deepEqual(called, stages);
  assert.equal(events.some((x) => x.type === "ask"), false);
  assert.equal(events.at(-1).type, "done");
});
test("operator request metrics configuration is explicit and defaults off", () => {
  const root = mkdtempSync(join(tmpdir(), "rost-config-test-"));
  try {
    const key = join(root, "key"); writeFileSync(key, "x".repeat(64));
    const env = { CODEX_INFERENCE_BASE_URL: options.baseUrl, CODEX_DEPLOYMENTS: "deployment", CODEX_CAPABILITY_KEY_FILE: key };
    assert.equal(runtimeConfig(env).requestMetrics, false);
    assert.equal(runtimeConfig({ ...env, CODEX_REQUEST_METRICS: "1" }).requestMetrics, true);
    assert.throws(() => runtimeConfig({ ...env, CODEX_REQUEST_METRICS: "true" }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("request metrics contain sizes and counts, not prompt, schema or credential contents", async (t) => {
  const records = []; t.mock.method(console, "info", (value) => records.push(JSON.parse(value)));
  const f = fixture([...prefix, terminal], { prompt: "PRIVATE_CLIENT_VALUE", instructions: "PRIVATE_POLICY_VALUE",
    tools: [{ name: "shell", description: "PRIVATE_SCHEMA_VALUE", inputSchema: {} }] });
  await collect(new CodexProtocolRuntime({ ...options, requestMetrics: true }), f.request);
  assert.equal(records.length, 1);
  assert.equal(records[0].selected_tools, 1); assert.equal(records[0].offered_tools, 1);
  assert.ok(records[0].tool_bytes > 0 && records[0].instruction_bytes > 0 && records[0].input_envelope_bytes > 0);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_|scoped-token/);
});
test("native capacity and context failures use redacted actionable Rost labels", () => {
  const sensitive = "PRIVATE_LICENSE_OR_KEY";
  for (const [error, expected] of [
    [{ message: `stream disconnected: The system is currently experiencing high demand. Your request exceeds the maximum usage size allowed during peak load. ${sensitive}` }, "ROST_MODEL_CAPACITY"],
    [{ message: `rate_limit_error ${sensitive}` }, "ROST_MODEL_RATE_LIMIT"],
    [{ codexErrorInfo: "contextWindowExceeded", message: sensitive }, "ROST_MODEL_CONTEXT_LIMIT"],
    [{ message: sensitive }, "ROST_MODEL_RUNTIME"], [null, "ROST_MODEL_RUNTIME"],
  ]) {
    const result = runtimeFailure(error);
    assert.ok(result.message.startsWith(expected + ":"));
    assert.doesNotMatch(result.message, /PRIVATE_|Codex|Gurobi|DeepSeek/);
    assert.match(result.message, /No automatic job retry or model change/);
  }
});
test("both native failure event paths preserve capacity diagnosis and never replay effects", async () => {
  const error = { message: "Your request exceeds the maximum usage size allowed during peak load." };
  for (const failed of [{ method: "error", params: { error, willRetry: false } },
    { method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "failed", error } } }]) {
    let calls = 0;
    const f = fixture([...prefix, { id: 40, method: "item/tool/call", params: {
      threadId: "thread", turnId: "turn", namespace: null, tool: "rakazo__shell", callId: "single", arguments: {},
    } }, failed], { tools: [{ name: "shell", inputSchema: {}, description: "Shell" }], executeTool: async () => { calls++; return { ok: true }; } });
    await assert.rejects(collect(new CodexProtocolRuntime(options), f.request), /ROST_MODEL_CAPACITY/);
    assert.equal(calls, 1); assert.equal(f.closed(), 1);
  }
});
for (const [name, patch, context] of [
  ["wrong run", {}, { ...scope, runId: "other" }], ["missing principal", {}, { ...scope, userId: undefined }],
  ["wrong route", { model: { id: "unknown" } }, scope], ["oauth", { model: { id: "deployment", oauth: {} } }, scope],
  ["image input", { currentTurnImages: [{}] }, scope], ["unqualified checkpoint", { resumeFromCheckpoint: {} }, scope],
  ["history cap", { prompt: "x".repeat(600000) }, scope],
]) test(`refuse ${name} before launching computer runtime`, async () => {
  let launched = false;
  await assert.rejects(collect(new CodexProtocolRuntime(options), { ...request, ...patch,
    openRuntimeSession: async () => { launched = true; } }, context)); assert.equal(launched, false);
});
for (const [name, messages] of [
  ["EOF", prefix], ["cross-thread", [...prefix, { method: "item/agentMessage/delta", params: { threadId: "other", delta: "x" } }]],
  ["cross-turn", [...prefix, { method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "other", delta: "x" } }]],
  ["unknown response", [{ id: 999, result: {} }]],
  ["failed turn", [...prefix, { ...terminal, params: { turn: { id: "turn", status: "failed" } } }]],
  ["provider reroute", [...prefix, { method: "model/rerouted", params: {} }]],
  ["native approval", [...prefix, { id: 99, method: "item/commandExecution/requestApproval", params: {} }]],
]) test(`fail closed on ${name}`, async () => {
  const f = fixture(messages); const runtime = new CodexProtocolRuntime(options);
  await assert.rejects(collect(runtime, f.request)); assert.equal(f.closed(), 1); assert.equal(runtime.active.size, 0);
});
test("durable user choice pauses without claiming completion or approval", async () => {
  const f = fixture([...prefix, { id: 40, method: "item/tool/call", params: { threadId: "thread", turnId: "turn",
    namespace: null, tool: "rakazo__ask_user", callId: "choice", arguments: { question: "Which proposal?", options: ["Keep", "Review"] } } }],
  { tools: [{ name: "ask_user", inputSchema: {}, description: "Ask" }] });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  assert.equal(events.at(-1).type, "ask"); assert.equal(events.some((e) => e.type === "done"), false);
  assert.equal(f.sent.at(-1).result.contentItems[0].type, "inputText");
});
test("a user question closes the runtime before any queued dependent tool can run", async () => {
  let calls = 0;
  const f = fixture([...prefix,
    { id: 40, method: "item/tool/call", params: { threadId: "thread", turnId: "turn",
      namespace: null, tool: "rakazo__ask_user", callId: "question", arguments: {
        question: "Which synthetic test correction?", options: ["Keep the minimum", "Keep the maximum"] } } },
    { id: 41, method: "item/tool/call", params: { threadId: "thread", turnId: "turn",
      namespace: null, tool: "rakazo__shell", callId: "must-wait", arguments: { command: "solve" } } }, terminal],
    { tools: [{ name: "ask_user", inputSchema: {}, description: "Ask" },
      { name: "shell", inputSchema: {}, description: "Execute" }],
      executeTool: async () => { calls++; return { ok: true }; } });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  assert.equal(calls, 0);
  assert.equal(events.at(-1).type, "ask");
  assert.equal(events.some((event) => event.type === "done"), false);
  assert.equal(f.closed(), 1);
  assert.match(TASK_EXECUTION_GUIDANCE, /wait quietly/);
  assert.match(TASK_EXECUTION_GUIDANCE, /silence as consent/);
});
test("tool result retains screenshot and audit hook", async () => {
  let calls = 0, audited = 0;
  const f = fixture([...prefix, { id: 40, method: "item/tool/call", params: { threadId: "thread", turnId: "turn",
    namespace: null, tool: "rakazo__screen", callId: "screen", arguments: {} } }, terminal], {
    tools: [{ name: "screen", inputSchema: {}, description: "Observe" }],
    executeTool: async () => { calls++; return { kind: "agent_tool_result", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }; },
    onToolCompleted: async () => { audited++; },
  });
  await collect(new CodexProtocolRuntime({ ...options, modalities: { deployment: ["text", "image"] } }), f.request);
  assert.equal(calls, 1); assert.equal(audited, 1); assert.equal(f.sent.at(-1).result.contentItems[0].imageUrl, "data:image/png;base64,AAAA");
});
test("oversized dynamic tool output is audited once and does not abort or repeat execution", async () => {
  let executed = 0, audited = 0;
  const f = fixture([...prefix, { id: 40, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", namespace: null, tool: "rakazo__shell", callId: "large", arguments: {} } }, terminal], {
    tools: [{ name: "shell", inputSchema: {}, description: "Owned command" }],
    executeTool: async () => { executed++; return { code: 0, stdout: "private".repeat(260000) }; },
    onToolCompleted: async ({ result }) => { audited++; assert.equal(result.code, 0); },
  });
  const events = await collect(new CodexProtocolRuntime(options), f.request);
  const response = f.sent.find((value) => value.id === 40);
  assert.equal(executed, 1); assert.equal(audited, 1);
  assert.equal(response.result.success, false);
  assert.equal(JSON.parse(response.result.contentItems[0].text).code, "ROST_TOOL_OUTPUT_TOO_LARGE");
  assert.equal(events.at(-1).type, "done");
});
test("dotted, Unicode and long tool names have bounded distinct wire aliases", async () => {
  const names = ["destination.write", "destination_write", "destination/read", "x".repeat(100), "\u5de5\u5177", "ask_user"];
  const f = fixture([...prefix, terminal], {
    tools: names.map((name) => ({ name, inputSchema: {}, description: name })),
  });
  await collect(new CodexProtocolRuntime(options), f.request);
  const tools = f.sent.find((x) => x.method === "thread/start").params.dynamicTools;
  assert.equal(new Set(tools.map((x) => x.name)).size, names.length);
  assert.ok(tools.every((x) => /^[A-Za-z0-9_-]{1,64}$/.test(x.name)));
  assert.equal(tools.at(-1).name, "rakazo__ask_user");
  const alias = tools[0].name;
  const invoked = [], audited = [];
  const g = fixture([...prefix, { id: 40, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", namespace: null, tool: alias, callId: "write", arguments: { text: "ok" },
  } }, terminal], {
    tools: [{ name: names[0], inputSchema: {}, description: "Write", route: "authorized-write" }],
    executeTool: async (...args) => { invoked.push(args); return { ok: true }; },
    onToolCompleted: async (value) => { audited.push(value); },
  });
  const events = await collect(new CodexProtocolRuntime(options), g.request);
  assert.equal(invoked[0][0], names[0]); assert.equal(invoked[0][3], "authorized-write");
  assert.equal(audited[0].name, names[0]); assert.equal(events[0].name, names[0]);
});
test("unknown aliases and alias collisions fail closed without dispatch", async () => {
  const f = fixture([...prefix, terminal], {
    tools: [{ name: "destination.write", inputSchema: {}, description: "Write" }],
  });
  await collect(new CodexProtocolRuntime(options), f.request);
  const alias = f.sent.find((x) => x.method === "thread/start").params.dynamicTools[0].name;
  const collision = fixture([prefix[0]], { tools: ["destination.write", alias.slice("rakazo__".length)].map((name) => ({ name, inputSchema: {} })) });
  await assert.rejects(collect(new CodexProtocolRuntime(options), collision.request), /alias collision/);
  for (const name of ["destination.write", "destination_write", "rakazo__destination_write", "not_registered"]) {
    const g = fixture([...prefix, { id: 40, method: "item/tool/call", params: {
      threadId: "thread", turnId: "turn", namespace: null, tool: name, callId: "bad", arguments: {},
    } }], {
      tools: [{ name: "destination.write", inputSchema: {}, description: "Write" }],
      executeTool: async () => { assert.fail("Unregistered alias must not execute"); },
    });
    await assert.rejects(collect(new CodexProtocolRuntime(options), g.request), /Unknown or repeated/);
  }
  const scoped = fixture([...prefix, { id: 40, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", namespace: "other", tool: "rakazo__check", callId: "bad-scope", arguments: {},
  } }], {
    tools: [{ name: "check", inputSchema: {}, description: "Check" }],
    executeTool: async () => { assert.fail("A foreign namespace must not execute"); },
  });
  await assert.rejects(collect(new CodexProtocolRuntime(options), scoped.request), /Unknown or repeated/);
});
test("object union tool schemas retain exact alternatives in an object envelope", async () => {
  const schema = { oneOf: [
    { type: "object", properties: { credential: { type: "string" } }, required: ["credential"], additionalProperties: false },
    { type: "object", properties: { connectionId: { type: "string" } }, required: ["connectionId"], additionalProperties: false },
  ] };
  const original = JSON.stringify(schema);
  const f = fixture([...prefix, terminal], { tools: [{ name: "request_secret", description: "Request", inputSchema: schema }] });
  await collect(new CodexProtocolRuntime(options), f.request);
  const wire = f.sent.find((x) => x.method === "thread/start").params.dynamicTools[0].inputSchema;
  assert.deepEqual(wire, { type: "object", properties: { payload: schema }, required: ["payload"], additionalProperties: false });
  assert.equal(JSON.stringify(schema), original);
  for (const invalid of [null, [], true, { type: "string" }, { type: ["object", "null"] }]) {
    const g = fixture([prefix[0]], { tools: [{ name: "bad", description: "Bad", inputSchema: invalid }] });
    await assert.rejects(collect(new CodexProtocolRuntime(options), g.request), /object schema/);
    assert.equal(g.sent.some((x) => x.method === "turn/start"), false);
  }
  const referenced = fixture([prefix[0]], { tools: [{ name: "bad_ref", description: "Bad", inputSchema: {
    oneOf: [{ $ref: "#/$defs/credential" }], $defs: { credential: { type: "object" } },
  } }] });
  await assert.rejects(collect(new CodexProtocolRuntime(options), referenced.request), /explicit lowering/);
  let executed = 0;
  for (const args of [{ payload: { credential: "test" } }, {}, { payload: {}, extra: true }, { payload: null }, { payload: [] }]) {
    const valid = Object.keys(args).join(",") === "payload" && args.payload?.credential === "test";
    const g = fixture([...prefix, { id: 40, method: "item/tool/call", params: {
      threadId: "thread", turnId: "turn", namespace: null, tool: "rakazo__request_secret", callId: "secret", arguments: args,
    } }, terminal], {
      tools: [{ name: "request_secret", description: "Request", inputSchema: schema }],
      executeTool: async (name, value) => {
        assert.equal(valid, true); assert.equal(name, "request_secret");
        assert.deepEqual(value, args.payload); executed++; return {};
      },
    });
    if (valid) await collect(new CodexProtocolRuntime(options), g.request);
    else await assert.rejects(collect(new CodexProtocolRuntime(options), g.request), /Invalid Codex tool/);
  }
  assert.equal(executed, 1);
});
test("duplicate child calls are never executed twice", async () => {
  let calls = 0;
  const call = { id: 40, method: "item/tool/call", params: { threadId: "thread", turnId: "turn", namespace: null,
    tool: "rakazo__check", callId: "one", arguments: {} } };
  const f = fixture([...prefix, call, call], { tools: [{ name: "check", inputSchema: {}, description: "Check" }],
    executeTool: async () => { calls++; return {}; } });
  await assert.rejects(collect(new CodexProtocolRuntime(options), f.request)); assert.equal(calls, 1);
});
test("missing read-only paths return a failed tool result and allow a different next action", async () => {
  for (const name of ["read_file", "list_files"]) {
    const called = [], audits = [];
    const messages = [name, "shell"].map((tool, i) => ({ id: 90 + i, method: "item/tool/call", params: {
      threadId: "thread", turnId: "turn", namespace: null, tool: `rakazo__${tool}`, callId: `path-${i}`, arguments: {},
    } }));
    const f = fixture([...prefix, ...messages, terminal], {
      tools: [name, "shell"].map((tool) => ({ name: tool, inputSchema: {}, description: "Synthetic" })),
      executeTool: async (tool) => {
        called.push(tool);
        if (tool === name) throw new Error(name === "read_file" ? "sandbox file read failed: 404 private-body-key" : "sandbox file listing failed: 404");
        return { stdout: "read-only check", code: 0 };
      }, onToolCompleted: async (value) => audits.push(value),
    });
    assert.equal((await collect(new CodexProtocolRuntime(options), f.request)).at(-1).type, "done");
    assert.deepEqual(called, [name, "shell"]);
    const failed = f.sent.find((row) => row.id === 90).result;
    assert.equal(failed.success, false);
    assert.equal(JSON.parse(failed.contentItems[0].text).code, "ROST_WORKSPACE_FILE_NOT_FOUND");
    assert.ok(!JSON.stringify(failed).includes("private-body-key"));
    assert.ok(!audits[0].error.message.includes("private-body-key"));
  }
});
test("unexpected read errors and potentially side-effecting tool failures still terminate without replay", async () => {
  for (const [name, error] of [["read_file", "database unavailable"], ["shell", "sandbox file read failed: 404"],
      ["write_file", "sandbox file read failed: 404"], ["read_file", "sandbox file read failed: 403"]]) {
    let calls = 0;
    const f = fixture([...prefix, { id: 90, method: "item/tool/call", params: {
      threadId: "thread", turnId: "turn", tool: `rakazo__${name}`, callId: "one", arguments: {},
    } }, terminal], { tools: [{ name, description: "Test", inputSchema: {} }],
      executeTool: async () => { calls++; throw new Error(error); } });
    await assert.rejects(collect(new CodexProtocolRuntime(options), f.request), { message: error });
    assert.equal(calls, 1); assert.equal(f.closed(), 1);
    assert.ok(!f.sent.some((row) => row.id === 90));
  }
});
test("plain error results are not reported as successful tool execution", async () => {
  const f = fixture([...prefix, { id: 90, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", tool: "rakazo__read_file", callId: "one", arguments: {},
  } }, terminal], { tools: [{ name: "read_file", description: "Test", inputSchema: {} }],
    executeTool: async () => ({ error: "not UTF-8 text" }) });
  await collect(new CodexProtocolRuntime(options), f.request);
  assert.equal(f.sent.find((row) => row.id === 90).result.success, false);
});
test("report input rejection permits a corrected report and both downloads without restarting a solve", async () => {
  const names = ["present_report", "shell", "present_report", "attach_file", "attach_file"];
  const calls = [];
  const messages = names.map((name, i) => ({ id: 100 + i, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", tool: `rakazo__${name}`, callId: `delivery-${i}`, arguments: {},
  } }));
  const f = fixture([...prefix, ...messages, terminal], {
    tools: ["present_report", "shell", "attach_file"].map((name) => ({ name, inputSchema: {}, description: "Test" })),
    executeTool: async (name) => {
      calls.push(name);
      if (calls.length === 1) return { code: "ROST_REPORT_SOURCE_PATH", error: "Report not published",
        reportPublished: false, solveStarted: false, action: "Cite an unchanged hash-verified workspace copy." };
      return name === "shell" ? { code: 0, stdout: "synthetic source copy hash matched" } : { ok: true };
    },
  });
  assert.equal((await collect(new CodexProtocolRuntime(options), f.request)).at(-1).type, "done");
  assert.deepEqual(calls, names);
  assert.equal(f.sent.find((row) => row.id === 100).result.success, false);
  for (let i = 101; i <= 104; i++) assert.equal(f.sent.find((row) => row.id === i).result.success, true);
});
test("rule-priority argument rejection reaches the model and permits a corrected call without solve replay", async () => {
  const called = [];
  const messages = [
    { operation: "inspect", policy: "workspace/case/policy.rost", workingDirectory: "/home/rakazo" },
    { operation: "current" },
  ].map((args, i) => ({ id: 90 + i, method: "item/tool/call", params: {
    threadId: "thread", turnId: "turn", tool: "rakazo__rule_priorities", callId: `review-${i}`, arguments: args,
  } }));
  const f = fixture([...prefix, ...messages, terminal], {
    tools: [{ name: "rule_priorities", description: "Read the registered policy", inputSchema: {} }],
    executeTool: async (name, args) => {
      called.push({ name, args });
      return args.operation === "inspect" ? { code: "ROST_RULE_PRIORITIES_ARGUMENTS", error: "Invalid rule-priority tool arguments.",
        action: "Correct the call without launching a solve", solveStarted: false } : { status: "current" };
    },
  });
  assert.equal((await collect(new CodexProtocolRuntime(options), f.request)).at(-1).type, "done");
  assert.deepEqual(called.map((c) => c.args.operation), ["current"]);
  assert.equal(f.sent.find((x) => x.id === 90).result.success, false);
  assert.equal(JSON.parse(f.sent.find((x) => x.id === 90).result.contentItems[0].text).solveStarted, false);
  assert.equal(f.sent.find((x) => x.id === 91).result.success, true);
  assert.equal(called.some((c) => c.name === "shell"), false);
});
test("shell exit codes retain failure semantics without replaying commands", async () => {
  for (const value of [{ code: 0 }, { code: 1 }, { code: 124 },
    { code: 124, stderr: "command timed out after 300000 ms\n" },
    { kind: "agent_tool_result", content: [{ type: "text", text: "timed out" }],
      details: { code: 124, stderr: "command timed out after 300000 ms\n" } },
    { code: null, running: true }]) {
    let calls = 0;
    const f = fixture([...prefix, { id: 90, method: "item/tool/call", params: {
      threadId: "thread", turnId: "turn", tool: "rakazo__shell", callId: "one", arguments: {},
    } }, terminal], { tools: [{ name: "shell", description: "Test", inputSchema: {} }],
      executeTool: async () => { calls++; return value; } });
    await collect(new CodexProtocolRuntime(options), f.request);
    const result = f.sent.find((row) => row.id === 90).result;
    const code = value.code ?? value.details?.code;
    assert.equal(result.success, !(Number.isInteger(code) && code !== 0));
    assert.equal(calls, 1);
    const diagnostics = result.contentItems.filter((x) => x.text?.includes("ROST_SHELL_TRANSPORT_TIMEOUT"));
    const timedOut = code === 124 && (value.stderr ?? value.details?.stderr) !== undefined;
    assert.equal(diagnostics.length, timedOut ? 1 : 0);
    if (timedOut) {
      const receipt = JSON.parse(diagnostics[0].text);
      assert.equal(receipt.solver_outcome, "not_established_by_shell_exit");
      assert.equal(receipt.automatic_retry, false);
      assert.match(receipt.action, /Publication may have been interrupted/);
    }
  }
});
test("temporary upstream unavailability is classified without leaking error details", () => {
  const error = runtimeFailure({ message: "503 INFERENCE_UNAVAILABLE private-provider-body" });
  assert.match(error.message, /ROST_MODEL_UNAVAILABLE/);
  assert.doesNotMatch(error.message, /private-provider-body/);
});
test("native retry-exhausted HTTP 429 remains a safe busy-service error", () => {
  const error = runtimeFailure({ message: "exceeded retry limit, last status: 429 Too Many Requests PRIVATE_PROVIDER_BODY" });
  assert.match(error.message, /ROST_MODEL_RATE_LIMIT/);
  assert.match(error.message, /busy or rate limited/);
  assert.match(error.message, /No automatic job retry or model change/);
  assert.doesNotMatch(error.message, /PRIVATE_PROVIDER_BODY/);
});
test("model billing rejection is distinct from solver time allowance or infeasibility", () => {
  const error = runtimeFailure({ message: "402 INFERENCE_CREDITS private-provider-body" });
  assert.match(error.message, /ROST_MODEL_BUDGET/);
  assert.match(error.message, /not the numerical solve allowance/);
  assert.doesNotMatch(error.message, /private-provider-body/);
});

test("gateway quota and request refusals do not fall through to provider errors", () => {
  for (const [gatewayCode, appCode] of [
    ["INFERENCE_BUDGET_LIMIT", "ROST_INFERENCE_BUDGET"],
    ["INFERENCE_REQUEST_AUTH", "ROST_INFERENCE_AUTH"],
    ["INFERENCE_REQUEST_INVALID", "ROST_INFERENCE_REQUEST_REJECTED"],
    ["INFERENCE_UPSTREAM_REQUEST_INVALID", "ROST_MODEL_REQUEST_REJECTED"],
    ["INFERENCE_MODEL_NOT_FOUND", "ROST_MODEL_NOT_FOUND"],
    ["INFERENCE_MODEL_WAIT_EXPIRED", "ROST_RUNTIME_MODEL_WAIT_EXPIRED"],
    ["INFERENCE_CONTEXT_LIMIT", "ROST_MODEL_CONTEXT_LIMIT"],
    ["INFERENCE_CONTEXT_BYTES", "ROST_MODEL_CONTEXT_LIMIT"],
    ["INFERENCE_REPLY_BYTES", "ROST_MODEL_REPLY_TOO_LARGE"],
    ["INFERENCE_CREDITS", "ROST_MODEL_BUDGET"],
    ["INFERENCE_COOLDOWN", "ROST_MODEL_RATE_LIMIT"],
    ["INFERENCE_UNAVAILABLE", "ROST_MODEL_UNAVAILABLE"],
  ]) {
    for (const details of [{ code: gatewayCode }, { additionalDetails: gatewayCode }]) {
      const failure = runtimeFailure({ message: "private roster text", ...details });
      assert.ok(failure.message.startsWith(appCode + ":"));
      assert.match(failure.message, /No automatic job retry or model change/);
      assert.doesNotMatch(failure.message, /private roster text/);
    }
  }
});
test("closed queue drains all batches before EOF", () => {
  const queue = new SessionQueue(); for (let i = 0; i < 260; i++) queue.push({ n: i }); queue.closed = true;
  const first = queue.read(0); assert.equal(first.events.length, 128); assert.equal(first.closed, false);
  const second = queue.read(128); assert.equal(second.closed, false);
  const last = queue.read(256); assert.equal(last.events.length, 4); assert.equal(last.closed, true);
});
test("queue rejects oversize, invalid acks and unbounded backlog", () => {
  const q = new SessionQueue(); assert.throws(() => q.push({ x: "x".repeat(1024 * 1024) }));
  q.push({ x: 1 }); q.read(1); assert.throws(() => q.read(0)); assert.throws(() => q.read(2));
  for (let i = 0; i < 4096; i++) q.push({ x: i }); assert.throws(() => q.push({ x: 0 }));
});
test("capability is scoped and short lived", () => {
  const [payload] = issueCapability(options.key, { space: "s", user: "u", bot: "b", run: "r", model: "m" }, 100000).split(".");
  assert.equal(JSON.parse(Buffer.from(payload, "base64url")).exp, 1900);
  assert.throws(() => issueCapability("short", {}));
});
test("bounded choices and nullable usage", () => {
  assert.throws(() => questionEvent({ question: "?", options: ["Same", "Same"] }));
  assert.throws(() => questionEvent({ question: "?", options: ["One"] }));
  assert.equal(usageFromCodex(undefined).inputTokens, null);
});
test("transport scopes, acknowledges and closes separately", async () => {
  const calls = []; const sessionId = "a".repeat(8) + "-aaaa-aaaa-aaaa-" + "a".repeat(12);
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    const value = init.method === "GET" ? { events: [{ sequence: 1, message: { method: "test" } }], closed: true }
      : init.method === "POST" && url.endsWith("agent-sessions") ? { id: sessionId } : { ok: true };
    return new Response(JSON.stringify(value));
  };
  const s = await openComputerRuntime("http://supervisor", "private", { kind: "docker", id: "computer", botId: "bot" },
    { runtime: "codex", runId: "run" }, scope, fetcher);
  const messages = []; for await (const m of s.messages) messages.push(m);
  await s.close(); assert.equal(messages.length, 1); assert.equal(calls.at(-1).init.method, "DELETE");
  assert.equal(calls[0].init.headers["x-rakazo-user-id"], "user");
  await assert.rejects(openComputerRuntime("http://supervisor", "private", { kind: "docker", id: "computer", botId: "other" },
    { runtime: "codex", runId: "run" }, scope, fetcher));
});
test("input frame cap is explicit, enforced before sending, and distinct from a closed session", async () => {
  const calls = []; const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const s = await openComputerRuntime("http://supervisor", "private", { kind: "docker", id: "computer", botId: "bot" },
    { runtime: "codex", runId: "run" }, scope, async (url, init) => {
      calls.push({ url, method: init.method }); return new Response(JSON.stringify(url.endsWith("agent-sessions") ? { id } : { ok: true }));
    });
  await assert.rejects(s.send({ id: 1, result: { contentItems: [{ type: "inputText", text: "x".repeat(1438533) }] } }), /ROST_RUNTIME_INPUT_FRAME_LIMIT/);
  assert.equal(calls.length, 1);
  await s.send({ id: 2, result: { success: false, contentItems: [{ type: "inputText", text: "Use a bounded detail page." }] } });
  assert.equal(calls.length, 2); await s.close();
  await assert.rejects(s.send({ id: 3 }), /session is closed/);
});

for (const clean of [false, true]) test(`archive transport rejects queued requests after ${clean ? "clean EOF" : "error"}`, async () => {
  const calls = [];
  const session = await openComputerRuntime("http://supervisor", "private",
    { kind: "docker", id: "computer", botId: "bot" }, { runtime: "codex", runId: "run" }, scope, async (url, init) => {
      calls.push(init.method);
      if (init.method === "POST") return Response.json({ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" });
      if (init.method === "DELETE") return Response.json({ closed: true });
      const after = Number(new URL(url).searchParams.get("after"));
      return Response.json({ error: !clean, inputClosed: clean, closed: after === 1, events: [{ sequence: after + 1,
        message: after === 0 ? { method: "item/agentMessage/delta" } : { id: 40, method: "item/tool/call" } }] });
    });
  const seen = [];
  await assert.rejects(async () => {
    for await (const message of session.messages) {
      seen.push(message.method);
      await assert.rejects(session.send({ method: "turn/steer" }), /ROST_NATIVE_INTERRUPTED/);
    }
  }, /ROST_NATIVE_INTERRUPTED/);
  assert.deepEqual(seen, ["item/agentMessage/delta"]);
  await session.close();
  assert.deepEqual(calls, ["POST", "GET", "GET", "DELETE"]);
});

function supervisorFixture(wait = Promise.resolve(), role = "manager", native = false, mount = mountCodexSessions, hooks = {}) {
  const routes = new Map(), executions = [], starts = [], streams = new Map();
  const app = Object.fromEntries(["get", "post", "delete"].map((method) => [method,
    (path, handler) => { routes.set(`${method} ${path}`, handler); }]));
  const stream = new PassThrough();
  let attempts = 0;
  const docker = { getContainer: () => ({ inspect: async () => ({ Id: "gateway",
      Config: { Labels: { "rost.inference-gateway": "true" } }, NetworkSettings: { Networks: {} } }) }),
    getNetwork: () => ({ connect: async () => {} }),
    modem: { demuxStream: (attached, output) => { attached.output = output; } } };
  const sessions = mount(app, { docker, env: { CODEX_INFERENCE_BASE_URL: options.baseUrl,
    CODEX_DEPLOYMENTS: "deployment", CODEX_GATEWAY_CONTAINER: "gateway", ...(native?{ROST_AGENT_NATIVE:'1'}:{}) },
    managedContainer: async () => { const attempt = ++attempts; await wait; await hooks.lookup?.(attempt); return {
      container: { exec: async (spec) => {
        executions.push(spec);
        await hooks.exec?.(attempt);
        return { start: async () => {
          starts.push(attempt);
          const attached = attempt === 1 ? stream : new PassThrough();
          streams.set(attempt, attached);
          await hooks.start?.(attempt);
          return attached;
        } };
      } },
      info: { Config: { Labels: { "rost.role": role } }, State: { Running: true }, NetworkSettings: { Networks: {} } } }; } });
  const context = (patch = {}) => ({ req: { param: (key) => ({ id: "computer", session: patch.session ?? [...sessions.keys()][0] }[key]),
    header: (key) => ({ "x-rakazo-bot-id": "bot", "x-rakazo-space-id": "space", "x-rakazo-user-id": "user",
      "x-rakazo-run-id": "run", ...patch.headers }[key]), query: () => String(patch.after ?? 0),
    json: async () => patch.body ?? { runtime: "codex", runId: "run", model: "deployment", inferenceBaseUrl: options.baseUrl, capability: "scoped-token" } },
    json: (body, status = 200) => ({ body, status }) });
  const root = "/computers/:id/agent-sessions";
  return { routes, sessions, executions, starts, streams, stream, context, start: (c) => routes.get(`post ${root}`)(c),
    close: (c) => routes.get(`delete ${root}/:session`)(c), poll: (c) => routes.get(`get ${root}/:session`)(c),
    send: (c) => routes.get(`post ${root}/:session`)(c) };
}

const nativeScopeKey = createHash('sha256').update(JSON.stringify({botId:'bot',kind:'native_session',spaceId:'space',userId:'user'})).digest('hex');
const nativeSessionBody = lane => ({runtime:'codex',runId:'run',model:'deployment',inferenceBaseUrl:options.baseUrl,capability:'scoped-token',native:{version:1,key:nativeScopeKey,lane}});
const initialize = { id: 0, method: "initialize", params: { clientInfo: { name: "fixture", version: "1" } } };

for (const [name, mount] of [["source", mountSourceSessions], ["archive", mountCodexSessions]]) {
  test(name + " supervisor passes a large upload and tool image, then drains the echo before completion", async () => {
    const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
    const c = f.context();
    assert.equal((await f.start(c)).status, 200);
    const url = "data:image/png;base64," + Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2 * 1024 ** 2),
    ]).toString("base64");
    const input = [{ type: "image", url }];
    const result = { success: true, contentItems: [{ type: "inputImage", imageUrl: url }] };
    assert.equal(boundedToolResult(result, "read_file", "once"), result);
    const writes = [];
    f.stream.on("data", (chunk) => writes.push(JSON.parse(chunk.toString())));
    try {
      const frames = [{ id: 1, method: "turn/start", params: { input } }, { id: 2, result }];
      for (const body of frames) assert.equal((await f.send(f.context({ body }))).status, 200);
      assert.deepEqual(writes, frames);
      const excess = [...input, { type: "text", text: "x".repeat(1024 ** 2) }];
      assert.equal((await f.send(f.context({ body: { method: "turn/start", params: { input: excess } } }))).status, 400);
      const echoed = { method: "item/completed", params: { item: { type: "userMessage", content: input } } };
      f.stream.output.write(JSON.stringify(echoed) + "\n" + JSON.stringify(terminal) + "\n");
      const first = f.poll(c).body;
      assert.equal(first.error, false);
      assert.equal(first.events.length, 1);
      assert.deepEqual(first.events[0].message, echoed);
      assert.deepEqual(f.poll(f.context({ after: 1 })).body.events[0].message, terminal);
      assert.equal(f.poll(f.context({ after: 2 })).body.events.length, 0);
    } finally { f.close(c); }
  });
  for (const invalid of [false, true]) {
    test(`${name} supervisor handles split Codex UTF-8 correctly (invalid: ${invalid})`, async () => {
      const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
      const c = f.context();
      assert.equal((await f.start(c)).status, 200);
      const progress = { method: "item/agentMessage/delta", params: { delta: "fixture" } };
      const call = { id: 42, method: "item/tool/call", params: { arguments: { city: "\u53f0\u5317" } } };
      const frame = Buffer.from(JSON.stringify(call) + "\r\n");
      const split = frame.indexOf(Buffer.from("\u53f0")) + 1;
      if (invalid) frame[split] = 0xff;
      try {
        f.stream.output.write(JSON.stringify(progress) + "\n");
        f.stream.output.write(frame.subarray(0, split));
        f.stream.output.write(frame.subarray(split));
        f.stream.output.write(JSON.stringify(terminal) + "\n");
        const batch = f.poll(c).body;
        assert.equal(batch.error, invalid);
        assert.equal(batch.inputClosed, invalid);
        assert.deepEqual(batch.events.map((event) => event.message), invalid ? [progress] : [progress, call, terminal]);
      } finally { f.close(c); }
    });
  }
  for (const invalid of ["oversized", "non-object", "truncated UTF-8"]) {
    test(`${name} supervisor rejects ${invalid} Codex frames without publishing them`, async () => {
      const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
      const c = f.context();
      assert.equal((await f.start(c)).status, 200);
      const progress = { method: "item/agentMessage/delta", params: { delta: "fixture" } };
      try {
        f.stream.output.write(JSON.stringify(progress) + "\n");
        if (invalid === "oversized") {
          f.stream.output.write(" ".repeat(1024 * 1024 - 1));
          f.stream.output.write(JSON.stringify(terminal) + "\n");
        } else if (invalid === "non-object") {
          f.stream.output.write("[]\n" + JSON.stringify(terminal) + "\n");
        } else {
          f.stream.output.write(Buffer.from([0xe5, 0x8f]));
          f.stream.emit("end");
        }
        const batch = f.poll(c).body;
        assert.equal(batch.error, true);
        assert.equal(batch.inputClosed, true);
        assert.deepEqual(batch.events, [{ sequence: 1, message: progress }]);
      } finally { f.close(c); }
    });
  }
  for (const [event, expectedStatus] of [["timeout", 504], ["close", 502], ["error", 502], ["drain", 200]]) {
    test(`${name} supervisor distinguishes an attempted backpressured write on ${event}`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
      const c = f.context();
      assert.equal((await f.start(c)).status, 200);
      const normalWrite = f.stream.write.bind(f.stream);
      const signals = ["drain", "close", "error"];
      const before = signals.map((signal) => f.stream.listenerCount(signal));
      const { promise: wrote, resolve: observedWrite } = Promise.withResolvers();
      const frame = { id: 42, result: { success: true, contentItems: [{ type: "inputText", text: "fixture" }] } };
      let writes = 0;
      f.stream.write = (data) => { writes++; normalWrite(data); observedWrite(); return false; };
      const posting = f.send(f.context({ body: frame }));
      let result;
      void posting.then((reply) => { result = reply; });
      try {
        await wrote;
        assert.deepEqual(JSON.parse(f.stream.read().toString()), frame);
        if (event === "timeout") t.mock.timers.tick(5000);
        else if (event === "error") f.stream.emit("error", new Error("private fixture socket error"));
        else f.stream.emit(event);
        await new Promise(setImmediate);
        assert.equal(result?.status, expectedStatus);
        if (event !== "drain") assert.match(result.body.error, /delivery could not be confirmed/i);
        assert.deepEqual(signals.map((signal) => f.stream.listenerCount(signal)), before);
        assert.equal((await f.send(f.context({ body: { method: "unsupported/fixture" } }))).status, 400);
        assert.equal(writes, 1);
      } finally {
        t.mock.timers.tick(5000);
        await posting;
        f.close(c);
      }
    });
  }
  test(`${name} supervisor reaps a session whose open response was lost`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
    const c = f.context();
    const requests = [];
    await assert.rejects(openComputerRuntime("http://supervisor", "fixture",
      { kind: "docker", id: "computer", botId: "bot" },
      { runtime: "codex", runId: "run", model: "deployment", inferenceBaseUrl: options.baseUrl, capability: "fixture" },
      scope, async (_url, init) => {
        requests.push(init.method);
        assert.equal(init.method, "POST");
        assert.equal((await f.start(f.context({ body: JSON.parse(init.body) }))).status, 200);
        throw new TypeError("fixture lost the open response after supervisor attachment");
      }), /fixture lost the open response/);
    const [unclaimed] = f.sessions.keys();
    try {
      assert.deepEqual(requests, ["POST"]);
      t.mock.timers.tick(29_999);
      assert.equal((await f.start(c)).status, 400);
      assert.equal(f.poll(c).status, 200);
      assert.equal((await f.send(f.context({ body: initialize, headers: { "x-rakazo-run-id": "foreign-run" } }))).status, 400);
      const actualInput = f.stream.read();
      assert.equal(actualInput, null);
      t.mock.timers.tick(1);
      assert.equal(f.sessions.size, 0);
      assert.equal(f.stream.destroyed, true);
      assert.equal((await f.send(f.context({ body: initialize, session: unclaimed }))).status, 400);
      assert.deepEqual(f.starts, [1]); // Expiry never starts a replacement by itself.
      assert.equal((await f.start(c)).status, 200);
      assert.deepEqual(f.starts, [1, 2]);
    } finally {
      for (const session of f.sessions.keys()) f.close(f.context({ session }));
    }
  });
  test(`${name} supervisor keeps an initialized session within its original lifetime`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
    const c = f.context();
    assert.equal((await f.start(c)).status, 200);
    try {
      t.mock.timers.tick(20_000);
      assert.equal((await f.send(f.context({ body: initialize }))).status, 200);
      assert.deepEqual(JSON.parse(f.stream.read().toString()), initialize);
      t.mock.timers.tick(10_000);
      assert.equal(f.sessions.size, 1);
      assert.equal(f.stream.destroyed, false);
      t.mock.timers.tick(30 * 60_000 - 30_000);
      assert.equal(f.sessions.size, 0);
      assert.equal(f.stream.destroyed, true);
      assert.deepEqual(f.starts, [1]);
    } finally {
      for (const session of f.sessions.keys()) f.close(f.context({ session }));
    }
  });
  test(`${name} supervisor expires an unclaimed helper without closing its initialized parent`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = supervisorFixture(Promise.resolve(), "manager", true, mount);
    const { body: parent } = await f.start(f.context({ body: nativeSessionBody("main") }));
    try {
      assert.equal((await f.send(f.context({ session: parent.id, body: initialize }))).status, 200);
      assert.equal((await f.start(f.context({ body: nativeSessionBody("helper") }))).status, 200);
      t.mock.timers.tick(30_000);
      assert.deepEqual([...f.sessions.keys()], [parent.id]);
      assert.equal(f.streams.get(2).destroyed, true);
      assert.equal(f.stream.destroyed, false);
      assert.equal(f.poll(f.context({ session: parent.id })).status, 200);
    } finally {
      for (const session of f.sessions.keys()) f.close(f.context({ session }));
    }
  });
  test(`${name} supervisor reports input closed on every batch after EOF without discarding notifications`, async () => {
    const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
    const c = f.context(); await f.start(c);
    try {
      f.stream.output.write('{"method":"item/agentMessage/delta"}\n'.repeat(128) + JSON.stringify(terminal) + '\n');
      f.stream.emit("end");
      const first = f.poll(c).body;
      const last = f.poll(f.context({ after: 128 })).body;
      assert.deepEqual([first.closed, first.error, first.inputClosed, first.events.length], [false, false, true, 128]);
      assert.deepEqual([last.closed, last.error, last.inputClosed, last.events.length], [true, false, true, 1]);
      assert.deepEqual(last.events[0], { sequence: 129, message: terminal });
      assert.equal((await f.send(f.context({ body: { id: 1, method: "turn/steer" } }))).status, 400);
    } finally { f.close(c); }
  });
  test(`${name} supervisor detects a socket close without end or error`, async () => {
    const f = supervisorFixture(Promise.resolve(), "manager", false, mount);
    const c = f.context(); await f.start(c);
    try {
      f.stream.output.write(JSON.stringify(terminal) + '\n');
      f.stream.emit("close");
      const batch = f.poll(c).body;
      assert.deepEqual([batch.closed, batch.error, batch.inputClosed], [true, true, true]);
      assert.deepEqual(batch.events, [{ sequence: 1, message: terminal }]);
    } finally { f.close(c); }
  });
  test(`${name} supervisor keeps the creation lock when another request is rejected`, async () => {
    let release;
    const wait = new Promise((resolve) => { release = resolve; });
    const f = supervisorFixture(wait, "manager", false, mount);
    const first = f.start(f.context());
    try {
      const competing = (runId) => f.start(f.context({ headers: { "x-rakazo-run-id": runId },
        body: { runtime: "codex", runId, model: "deployment", inferenceBaseUrl: options.baseUrl,
          capability: "fixture-token" } }));
      assert.equal((await competing("second")).status, 400);
      const third = competing("third");
      release();
      assert.deepEqual((await Promise.all([first, third])).map((result) => result.status), [200, 400]);
      assert.equal(f.executions.length, 1);
    } finally {
      release();
      await first;
      for (const [session, record] of f.sessions) {
        f.close(f.context({ session, headers: { "x-rakazo-run-id": JSON.parse(record.identity).at(-1) } }));
      }
    }
  });
  for (const stage of ["lookup", "exec", "start"]) {
    test(`${name} supervisor does not publish an in-flight helper after its parent closes during ${stage}`, { timeout: 5000 }, async () => {
      const { promise: waiting, resolve: reached } = Promise.withResolvers();
      const { promise: resume, resolve: release } = Promise.withResolvers();
      const f = supervisorFixture(Promise.resolve(), "manager", true, mount, {
        [stage]: async (attempt) => { if (attempt === 2) { reached(); await resume; } },
      });
      const main = f.context({ body: nativeSessionBody("main") });
      const child = f.context({ body: nativeSessionBody("helper") });
      const parent = await f.start(main);
      assert.equal(parent.status, 200);
      const starting = f.start(child);
      try {
        await Promise.race([waiting, starting.then(() => assert.fail("helper did not reach the gated stage"))]);
        assert.equal(f.close(f.context({ session: parent.body.id })).status, 200);
        // Reusing the same scope does not transfer custody of the earlier helper.
        const successor = await f.start(main);
        assert.equal(successor.status, 200);
        release();
        assert.equal((await starting).status, 400);
        assert.deepEqual([...f.sessions.keys()], [successor.body.id]);
        assert.equal(f.executions.length, stage === "lookup" ? 2 : 3);
        assert.equal(f.starts.includes(2), stage === "start");
        if (stage === "start") assert.equal(f.streams.get(2).destroyed, true);
        assert.equal(f.streams.get(3).destroyed, false);
        // The current parent can still own a new helper, and closing it reaps that helper.
        assert.equal((await f.start(child)).status, 200);
        assert.equal(f.close(f.context({ session: successor.body.id })).status, 200);
        assert.equal(f.sessions.size, 0);
        assert.equal(f.streams.get(4).destroyed, true);
      } finally {
        release();
        await starting;
        for (const session of f.sessions.keys()) f.close(f.context({ session }));
      }
    });
  }
  test(`${name} supervisor ignores a retired parent's later socket error for the successor's helper`, async () => {
    const f = supervisorFixture(Promise.resolve(), "manager", true, mount);
    const main = f.context({ body: nativeSessionBody("main") });
    const child = f.context({ body: nativeSessionBody("helper") });
    try {
      const original = await f.start(main);
      assert.equal(original.status, 200);
      assert.equal(f.close(f.context({ session: original.body.id })).status, 200);
      const successor = await f.start(main);
      const helper = await f.start(child);
      assert.equal(helper.status, 200);
      f.stream.emit("error", new Error("delayed error from the original parent's stream"));
      assert.equal(f.poll(f.context({ session: helper.body.id })).status, 200);
      assert.equal(f.streams.get(3).destroyed, false);
      assert.equal(f.close(f.context({ session: successor.body.id })).status, 200);
      assert.equal(f.streams.get(3).destroyed, true);
    } finally {
      for (const session of f.sessions.keys()) f.close(f.context({ session }));
    }
  });
}
test("supervisor owns a fixed non-root command and rejects cross-principal polling", async () => {
  const f = supervisorFixture(); const c = f.context();
  assert.equal((await f.start(c)).status, 200);
  assert.equal(f.executions[0].User, "1000:1000");
  assert.deepEqual(f.executions[0].Cmd, ["/opt/office-python/bin/python3", "-I", "/opt/team/runtime/codex_session.py"]);
  assert.equal(f.poll(f.context({ headers: { "x-rakazo-user-id": "other" } })).status, 400);
  f.stream.output.write(Buffer.from('{"method":"one"}\n{"method":"two"}\n'));
  assert.equal(f.poll(c).body.events.length, 2);
  assert.equal((await f.send(f.context({ body: { id: 1, method: "arbitrary/process", params: {} } }))).status, 400);
  assert.equal(f.close(c).status, 200); assert.equal(f.sessions.size, 0);
});
test("two runs cannot concurrently create sessions in the same private computer", async () => {
  let release; const wait = new Promise((resolve) => { release = resolve; });
  const f = supervisorFixture(wait); const first = f.start(f.context());
  const second = await f.start(f.context({ headers: { "x-rakazo-run-id": "other" } }));
  assert.equal(second.status, 400); release(); assert.equal((await first).status, 200);
  assert.equal(f.executions.length, 1); f.close(f.context());
});
test("member sessions never receive manager solver environment", async () => {
  const f = supervisorFixture(Promise.resolve(), "member");
  assert.equal((await f.start(f.context())).status, 200);
  const environment = f.executions[0].Env;
  assert.ok(environment.includes("TEAM_COMPUTER_ROLE=member"));
  assert.equal(environment.some((value) => /GRB_|GUROBI|ROST_RUNTIME|ROST_AGENT_SKILL/.test(value)), false);
  f.close(f.context());
});
test("supervisor rejects model or executable injection before exec", async () => {
  const f = supervisorFixture();
  const result = await f.start(f.context({ body: { runtime: "codex", runId: "run", model: "other",
    inferenceBaseUrl: options.baseUrl, capability: "token", command: "evil" } }));
  assert.equal(result.status, 400); assert.equal(f.executions.length, 0);
});
test("runtime creation is fenced and cleanup failures release ownership", async () => {
  let release; const wait = new Promise((resolve) => { release = resolve; });
  const f = fixture([...prefix, terminal]); const runtime = new CodexProtocolRuntime(options);
  const first = collect(runtime, { ...f.request, openRuntimeSession: async () => { await wait; return f.session; } });
  await assert.rejects(collect(runtime, f.request), /already active/);
  release(); await first;
  f.session.close = async () => { throw new Error("offline"); };
  await assert.rejects(collect(runtime, f.request)); assert.equal(runtime.active.size, 0);
});
test('native lanes require exact private scope and a live parent; closing it reaps helpers',async()=>{
  const body=nativeSessionBody;
  const f=supervisorFixture(Promise.resolve(),'manager',true);
  assert.equal((await f.start(f.context({body:body('helper')}))).status,400);
  assert.equal((await f.start(f.context({body:body('main')}))).status,200);
  assert.equal((await f.send(f.context({body:{id:1,method:'fs/watch',params:{path:'/home/other/workspace'}}}))).status,400);
  assert.equal((await f.send(f.context({body:{id:1,method:'thread/shellCommand',params:{}}}))).status,400);
  assert.equal((await f.start(f.context({headers:{'x-rakazo-user-id':'other'},body:body('helper')}))).status,400);
  assert.equal((await f.start(f.context({body:body('helper')}))).status,200);
  assert.equal(f.executions[1].Env.some(v=>/GRB_|GUROBI|ROST_RUNTIME|ROST_AGENT_SKILL/.test(v)),false);
  assert.equal((await f.start(f.context({body:body('helper')}))).status,200);
  assert.equal((await f.start(f.context({body:body('helper')}))).status,400);
  assert.equal(f.close(f.context()).status,200);assert.equal(f.sessions.size,0);
  const disabled=supervisorFixture();assert.equal((await disabled.start(disabled.context({body:body('main')}))).status,400);
});
