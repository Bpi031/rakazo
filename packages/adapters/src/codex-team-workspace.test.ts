import type { AgentRunRequest, AgentRuntimeEvent, RuntimeSession } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { canonicalToolPaths } from "./bot-path-contract.mjs";
import { CodexProtocolRuntime } from "./codex-protocol.mjs";
import { ConfiguredSandbox } from "./computers/sandbox/configured-sandbox.js";
import { SteeringRequeued } from "./native-attempt.js";
import { safeNativeDiff } from "./native-protocol.mjs";
import {
  midTaskMessageFromPrompt,
  midTaskMessagePrompt,
} from "./runs/assembly/run-replies.prompt.js";
import { FakeSandboxProvider } from "./providers/computer/fake/fake-sandbox.js";

const params = (frame?: Record<string, unknown>) =>
  z.record(z.string(), z.unknown()).parse(frame?.params);

function protocolSession(
  steering?: {
    flushed: Promise<void>;
    accepted: boolean;
    lostPost?: "accepted" | "rejected" | "missing" | "wrong-turn";
    terminalFirst?: boolean;
  },
  toolDelivery?: "matched" | "mismatched" | "cleanup-only" | "silent" | "next-tool",
) {
  const queue: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (value: Record<string, unknown>) => {
    queue.push(value);
    wake?.();
    wake = undefined;
  };
  const send = vi.fn<RuntimeSession["send"]>(async (frame) => {
    if (!frame.id) return;
    if (toolDelivery && !frame.method && frame.id === 90) {
      const result = z
        .object({ success: z.boolean(), contentItems: z.array(z.unknown()) })
        .parse(frame.result);
      push({
        method: "serverRequest/resolved",
        params: { threadId: "native-thread", requestId: 90 },
      });
      if (toolDelivery === "matched" || toolDelivery === "mismatched") {
        push({
          method: "item/completed",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            item: {
              type: "dynamicToolCall",
              id: "tool-delivery",
              tool: "rakazo__workspace_read",
              status: "completed",
              ...result,
              ...(toolDelivery === "mismatched" ? { contentItems: [] } : {}),
            },
          },
        });
      }
      if (toolDelivery === "next-tool") {
        push({
          id: 91,
          method: "item/tool/call",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            callId: "unconfirmed-next-tool",
            tool: "rakazo__workspace_read",
            arguments: { path: "workspace/another.txt" },
          },
        });
      }
      if (toolDelivery !== "silent")
        push({
          method: "turn/completed",
          params: { threadId: "native-thread", turn: { id: "native-turn", status: "completed" } },
        });
      throw new TypeError("synthetic lost HTTP acknowledgement");
    }
    let result: Record<string, unknown> = {};
    if (frame.method === "thread/start") result = { thread: { id: "native-thread" } };
    if (frame.method === "turn/start") result = { turn: { id: "native-turn" } };
    if (frame.method === "model/list" || frame.method === "skills/list") result = { data: [] };
    if (frame.method === "turn/steer" && steering?.lostPost) {
      const outcome = steering.lostPost;
      const finish = () =>
        push({
          method: "turn/completed",
          params: { threadId: "native-thread", turn: { id: "native-turn", status: "completed" } },
        });
      if (steering.terminalFirst) {
        finish();
        push({ id: 92, result: { turnId: "native-turn" } });
        push({
          id: 91,
          method: "item/tool/call",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            callId: "late-tool",
            tool: "rakazo__workspace_read",
            arguments: { path: "workspace/synthetic.txt" },
          },
        });
      }
      setTimeout(() => {
        if (outcome === "rejected") {
          push({ id: frame.id, error: { code: -32602, message: "No active turn" } });
        } else if (outcome !== "missing") {
          push({
            id: frame.id,
            result: { turnId: outcome === "accepted" ? "native-turn" : "other-turn" },
          });
        }
        if (!steering.terminalFirst) finish();
      }, 25);
      throw new TypeError("synthetic lost steering acknowledgement");
    }
    if (frame.method === "turn/steer") {
      push(
        steering?.accepted
          ? { id: frame.id, result: { turnId: "native-turn" } }
          : { id: frame.id, error: { code: -32602, message: "No active turn" } },
      );
    } else push({ id: frame.id, result });
    if (frame.method === "fs/watch") {
      const watch = z.object({ watchId: z.string(), path: z.string() }).parse(params(frame));
      push({
        method: "fs/changed",
        params: {
          watchId: watch.watchId,
          changedPaths: [`${watch.path}/valid.py`, "/home/rakazo/bots/other/private.py"],
        },
      });
    }
    if (frame.method === "turn/start" && toolDelivery) {
      push({
        id: 90,
        method: "item/tool/call",
        params: {
          threadId: "native-thread",
          turnId: "native-turn",
          callId: "tool-delivery",
          tool: "rakazo__workspace_read",
          arguments: { path: "workspace/synthetic.txt" },
        },
      });
    } else if ((frame.method === "turn/start" && !steering) || frame.method === "turn/steer") {
      push({
        method: "item/completed",
        params: {
          threadId: "native-thread",
          turnId: "native-turn",
          item: { type: "agentMessage", id: "answer", text: JSON.stringify({ message: "done" }) },
        },
      });
      push({
        method: "turn/completed",
        params: { threadId: "native-thread", turn: { id: "native-turn", status: "completed" } },
      });
    }
    if (frame.method === "turn/steer") await steering?.flushed;
  });
  const close = vi.fn(async () => {
    closed = true;
    wake?.();
  });
  return {
    send,
    close,
    push,
    messages: (async function* () {
      while (!closed) {
        if (!queue.length) {
          const waiting = deferred<void>();
          wake = waiting.resolve;
          await waiting.promise;
        }
        while (queue.length) yield queue.shift()!;
      }
    })(),
  };
}

it("keeps native correction read-only while offering only host draft and review tools", async () => {
  const session = protocolSession();
  const runtime = new CodexProtocolRuntime({
    models: ["test"],
    key: "k".repeat(32),
    baseUrl: "http://inference.invalid",
  });
  const context = {
    operationId: "correction",
    traceId: "correction",
    runId: "correction",
    botId: "a",
    userId: "u",
    spaceId: "s",
    signal: new AbortController().signal,
  };
  const events: AgentRuntimeEvent[] = [];
  for await (const event of runtime.run(
    {
      policyCorrection: true,
      runId: "correction",
      botId: "a",
      threadId: "chat",
      model: { id: "test", provider: "codex-foundry" },
      prompt: "Review a separate draft",
      instructions: "test",
      history: [],
      tools: ["write_file", "policy_workflow", "roster_rule_tasks", "shell", "roster_action"].map(
        (name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }),
      ),
      openRuntimeSession: async () => session,
    },
    context,
  ))
    events.push(event);
  const frames = session.send.mock.calls.map(([frame]) => frame);
  const thread = params(frames.find((frame) => frame.method === "thread/start"));
  expect(thread.sandbox).toBe("read-only");
  expect(
    z
      .array(z.object({ name: z.string() }))
      .parse(thread.dynamicTools)
      .map(({ name }) => name),
  ).toEqual(["rakazo__write_file", "rakazo__policy_workflow", "rakazo__roster_rule_tasks"]);
  expect(params(frames.find((frame) => frame.method === "turn/start")).sandboxPolicy).toEqual({
    type: "readOnly",
    networkAccess: false,
  });
  expect(events.at(-1)?.type).toBe("done");
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "runs Team Codex with scoped cwd and shared writes (native=%s, images=%s)",
  async (native, withImages) => {
    const session = protocolSession();
    const primary = Object.assign(new FakeSandboxProvider(), {
      openRuntimeSession: vi.fn(async () => session),
    });
    const sandbox = new ConfiguredSandbox(primary, async () => ({
      provider: "default",
      settings: null,
    }));
    const context = {
      operationId: "run",
      traceId: "run",
      runId: "run",
      botId: "a",
      userId: "u",
      spaceId: "s",
      signal: new AbortController().signal,
    };
    const computer = await primary.provision({ botId: "a", homePath: "/h" }, context);
    const workspace = {
      cwd: "/home/rakazo/bots/a",
      roots: ["/home/rakazo/bots/a", "/home/rakazo/shared"],
    };
    const control = {
      mode: "execute" as const,
      prepare: vi.fn<NonNullable<AgentRunRequest["nativeControl"]>["prepare"]>(async () => ({
        workspace,
        mode: "execute",
        action: "none",
        persistent: false,
        sessionKey: "a",
        previous: null,
      })),
      observe: vi.fn(async (_kind: string, _value: unknown) => {}),
      finish: vi.fn(async () => {}),
      tool: vi.fn(async () => ({})),
      receipt: vi.fn(async () => ({ message: "done", status: "answer_recorded" })),
    };
    const runtime = new CodexProtocolRuntime({
      models: ["test"],
      key: "k".repeat(32),
      baseUrl: "http://inference.invalid",
      modalities: withImages ? { test: ["text", "image"] } : {},
    });
    const image: NonNullable<AgentRunRequest["currentTurnImages"]>[number] = {
      name: "fixture.png",
      mimeType: "image/png",
      data: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2kAAAAASUVORK5CYII=",
        "base64",
      ),
    };
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(
      {
        runId: "run",
        botId: "a",
        threadId: "chat",
        model: { id: "test", provider: "codex-foundry" },
        workspace,
        prompt: "hello",
        instructions: "test",
        history: withImages
          ? [{ role: "user", content: "Earlier images", images: [image, image] }]
          : [],
        currentTurnImages: withImages ? Array.from({ length: 5 }, () => image) : undefined,
        tools: [],
        openRuntimeSession: sandbox.openRuntimeSession
          ? (request) => sandbox.openRuntimeSession!(computer, request, context)
          : undefined,
        ...(native ? { nativeControl: control } : {}),
      },
      context,
    ))
      events.push(event);
    const frames = session.send.mock.calls.map(([frame]) => frame);
    const input = z
      .array(z.object({ type: z.string() }))
      .parse(params(frames.find((frame) => frame.method === "turn/start")).input);
    expect(input.filter((part) => part.type === "image")).toHaveLength(withImages ? 7 : 0);
    expect(params(frames.find((frame) => frame.method === "thread/start")).cwd).toBe(workspace.cwd);
    expect(
      params(frames.find((frame) => frame.method === "thread/start")).developerInstructions,
    ).toContain(`Path contract: shell cwd is ${workspace.cwd}`);
    expect(
      params(frames.find((frame) => frame.method === "turn/start")).sandboxPolicy,
    ).toMatchObject({
      writableRoots: workspace.roots,
    });
    expect(events.at(-1)?.type).toBe("done");
    expect(primary.openRuntimeSession).toHaveBeenCalledWith(
      computer,
      expect.objectContaining({ runtime: "codex", runId: context.runId }),
      context,
    );
    if (native) {
      expect(
        frames.filter((frame) => frame.method === "fs/watch").map((frame) => params(frame).path),
      ).toEqual(workspace.roots);
      expect(params(frames.find((frame) => frame.method === "skills/list")).cwds).toEqual(
        workspace.roots,
      );
      const changed = control.observe.mock.calls
        .filter(([kind]) => kind === "files")
        .flatMap(
          ([, value]) => z.object({ changedPaths: z.array(z.string()) }).parse(value).changedPaths,
        );
      expect(changed).toEqual(["bots/a/valid.py", "shared/valid.py"]);
    }
    expect(session.close).toHaveBeenCalledOnce();
  },
);

it.each([
  { accepted: true, count: 1 },
  { accepted: false, count: 1 },
  { accepted: true, count: 17 },
  { accepted: false, count: 1001 },
  { accepted: true, count: 2, blocked: "image" },
  { accepted: true, count: 2, blocked: "oversize" },
  { accepted: true, count: 1, blocked: "requeued" },
  { accepted: true, count: 1, origin: "user" as const },
  { accepted: true, count: 1, origin: "user" as const, reply: true },
  { accepted: true, count: 1, origin: "member" as const },
  { accepted: true, count: 1, origin: "messaging" as const },
  { accepted: true, count: 1, origin: "webhook" as const },
  { accepted: true, count: 1, origin: "routine" as const },
])(
  "preserves steering order and acknowledgements (%j)",
  async ({ accepted, count, blocked, origin, reply }) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const flush = deferred<void>();
    const setup = deferred<void>();
    const session = protocolSession({ flushed: flush.promise, accepted });
    // Simulate an HTTP POST that only settles when the transport closes.
    const originalClose = session.close.getMockImplementation()!;
    session.close.mockImplementation(async () => {
      flush.resolve();
      await originalClose();
    });
    const messages = Array.from({ length: count }, (_, index) => ({
      id: `message-${index + 1}`,
      messageId: `chat-message-${index + 1}`,
      origin,
      text: index
        ? `Follow-up ${index}`
        : blocked === "oversize"
          ? "x".repeat(32001)
          : "[Alex]: Only this month",
      images:
        !index && blocked === "image"
          ? [{ name: "fixture.png", mimeType: "image/png" as const, data: Buffer.from("fixture") }]
          : undefined,
    }));
    const claimSteering = vi.fn(async () => {
      if (blocked === "requeued") throw new SteeringRequeued();
      return messages;
    });
    const originalSend = session.send.getMockImplementation()!;
    session.send.mockImplementation(async (frame) => {
      await originalSend(frame);
      if (frame.method === "turn/start") setup.resolve();
    });
    const deferSteering = vi.fn(async (_ids: string[]) => {});
    const runtime = new CodexProtocolRuntime({
      models: ["test"],
      key: "k".repeat(32),
      baseUrl: "http://inference.invalid",
    });
    const run = (async () => {
      for await (const event of runtime.run(
        {
          runId: "run",
          botId: "a",
          threadId: "chat",
          model: { id: "test", provider: "codex-foundry" },
          prompt: "hello",
          instructions: "test",
          history: [],
          promptSpeaker: "Sam",
          tools: reply ? [{ name: "message_user", description: "Reply", inputSchema: {} }] : [],
          openRuntimeSession: async () => session,
          claimSteering,
          protectSteering: async () => true,
          deferSteering,
        },
        {
          operationId: "run",
          traceId: "run",
          runId: "run",
          botId: "a",
          userId: "u",
          spaceId: "s",
          signal: controller.signal,
        },
      )) {
        if (event.type === "done") expect(session.close).not.toHaveBeenCalled();
      }
    })();
    try {
      await setup.promise;
      await vi.advanceTimersByTimeAsync(750);
      if (blocked) {
        await vi.advanceTimersByTimeAsync(1500);
        session.push({
          method: "turn/completed",
          params: { threadId: "native-thread", turn: { id: "native-turn", status: "completed" } },
        });
        await run;
        expect(claimSteering).toHaveBeenCalledOnce();
        expect(session.send.mock.calls.some(([frame]) => frame.method === "turn/steer")).toBe(
          false,
        );
        if (blocked === "requeued") expect(deferSteering).not.toHaveBeenCalled();
        else expect(deferSteering).toHaveBeenCalledExactlyOnceWith(["message-1", "message-2"]);
        return;
      }
      expect(session.close).toHaveBeenCalledOnce();
      await run;
      const expectedText =
        origin === "user"
          ? midTaskMessagePrompt("[Sam]: (Alex): Only this month", !!reply).replace(
              "message_user",
              "rakazo__message_user",
            )
          : midTaskMessageFromPrompt("(Alex): Only this month", origin);
      expect(session.send.mock.calls.filter(([frame]) => frame.method === "turn/steer")).toEqual([
        [
          expect.objectContaining({
            params: {
              threadId: "native-thread",
              expectedTurnId: "native-turn",
              input: [{ type: "text", text: expectedText }],
            },
          }),
        ],
      ]);
      const batches = deferSteering.mock.calls.map(([ids]) => ids);
      expect(batches.every((ids) => ids.length > 0 && ids.length <= 1000)).toBe(true);
      expect(batches.flat().sort()).toEqual(
        messages
          .slice(accepted ? 1 : 0)
          .map((m) => m.id)
          .sort(),
      );
    } finally {
      controller.abort();
      flush.resolve();
      vi.useRealTimers();
      await run.catch(() => {});
    }
  },
);

it("replays two mid-turn messages when the second reply arrives after completion", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const session = protocolSession({ flushed: Promise.resolve(), accepted: true });
  const started = deferred<void>();
  const original = session.send.getMockImplementation()!;
  const steers: Parameters<RuntimeSession["send"]>[0][] = [];
  session.send.mockImplementation(async (frame) => {
    if (frame.method === "turn/steer") {
      steers.push(frame);
      return; // The HTTP POST succeeds before Codex acknowledges the message.
    }
    await original(frame);
    if (frame.method === "turn/start") started.resolve();
  });
  const messages = [
    { id: "first", messageId: "chat-1", text: "Apply this only this month" },
    { id: "second", messageId: "chat-2", text: "Include a summary" },
  ];
  const claimSteering = vi.fn(async (seen: string[]) =>
    messages.filter((message) => !seen.includes(message.id)),
  );
  const deferSteering = vi.fn(async (_ids: string[]) => true);
  const runtime = new CodexProtocolRuntime({
    models: ["test"],
    key: "k".repeat(32),
    baseUrl: "http://inference.invalid",
  });
  const events: AgentRuntimeEvent[] = [];
  const run = (async () => {
    for await (const event of runtime.run(
      {
        runId: "run",
        botId: "a",
        threadId: "chat",
        model: { id: "test", provider: "codex-foundry" },
        prompt: "check the rules",
        instructions: "test",
        history: [],
        tools: [],
        openRuntimeSession: async () => session,
        claimSteering,
        protectSteering: async () => true,
        deferSteering,
      },
      {
        operationId: "run",
        traceId: "run",
        runId: "run",
        botId: "a",
        userId: "u",
        spaceId: "s",
        signal: controller.signal,
      },
    ))
      events.push(event);
  })();
  try {
    await started.promise;
    await vi.advanceTimersByTimeAsync(2250);
    expect(claimSteering).toHaveBeenCalledOnce();
    expect(steers).toHaveLength(1);
    session.push({ id: steers[0]!.id, result: { turnId: "native-turn" } });
    await vi.advanceTimersByTimeAsync(750);
    expect(claimSteering).toHaveBeenLastCalledWith(["first"]);
    expect(steers).toHaveLength(2);
    for (const [index, frame] of steers.entries()) {
      expect(params(frame)).toMatchObject({
        expectedTurnId: "native-turn",
        input: [{ type: "text", text: expect.stringContaining(messages[index]!.text) }],
      });
    }
    session.push({
      method: "turn/completed",
      params: { threadId: "native-thread", turn: { id: "native-turn", status: "completed" } },
    });
    await vi.advanceTimersByTimeAsync(25);
    expect(events.some((event) => event.type === "done")).toBe(false);
    session.push({ id: steers[1]!.id, error: { code: -32602, message: "No active turn" } });
    await run;
    expect(deferSteering).toHaveBeenCalledExactlyOnceWith(["second"]);
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(session.send.mock.calls.filter(([frame]) => frame.method === "turn/start")).toHaveLength(
      1,
    );
  } finally {
    controller.abort();
    await session.close();
    vi.useRealTimers();
    await run.catch(() => {});
  }
});

it.each([
  ["accepted", false],
  ["rejected", false],
  ["missing", false],
  ["wrong-turn", false],
  ["accepted", true],
  ["rejected", true],
  ["missing", true],
  ["wrong-turn", true],
  ["rejected", false, "not-written"],
  ["rejected", true, "interrupted"],
] as const)(
  "requires an exact steering acknowledgement after a lost HTTP reply (%s, terminal first: %s)",
  async (...[lostPost, terminalFirst, requeueFailure]) => {
    vi.useFakeTimers();
    const setup = deferred<void>();
    const session = protocolSession({
      flushed: Promise.resolve(),
      accepted: true,
      lostPost,
      terminalFirst,
    });
    const original = session.send.getMockImplementation()!;
    const ordering: string[] = [];
    const protectSteering = vi.fn(async (_id: string) => {
      ordering.push("persist");
      return true;
    });
    session.send.mockImplementation(async (frame) => {
      if (frame.method === "turn/steer") ordering.push("post");
      await original(frame);
      if (frame.method === "turn/start") setup.resolve();
    });
    const deferSteering = vi.fn(async (_ids: string[]) => {
      if (requeueFailure === "interrupted") throw new Error("private database detail");
      return !requeueFailure;
    });
    const executeTool = vi.fn(async () => ({ content: "must not run" }));
    const controller = new AbortController();
    const runtime = new CodexProtocolRuntime({
      models: ["test"],
      key: "k".repeat(32),
      baseUrl: "http://inference.invalid",
    });
    const events: AgentRuntimeEvent[] = [];
    const run = (async () => {
      for await (const event of runtime.run(
        {
          runId: "run",
          botId: "a",
          threadId: "chat",
          model: { id: "test", provider: "codex-foundry" },
          prompt: "hello",
          instructions: "test",
          history: [],
          tools: [],
          openRuntimeSession: async () => session,
          claimSteering: async () => [
            { id: "message-1", messageId: "chat-message-1", text: "Only this month" },
          ],
          protectSteering,
          deferSteering,
          executeTool,
        },
        {
          operationId: "run",
          traceId: "run",
          runId: "run",
          botId: "a",
          userId: "u",
          spaceId: "s",
          signal: controller.signal,
        },
      ))
        events.push(event);
    })().catch((error: unknown) => error);
    try {
      await setup.promise;
      await vi.advanceTimersByTimeAsync(800);
      if (lostPost === "missing") {
        expect(session.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(session.close).toHaveBeenCalledTimes(1);
      }
      const result = await run;
      if (requeueFailure) {
        expect(result).toMatchObject({
          message: expect.stringContaining("ROST_STEERING_REQUEUE_UNKNOWN"),
        });
        expect(events.some((event) => event.type === "done")).toBe(false);
      } else if (lostPost === "accepted" || lostPost === "rejected") {
        expect(result).toBeUndefined();
        expect(events.at(-1)?.type).toBe("done");
      } else {
        expect(result).toMatchObject({
          message: expect.stringContaining("ROST_STEERING_DELIVERY_UNKNOWN"),
        });
        expect(events.some((event) => event.type === "done")).toBe(false);
      }
      expect(protectSteering).toHaveBeenCalledExactlyOnceWith("message-1");
      expect(ordering).toEqual(["persist", "post"]);
      expect(executeTool).not.toHaveBeenCalled();
      expect(session.send.mock.calls.some(([frame]) => frame.id === 91)).toBe(false);
      expect(
        session.send.mock.calls.filter(([frame]) => frame.method === "turn/steer"),
      ).toHaveLength(1);
      if (lostPost === "rejected")
        expect(deferSteering).toHaveBeenCalledExactlyOnceWith(["message-1"]);
      else expect(deferSteering).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      vi.useRealTimers();
      await run;
    }
  },
);

it.each(["matched", "mismatched", "cleanup-only", "silent", "next-tool"] as const)(
  "does not replay a completed tool after an ambiguous POST (%s)",
  async (delivery) => {
    const session = protocolSession(undefined, delivery);
    const signal = new AbortController();
    const executeTool = vi.fn(async () => ({ content: "synthetic completed result" }));
    const runtime = new CodexProtocolRuntime({
      models: ["test"],
      key: "k".repeat(32),
      baseUrl: "http://inference.invalid",
    });
    const events: AgentRuntimeEvent[] = [];
    vi.useFakeTimers();
    const run = (async () => {
      for await (const event of runtime.run(
        {
          runId: "run",
          botId: "a",
          threadId: "chat",
          model: { id: "test", provider: "codex-foundry" },
          prompt: "hello",
          instructions: "test",
          history: [],
          tools: [{ name: "workspace_read", description: "Read", inputSchema: {} }],
          executeTool,
          openRuntimeSession: async () => session,
        },
        {
          operationId: "run",
          traceId: "run",
          runId: "run",
          botId: "a",
          userId: "u",
          spaceId: "s",
          signal: signal.signal,
        },
      ))
        events.push(event);
    })().catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(11000);
      if (delivery === "matched") {
        expect(await run).toBeUndefined();
        expect(events.at(-1)?.type).toBe("done");
      } else {
        expect(await run).toMatchObject({
          message: expect.stringContaining("ROST_TOOL_DELIVERY_UNKNOWN"),
        });
        expect(events.some((event) => event.type === "done")).toBe(false);
      }
      expect(executeTool).toHaveBeenCalledOnce();
      expect(session.send.mock.calls.filter(([frame]) => frame.id === 90)).toHaveLength(1);
      expect(session.send.mock.calls.some(([frame]) => frame.id === 91)).toBe(false);
      expect(session.close).toHaveBeenCalledOnce();
    } finally {
      signal.abort();
      vi.useRealTimers();
      await run;
    }
  },
);

it.each(["posting", "reconciling"] as const)(
  "does not claim steering while %s a tool result, and resumes after acknowledgement",
  async (phase) => {
    vi.useFakeTimers();
    const unblock = deferred<void>();
    const session = protocolSession(undefined, "silent");
    const original = session.send.getMockImplementation()!;
    session.send.mockImplementation(async (frame) => {
      if (frame.id === 90 && phase === "posting") await unblock.promise;
      await original(frame);
    });
    const claimSteering = vi.fn(async () => [
      { id: "message-1", messageId: "chat-message-1", text: "Only this month" },
    ]);
    const protectSteering = vi.fn(async () => true);
    const controller = new AbortController();
    const executeTool = vi.fn(async () => ({ content: "fixture result" }));
    const runtime = new CodexProtocolRuntime({
      models: ["test"],
      key: "k".repeat(32),
      baseUrl: "http://inference.invalid",
    });
    const run = (async () => {
      for await (const _ of runtime.run(
        {
          runId: "run",
          botId: "a",
          threadId: "chat",
          model: { id: "test", provider: "codex-foundry" },
          prompt: "fixture",
          instructions: "test",
          history: [],
          tools: [{ name: "workspace_read", description: "Read", inputSchema: {} }],
          executeTool,
          openRuntimeSession: async () => session,
          claimSteering,
          protectSteering,
          deferSteering: async () => {},
        },
        {
          operationId: "run",
          traceId: "run",
          runId: "run",
          botId: "a",
          userId: "u",
          spaceId: "s",
          signal: controller.signal,
        },
      )) {
        /* Consume events so the tool result is sent. */
      }
    })().catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(800);
      expect(executeTool).toHaveBeenCalledOnce();
      expect(session.send.mock.calls.filter(([frame]) => frame.id === 90)).toHaveLength(1);
      expect(claimSteering).not.toHaveBeenCalled();
      expect(protectSteering).not.toHaveBeenCalled();
      expect(session.send.mock.calls.some(([frame]) => frame.method === "turn/steer")).toBe(false);
      unblock.resolve();
      await vi.advanceTimersByTimeAsync(0);
      const posted = session.send.mock.calls.find(([frame]) => frame.id === 90)?.[0];
      const result = z
        .object({ success: z.boolean(), contentItems: z.array(z.unknown()) })
        .parse(posted?.result);
      session.push({
        method: "item/completed",
        params: {
          threadId: "native-thread",
          turnId: "native-turn",
          item: {
            type: "dynamicToolCall",
            id: "tool-delivery",
            tool: "rakazo__workspace_read",
            status: "completed",
            ...result,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(800);
      expect(claimSteering).toHaveBeenCalledOnce();
      expect(protectSteering).toHaveBeenCalledExactlyOnceWith("message-1");
      expect(
        session.send.mock.calls.filter(([frame]) => frame.method === "turn/steer"),
      ).toHaveLength(1);
      expect(await run).toBeUndefined();
    } finally {
      controller.abort();
      unblock.resolve();
      await run;
      vi.useRealTimers();
    }
  },
);

it("normalizes only authorized Team paths while preserving dedicated aliases", () => {
  const workspace = {
    cwd: "/home/rakazo/bots/a",
    roots: ["/home/rakazo/bots/a", "/home/rakazo/shared"],
  };
  expect(
    canonicalToolPaths(
      "rule_priorities",
      {
        policy: "/home/rakazo/bots/a/case/policy.rost",
        workingDirectory: "shared",
      },
      workspace,
    ),
  ).toEqual({ args: { policy: "bots/a/case/policy.rost", workingDirectory: "shared" } });
  expect(canonicalToolPaths("workspace_read", { path: "shared/input.csv" }, workspace)).toEqual({
    args: { path: "shared/input.csv" },
  });
  for (const [raw, canonical] of [
    ["case/job", "case/job"],
    ["/home/rakazo/shared/case/job", "shared/case/job"],
  ]) {
    expect(canonicalToolPaths("schedule_create", { rostJobOut: raw }, workspace)).toEqual({
      args: { rostJobOut: canonical },
    });
  }
  for (const wrong of [
    "bots/other/case/job",
    "/home/rakazo/bots/ab/case/job",
    "shared/../job",
    "shared",
  ]) {
    expect(canonicalToolPaths("schedule_create", { rostJobOut: wrong }, workspace)).toMatchObject({
      error: { code: "ROST_TOOL_PATH", toolExecuted: false },
    });
  }
  expect(
    canonicalToolPaths("schedule_create", { rostJobOut: "/home/rakazo/workspace/case/job" }),
  ).toEqual({ args: { rostJobOut: "case/job" } });
});

it("keeps native diff evidence within the server's allowed Team roots", () => {
  const diff = (path: string) => `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
  expect(safeNativeDiff(diff("bots/a/model.py"), ["bots/a", "shared"]).redacted).toBe(false);
  expect(safeNativeDiff(diff("shared/model.py"), ["bots/a", "shared"]).redacted).toBe(false);
  expect(safeNativeDiff(diff("bots/other/model.py"), ["bots/a", "shared"]).redacted).toBe(true);
  expect(safeNativeDiff(diff("workspace/model.py")).redacted).toBe(false);
});
