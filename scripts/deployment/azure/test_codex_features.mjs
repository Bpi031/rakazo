import test from "node:test";
import assert from "node:assert/strict";
import { CodexProtocolRuntime } from "./rakazo/packages/adapters/src/codex-protocol.mjs";
import { codexImages, managedModalities } from "./rakazo/packages/adapters/src/codex-inputs.mjs";
const scope = { userId: "u", spaceId: "s", botId: "b", runId: "r" };
const options = { baseUrl: "http://rost-inference:8080/v1", models: ["approved"], key: "x".repeat(64), validateQuestion: data => ({ success: true, data }) };
const prefix = [{ id: 1, result: {} }, { id: 2, result: { thread: { id: "t" } } }, { id: 3, result: { turn: { id: "v" } } }];
const terminal = { method: "turn/completed", params: { threadId: "t", turn: { id: "v", status: "completed" } } };
function fixture(messages, overrides = {}) {
  const sent = []; let closed = 0;
  const session = { send: async (m) => { sent.push(m); }, close: async () => { closed++; }, messages: { async *[Symbol.asyncIterator]() { yield* messages; } } };
  return { sent, session, closed: () => closed, request: { runId: "r", botId: "b", model: { id: "approved" }, history: [], prompt: "Explicit request", instructions: "Private owner", tools: [], openRuntimeSession: async () => session, ...overrides } };
}
async function collect(f, settings = options, context = scope) { const result = []; for await (const e of new CodexProtocolRuntime(settings).run(f.request, context)) result.push(e); return result; }
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
test("image intake validates bytes and modalities without a separate size threshold", () => {
  assert.throws(() => codexImages([{ mimeType: "image/png", data: png }]), /ROST_IMAGE_ROUTE_UNAVAILABLE/);
  const result = codexImages([{ name: "example.png", mimeType: "image/png", data: png }], true);
  assert.equal(result[1].url, "data:image/png;base64," + png.toString("base64"));
  assert.throws(() => codexImages([{ mimeType: "image/png", data: Buffer.from("wrong") }], true), /signature/);
  const data = Buffer.concat([png, Buffer.alloc(2 * 1024 ** 2)]).toString("base64");
  assert.ok(codexImages([{ mimeType: "image/png", data }], true)[1].url.endsWith(data));
  assert.throws(() => codexImages([{ mimeType: "image/png", data: Buffer.alloc(1_000_001) }], true), /signature/);
  assert.throws(() => codexImages([{ mimeType: "image/png", data: data + "!" }], true), /Invalid image bytes/);
  assert.throws(() => managedModalities({ CODEX_DEPLOYMENTS: "a", CODEX_MODEL_MODALITIES: '{"b":["text","image"]}' }));
});
test("qualified native input includes selected pixels and installed skill, without arbitrary local paths", async () => {
  const f = fixture([...prefix, terminal], { currentTurnImages: [{ name: "example.png", mimeType: "image/png", data: png }], selectedSkill: { name: "rost", path: "/opt/rost/skills/rost/SKILL.md" } });
  await collect(f, { ...options, modalities: { approved: ["text", "image"] } });
  const input = f.sent.find((m) => m.method === "turn/start").params.input;
  assert.equal(input.find((i) => i.type === "image").url, "data:image/png;base64," + png.toString("base64"));
  assert.equal(input.find((i) => i.type === "skill").name, "rost");
  assert.equal(f.closed(), 1);
});
test("real helper invocation returns measured generated output, never task echo", async () => {
  let calls = 0;
  const f = fixture([...prefix, { id: 10, method: "item/tool/call", params: { threadId: "t", turnId: "v", callId: "helper1", tool: "rakazo__run_subagent", arguments: { name: "Review", task: "Sum these values" } } }, terminal], {
    tools: [{ name: "run_subagent", description: "Analysis", inputSchema: { type: "object" } }],
    runHelper: async (args) => { calls++; return { name: args.name, text: "Computed answer: 42", needsApproval: false }; },
  });
  const result = await collect(f);
  assert.equal(calls, 1); assert.equal(result.find((e) => e.type === "subagent" && e.status === "completed").result, "Computed answer: 42");
  assert.equal(f.sent.find((m) => m.id === 10).result.success, true);
});
test("helper failure is visible and is never retried or labelled completed", async () => {
  let calls = 0;
  const f = fixture([...prefix, { id: 10, method: "item/tool/call", params: { threadId: "t", turnId: "v", callId: "helper1", tool: "rakazo__run_subagent", arguments: { name: "Review", task: "Check" } } }, terminal], {
    tools: [{ name: "run_subagent", description: "Analysis", inputSchema: {} }], runHelper: async () => { calls++; throw new Error("private upstream text"); },
  });
  const result = await collect(f); assert.equal(calls, 1); assert.equal(result.filter((e) => e.type === "subagent" && e.status === "completed").length, 0);
  assert.equal(JSON.stringify(result).includes("private upstream"), false);
});
const readCall = (id) => ({ id, method: "item/tool/call", params: {
  threadId: "t", turnId: "v", callId: `call-${id}`, tool: "rakazo__workspace_read",
  arguments: { path: "workspace/synthetic.txt" },
} });
const readTool = { name: "workspace_read", description: "Read", inputSchema: {} };
test("the archive adapter does not post a tool result after cancellation", async () => {
  const controller = new AbortController();
  let calls = 0;
  const f = fixture([...prefix, readCall(90), readCall(91), terminal], {
    tools: [readTool],
    executeTool: async () => { calls++; controller.abort(); return { content: "result" }; },
  });
  const events = await collect(f, options, { ...scope, signal: controller.signal });
  assert.equal(calls, 1);
  assert.equal(events.some((event) => event.type === "done"), false);
  assert.equal(f.sent.some((message) => message.id === 90 || message.id === 91), false);
});
test("the archive adapter reports unknown delivery without replaying a tool", async () => {
  let calls = 0;
  const f = fixture([...prefix, readCall(90), readCall(91), terminal], {
    tools: [readTool],
    executeTool: async () => { calls++; return { content: "result" }; },
  });
  const send = f.session.send;
  f.session.send = async (message) => {
    await send(message);
    if (message.id === 90) throw new TypeError("synthetic lost transport acknowledgement");
  };
  await assert.rejects(collect(f), (error) =>
    /^ROST_TOOL_DELIVERY_UNKNOWN:/.test(error.message) && !error.message.includes("synthetic"));
  assert.equal(calls, 1);
  assert.equal(f.sent.filter((message) => message.id === 90).length, 1);
  assert.equal(f.sent.some((message) => message.id === 91), false);
  assert.equal(f.closed(), 1);
});
test("native questions become a durable form pause before any dependent work", async () => {
  const f = fixture([...prefix, { id: 11, method: "item/tool/requestUserInput", params: { threadId: "t", turnId: "v", questions: [{ id: "q", question: "Which preference?", options: [{ label: "Keep" }, { label: "Review" }] }] } }, terminal]);
  const events = await collect(f); assert.equal(events.at(-1).type, "ask"); assert.equal(events.at(-1).form.fields[0].type, "choice");
  assert.equal(events.some((e) => e.type === "done"), false); assert.equal(f.closed(), 1); assert.equal(f.sent.some((m) => m.id === 11), false);
});
test("live steering is scoped, deduplicated and does not restart a turn or solve", async () => {
  const f = fixture([], { deferSteering: async (ids) => assert.deepEqual(ids, []), claimSteering: async (seen) => seen.includes("message") ? [] : [{ id: "message", text: "Focus on the distribution explanation" }] });
  f.session.messages = { async *[Symbol.asyncIterator]() { yield* prefix; await new Promise((r) => setTimeout(r, 950)); const steering = f.sent.find((m) => m.method === "turn/steer"); assert.ok(steering); yield { id: steering.id, result: { turnId: "v" } }; yield terminal; } };
  await collect(f);
  const steering = f.sent.filter((m) => m.method === "turn/steer"); assert.equal(steering.length, 1); assert.equal(steering[0].params.expectedTurnId, "v");
  assert.equal(f.sent.filter((m) => m.method === "turn/start").length, 1); assert.equal(f.sent.some((m) => /command|process|solve/.test(m.method ?? "")), false);
});
test("the pinned overlay does not defer steering acknowledged before the send completes", { timeout: 5000 }, async () => {
  const sent = Promise.withResolvers();
  const flushed = Promise.withResolvers();
  const deferred = [];
  const f = fixture([], { deferSteering: async (ids) => deferred.push(...ids),
    claimSteering: async () => [{ id: "steer-1", text: "Only this month" }] });
  const send = f.session.send;
  f.session.send = async (message) => {
    await send(message);
    if (message.method === "turn/steer") {
      sent.resolve(message.id);
      await flushed.promise;
    }
  };
  f.session.messages = { async *[Symbol.asyncIterator]() {
    yield* prefix;
    yield { id: await sent.promise, result: { turnId: "v" } };
    yield terminal;
  } };
  try {
    for await (const event of new CodexProtocolRuntime(options).run(f.request, scope)) {
      if (event.type === "done") flushed.resolve();
    }
    assert.deepEqual(deferred, []);
    assert.equal(f.sent.filter((message) => message.method === "turn/start").length, 1);
  } finally {
    flushed.resolve();
  }
});
test("late steering is returned to the ordinary continuation without a late send", async () => {
  const deferred = [];
  const f = fixture([], { deferSteering: async (ids) => deferred.push(...ids), claimSteering: async () => { await new Promise((r) => setTimeout(r, 250)); return [{ id: "late", text: "For the next response" }]; } });
  f.session.messages = { async *[Symbol.asyncIterator]() { yield* prefix; await new Promise((r) => setTimeout(r, 800)); yield terminal; } };
  await collect(f);
  assert.deepEqual(deferred, ["late"]);
  assert.equal(f.sent.some((m) => m.method === "turn/steer"), false);
  assert.equal(f.closed(), 1);
});
test("question pause defers an in-flight steering claim before any dependent work", async () => {
  const deferred = [];
  const f = fixture([], { deferSteering: async (ids) => deferred.push(...ids), claimSteering: async () => { await new Promise((r) => setTimeout(r, 250)); return [{ id: "paused-input", text: "Keep for follow-up" }]; } });
  f.session.messages = { async *[Symbol.asyncIterator]() { yield* prefix; await new Promise((r) => setTimeout(r, 800)); yield { id: 11, method: "item/tool/requestUserInput", params: { threadId: "t", turnId: "v", questions: [{ question: "Choose", options: [{ label: "Keep" }, { label: "Review" }] }] } }; yield terminal; } };
  const events = await collect(f);
  assert.equal(events.at(-1).type, "ask"); assert.deepEqual(deferred, ["paused-input"]);
  assert.equal(f.sent.some((m) => m.method === "turn/steer"), false);
});
