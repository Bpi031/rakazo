import type {
  AgentRunRequest,
  AgentRuntimeEvent,
  NativeSessionPreparation,
  RuntimeSession,
} from "@rakazo/adapter-kit";
import { formTools, QuestionForm, QuestionFormInput } from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { approvalPausedToolResult, terminatingToolResult } from "./approvals/approval-effect.js";
import { CodexProtocolRuntime } from "./codex-protocol.mjs";
import { validateCodexQuestion } from "./codex-question-validation.js";
import { managedModelPhase } from "./codex-transport.mjs";
import {
  contactScenarios,
  contactToolFixture,
} from "./contact-list/contact-connector.test-support.js";
import {
  NativeAttemptLostError,
  NativeFileObservationRejected,
  NativeSessionBusyError,
} from "./native-control.js";

const valid = () => ({
  question: "Review these decisions",
  form: {
    schema: "rakazo/question-form/v1",
    fields: [
      { id: "first", label: "First decision", type: "choice", options: ["Keep", "Change"] },
      { id: "second", label: "Second decision", type: "text" },
      { id: "third", label: "Third decision", type: "number", min: 0, max: 2 },
    ] satisfies [unknown, unknown, unknown],
  },
});
const tooLong = () => {
  const args = valid();
  args.form.fields[1].label = "PRIVATE-SOURCE-".repeat(20);
  args.form.fields[2].label = "x".repeat(201);
  return args;
};

type PlainQuestion = ReturnType<typeof valid>;
const protocolReply = z.object({
  success: z.boolean(),
  contentItems: z.array(z.object({ text: z.string() })),
});
const questionNotice = z.object({
  code: z.string(),
  issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])) })),
});

function scenario(
  calls: (PlainQuestion | { native: unknown[] })[],
  validator: typeof validateCodexQuestion | null = validateCodexQuestion,
  replyError?: unknown,
  nativeFrames: Record<string, unknown>[] = [],
  compactFrames?: Record<string, unknown>[],
  imageModel = false,
) {
  const sent: Record<string, unknown>[] = [];
  const queue: Record<string, unknown>[] = [];
  const finished: { completed?: boolean; paused?: boolean }[] = [];
  const writes: Extract<AgentRuntimeEvent, { type: "usage" }>[] = [];
  let closed = 0;
  let compactAck: unknown;
  let deliveredCompactAck = false;
  const session: RuntimeSession = {
    close: async () => {
      closed++;
    },
    send: async (m) => {
      sent.push(m);
      if (!m.method) {
        expect(closed).toBe(0);
        return;
      }
      let result: Record<string, unknown> = {};
      if (m.method === "model/list")
        result = {
          data: [{ id: "fixture", inputModalities: imageModel ? ["text", "image"] : ["text"] }],
        };
      if (m.method === "skills/list") result = { data: [{ skills: [] }] };
      if (m.method === "configRequirements/read") result = { requirements: null };
      if (m.method === "thread/start") result = { thread: { id: "t" } };
      if (m.method === "thread/compact/start" && compactFrames) {
        compactAck = m.id;
        queue.push(...compactFrames, { id: m.id, result: {} });
        return;
      }
      if (m.method === "turn/start") result = { turn: { id: "v" } };
      if (m.method === "turn/start" && compactFrames) expect(deliveredCompactAck).toBe(true);
      queue.push({ id: m.id, result });
      if (m.method === "turn/start")
        queue.push(
          {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "t",
              turnId: "v",
              tokenUsage: {
                total: {
                  inputTokens: 200,
                  cachedInputTokens: 50,
                  outputTokens: 30,
                  totalTokens: 230,
                },
              },
            },
          },
          ...calls.map((call, i) => ({
            id: 100 + i,
            method: "native" in call ? "item/tool/requestUserInput" : "item/tool/call",
            params: {
              threadId: "t",
              turnId: "v",
              callId: `q${i}`,
              tool: "rakazo__ask_form",
              ...("native" in call ? { questions: call.native } : { arguments: call }),
            },
          })),
          ...nativeFrames,
          ...(replyError
            ? [
                {
                  method: "turn/completed",
                  params: {
                    threadId: "t",
                    turn: { id: "v", status: "failed", error: replyError },
                  },
                },
              ]
            : []),
        );
    },
    messages: {
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 100 && queue.length; i++) {
          const message = queue.shift()!;
          if (compactAck !== undefined && message.id === compactAck) deliveredCompactAck = true;
          yield message;
        }
      },
    },
  };
  const request = {
    runId: "r",
    botId: "b",
    threadId: "host",
    model: { id: "fixture", provider: "codex-foundry" },
    history: [],
    prompt: "Ask for a decision",
    instructions: "",
    tools: [
      ...formTools,
      { name: "write_fixture", description: "Write a fixture", inputSchema: { type: "object" } },
    ],
    openRuntimeSession: async () => session,
    executeTool: async (): Promise<unknown> => {
      throw new Error("No effects may be executed");
    },
    onUsage: async (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => {
      writes.push(event);
    },
    nativeControl: {
      mode: "execute",
      prepare: async (): Promise<NativeSessionPreparation> => ({
        mode: "execute",
        action: compactFrames ? "compact" : "none",
        sessionKey: "a".repeat(64),
        previous: null,
        persistent: true,
      }),
      observe: async () => {},
      finish: async (v: { completed?: boolean; paused?: boolean }) => {
        finished.push(v);
      },
      receipt: async (): Promise<{ message: string; status: string }> => {
        throw new Error("No receipts expected");
      },
      tool: async (): Promise<unknown> => {
        throw new Error("No native tools expected");
      },
    },
  } satisfies AgentRunRequest;
  const runtime = new CodexProtocolRuntime({
    baseUrl: "https://provider.test",
    models: ["fixture"],
    key: "x".repeat(64),
    validateQuestion: validator ?? undefined,
    ...(imageModel ? { modalities: { fixture: ["text", "image"] } } : {}),
  });
  const events: AgentRuntimeEvent[] = [];
  const frames = (signal?: AbortSignal) =>
    runtime.run(request, {
      spaceId: "s",
      userId: "u",
      botId: "b",
      runId: "r",
      signal,
    });
  const run = async (signal?: AbortSignal) => {
    for await (const e of frames(signal)) {
      if (e.type === "ask") {
        expect(closed).toBe(1);
        expect(writes).toHaveLength(1);
      }
      events.push(e);
    }
  };
  return {
    run,
    frames,
    events,
    sent,
    writes,
    finished,
    request,
    runtime,
    session,
    inject: (...messages: Record<string, unknown>[]) => queue.push(...messages),
  };
}

describe("manual compaction", () => {
  const compactStart = {
    method: "turn/started",
    params: { threadId: "t", turn: { id: "compact" } },
  };
  const complete = (id: string) => ({
    method: "turn/completed",
    params: { threadId: "t", turn: { id, status: "completed" } },
  });

  it("does not treat another turn's terminal event as successful compaction", async () => {
    const f = scenario([], null, undefined, [], [compactStart, complete("old-turn")]);
    const retire = vi.fn();
    f.session.retireManagedModelStatus = retire;
    await expect(f.run()).rejects.toThrow("Codex turn identity is missing or changed");
    expect(retire).not.toHaveBeenCalled();
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(0);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it("waits for both the RPC acknowledgement and the bound compaction completion", async () => {
    const f = scenario(
      [],
      null,
      undefined,
      [
        {
          method: "item/completed",
          params: {
            threadId: "t",
            turnId: "v",
            item: { id: "answer", type: "agentMessage", text: "{}" },
          },
        },
        complete("v"),
      ],
      [compactStart, complete("compact")],
    );
    const retire = vi.fn();
    f.session.retireManagedModelStatus = retire;
    const send = f.session.send;
    f.session.send = async (frame) => {
      if (frame.method === "turn/start") expect(retire).toHaveBeenCalledOnce();
      return send(frame);
    };
    f.request.nativeControl.receipt = async () => ({ message: "Finished", status: "complete" });
    await f.run();
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it("ignores retired compaction notifications before and after the next turn is bound", async () => {
    const f = scenario(
      [],
      null,
      undefined,
      [
        {
          method: "item/agentMessage/delta",
          params: { threadId: "t", turnId: "compact", itemId: "old", delta: "Retired output" },
        },
        {
          method: "item/completed",
          params: {
            threadId: "t",
            turnId: "v",
            item: { id: "answer", type: "agentMessage", text: "{}" },
          },
        },
        complete("v"),
      ],
      [compactStart, complete("compact")],
    );
    const originalSend = f.session.send.bind(f.session);
    f.session.send = async (message) => {
      if (message.method === "turn/start") f.inject(compactStart, complete("compact"));
      await originalSend(message);
    };
    f.request.nativeControl.receipt = async () => ({ message: "Finished", status: "complete" });
    await f.run();
    expect(f.events.filter((event) => event.type === "text")).toEqual([
      { type: "text", text: "Finished" },
    ]);
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it("rejects an interactive request from the retired compaction turn", async () => {
    const f = scenario(
      [],
      validateCodexQuestion,
      undefined,
      [
        {
          id: 112,
          method: "item/tool/call",
          params: {
            threadId: "t",
            turnId: "compact",
            tool: "rakazo__write_fixture",
            callId: "late",
            arguments: {},
          },
        },
      ],
      [compactStart, complete("compact")],
    );
    const execute = vi.spyOn(f.request, "executeTool");
    await expect(f.run()).rejects.toThrow("Cross-turn Codex event");
    expect(execute).not.toHaveBeenCalled();
    expect(f.events.some((event) => event.type === "done" || event.type === "ask")).toBe(false);
  });

  it("does not dispatch tools from the maintenance turn", async () => {
    const f = scenario(
      [],
      null,
      undefined,
      [],
      [
        compactStart,
        {
          id: 102,
          method: "item/tool/call",
          params: {
            threadId: "t",
            turnId: "compact",
            callId: "fixture",
            tool: "rakazo__write_fixture",
            arguments: {},
          },
        },
      ],
    );
    const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue({ ok: true });
    await expect(f.run()).rejects.toThrow("Codex requested a tool during context compaction");
    expect(execute).not.toHaveBeenCalled();
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(0);
  });
});

describe("native session lifecycle", () => {
  it.each([
    ["workspace/inputs/uploads/ward.xlsx", /Excel workbook.*switch to Execute/i],
    ["workspace/policy.rost", /inspect exact path and finite limits/i],
  ])("gives a useful Plan read rejection for %s without leaking details", async (path, hint) => {
    const f = scenario([], null, undefined, [
      {
        id: 101,
        method: "item/tool/call",
        params: {
          threadId: "t",
          turnId: "v",
          callId: "read-file",
          tool: "rakazo__workspace_read",
          arguments: { path },
        },
      },
    ]);
    f.request.tools.push({
      name: "workspace_read",
      description: "Read text",
      inputSchema: { type: "object" },
    });
    const prepare = f.request.nativeControl.prepare;
    f.request.nativeControl.prepare = async () => ({ ...(await prepare()), mode: "plan" });
    const read = vi
      .spyOn(f.request.nativeControl, "tool")
      .mockRejectedValue(new NativeFileObservationRejected());
    const execute = vi.spyOn(f.request, "executeTool");
    await expect(f.run()).rejects.toThrow("Codex stream ended without a terminal event");
    const result = protocolReply.parse(f.sent.find((event) => event.id === 101)?.result);
    expect(result.success).toBe(false);
    expect(result.contentItems[0]?.text).toMatch(hint);
    expect(result.contentItems[0]?.text).not.toContain(path);
    expect(read).toHaveBeenCalledWith("workspace_read", { path });
    expect(execute).not.toHaveBeenCalled();
  });

  it("starts Plan with only allowed tools and ignores an unusable write-tool schema", async () => {
    const f = scenario([], null, undefined, [
      {
        id: 101,
        method: "item/tool/call",
        params: {
          threadId: "t",
          turnId: "v",
          callId: "denied-write",
          tool: "rakazo__write_fixture",
          arguments: {},
        },
      },
      {
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "v",
          item: { type: "agentMessage", id: "answer", text: "{}" },
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "v", status: "completed" } },
      },
    ]);
    f.request.tools.push({
      name: "workspace_list",
      description: "Read the private folder",
      inputSchema: { type: "object" },
    });
    f.request.tools.push({
      name: "unsupported_write",
      description: "Excluded from Plan",
      inputSchema: { type: "array" },
    });
    const prepare = f.request.nativeControl.prepare;
    f.request.nativeControl.prepare = async () => ({ ...(await prepare()), mode: "plan" });
    f.request.nativeControl.receipt = async () => ({
      message: "Plan finished",
      status: "complete",
    });
    const execute = vi.spyOn(f.request, "executeTool");
    await f.run();
    expect(f.sent.find((event) => event.method === "thread/start")).toMatchObject({
      params: {
        sandbox: "read-only",
        dynamicTools: [
          expect.objectContaining({ name: "rakazo__ask_form" }),
          expect.objectContaining({ name: "rakazo__workspace_list" }),
        ],
      },
    });
    expect(f.sent.find((event) => event.id === 101)?.result).toMatchObject({ success: false });
    expect(execute).not.toHaveBeenCalled();
    expect(f.events.some((event) => event.type === "tool")).toBe(false);
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it.each([
    {
      method: "thread/resume",
      error: { code: -32600, data: { type: "modelProviderMismatch", provider: "PRIVATE_ROUTE" } },
      code: "ROST_NATIVE_PROVIDER_MISMATCH",
    },
    {
      method: "thread/resume",
      error: {
        code: -32600,
        message: "failed to load configuration: Model provider `PRIVATE_ROUTE` not found",
      },
      code: "ROST_NATIVE_PROVIDER_MISMATCH",
    },
    {
      method: "turn/start",
      error: { code: -32600, data: { reason: "serverShuttingDown", details: "PRIVATE_ROUTE" } },
      code: "ROST_RUNTIME_RESTARTING",
    },
  ])(
    "reports $code without replaying or relabelling the saved session",
    async ({ method, error, code }) => {
      const f = scenario([]);
      if (method === "thread/resume") {
        const prepare = f.request.nativeControl.prepare;
        f.request.nativeControl.prepare = async () => ({
          ...(await prepare()),
          previous: { threadId: "parent", turnId: "old-turn" },
        });
      }
      const send = f.session.send;
      vi.spyOn(f.session, "send").mockImplementation(async (m) => {
        if (m.method === method) {
          f.sent.push(m);
          f.inject({ id: m.id, error });
        } else await send(m);
      });
      const attempt = f.run();
      await expect(attempt).rejects.toThrow(new RegExp(`^${code}:`));
      await expect(attempt).rejects.not.toThrow("PRIVATE_ROUTE");
      expect(f.sent.filter((e) => e.method === method)).toHaveLength(1);
      expect(f.sent.filter((e) => e.method === "thread/start")).toHaveLength(
        method === "thread/resume" ? 0 : 1,
      );
      expect(f.events.some((e) => e.type === "done" || e.type === "tool")).toBe(false);
      expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
    },
  );

  function reviewScenario(events: Record<string, unknown>[], reviewThreadId = "t") {
    const f = scenario([]);
    const send = f.session.send;
    vi.spyOn(f.session, "send").mockImplementation(async (message) => {
      if (message.method === "review/start") {
        f.sent.push(message);
        f.inject({ id: message.id, result: { reviewThreadId, turn: { id: "review" } } }, ...events);
      } else await send(message);
    });
    vi.spyOn(f.request.nativeControl, "prepare").mockResolvedValue({
      mode: "execute",
      action: "review",
      sessionKey: "a".repeat(64),
      previous: null,
      persistent: false,
    });
    vi.spyOn(f.request.nativeControl, "tool").mockResolvedValue({ files: [] });
    return f;
  }

  const reviewItem = (type: string, review: string) => ({
    method: "item/completed",
    params: { threadId: "t", turnId: "review", item: { type, id: type, review } },
  });
  const reviewEntered = reviewItem("enteredReviewMode", "Current changes");
  const reviewExited = reviewItem("exitedReviewMode", "Read-only findings");
  const reviewAuxiliaryStart = {
    method: "turn/started",
    params: { threadId: "t", turn: { id: "review-aux", status: "inProgress", items: [] } },
  };
  const reviewDone = {
    method: "turn/completed",
    params: { threadId: "t", turn: { id: "review", status: "completed" } },
  };

  it("follows the pinned inline-review sequence without rebinding to the auxiliary start", async () => {
    const f = reviewScenario([reviewEntered, reviewAuxiliaryStart, reviewExited, reviewDone]);
    const observe = vi.spyOn(f.request.nativeControl, "observe");
    await f.run();
    expect(f.events.slice(-2)).toEqual([
      { type: "text", text: "Read-only findings" },
      { type: "done" },
    ]);
    expect(observe).toHaveBeenCalledWith("review", {
      text: "Read-only findings",
      policyApprovalGranted: false,
    });
    expect(f.finished).toEqual([expect.objectContaining({ completed: true, turnId: "review" })]);
    expect(f.sent.filter((event) => event.method === "review/start")).toHaveLength(1);
    expect(f.sent.some((event) => event.method === "turn/start")).toBe(false);
  });

  it("continues a read-only review with remaining files and labels incomplete evidence", async () => {
    const f = reviewScenario([reviewEntered, reviewAuxiliaryStart, reviewExited, reviewDone]);
    vi.mocked(f.request.nativeControl.tool)
      .mockResolvedValueOnce({
        files: [{ path: "workspace/missing.cnl" }, { path: "workspace/policy.rost" }],
      })
      .mockRejectedValueOnce(new NativeFileObservationRejected())
      .mockResolvedValueOnce({ path: "workspace/policy.rost", text: "fixture baseline" });
    await f.run();
    const review = JSON.stringify(f.sent.find((event) => event.method === "review/start"));
    expect(review).toContain("fixture baseline");
    expect(review).not.toContain("workspace/missing.cnl");
    expect(f.events.at(-2)).toEqual({
      type: "text",
      text: expect.stringMatching(/partial review.*source files/is),
    });
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it("does not open a partial review if file capture loses its native lease", async () => {
    const f = reviewScenario([]);
    vi.mocked(f.request.nativeControl.tool)
      .mockResolvedValueOnce({ files: [{ path: "workspace/policy.rost" }] })
      .mockRejectedValueOnce(new NativeAttemptLostError());
    await expect(f.run()).rejects.toBeInstanceOf(NativeAttemptLostError);
    expect(f.sent.some((event) => event.method === "review/start")).toBe(false);
  });

  it("omits a capture over the review limit without dropping smaller files", async () => {
    const f = reviewScenario([reviewEntered, reviewExited, reviewDone]);
    vi.mocked(f.request.nativeControl.tool)
      .mockResolvedValueOnce({
        files: [{ path: "workspace/large.cnl" }, { path: "workspace/policy.rost" }],
      })
      .mockResolvedValueOnce({ path: "workspace/large.cnl", text: "x".repeat(64000) })
      .mockResolvedValueOnce({ path: "workspace/policy.rost", text: "fixture baseline" });
    await f.run();
    const review = JSON.stringify(f.sent.find((event) => event.method === "review/start"));
    expect(review).toContain("fixture baseline");
    expect(review).not.toContain("workspace/large.cnl");
    expect(f.events.at(-2)).toMatchObject({
      type: "text",
      text: expect.stringContaining("Partial review:"),
    });
  });

  it("does not tolerate an unrelated start before the inline review enters review mode", async () => {
    const f = reviewScenario([reviewAuxiliaryStart, reviewEntered, reviewExited, reviewDone]);
    await expect(f.run()).rejects.toThrow("Unsolicited Codex turn");
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it("never accepts a dynamic tool using the auxiliary review turn ID", async () => {
    const f = reviewScenario([
      reviewEntered,
      reviewAuxiliaryStart,
      {
        id: 101,
        method: "item/tool/call",
        params: {
          threadId: "t",
          turnId: "review-aux",
          callId: "foreign",
          tool: "rakazo__write_fixture",
          arguments: {},
        },
      },
    ]);
    const execute = vi.spyOn(f.request, "executeTool");
    await expect(f.run()).rejects.toThrow("Cross-turn Codex event");
    expect(execute).not.toHaveBeenCalled();
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it("does not publish provisional findings without the completed review item", async () => {
    const f = reviewScenario([
      reviewEntered,
      reviewAuxiliaryStart,
      { ...reviewExited, method: "item/started" },
      reviewDone,
    ]);
    const observe = vi.spyOn(f.request.nativeControl, "observe");
    await expect(f.run()).rejects.toThrow("Codex review ended without a final review item");
    expect(observe).not.toHaveBeenCalledWith("review", expect.anything());
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it("rejects a review acknowledgement on another thread", async () => {
    const f = reviewScenario([reviewEntered, reviewExited, reviewDone], "other-thread");
    await expect(f.run()).rejects.toThrow("Codex review identity is missing or changed");
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  function forkScenario(resultThread: { id: string; forkedFromId?: string | null }) {
    const f = scenario([], null, undefined, [
      {
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "v",
          item: { type: "agentMessage", id: "answer", text: "{}" },
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "v", status: "completed" } },
      },
    ]);
    const send = f.session.send;
    vi.spyOn(f.session, "send").mockImplementation(async (message) => {
      if (message.method === "thread/resume" || message.method === "thread/fork") {
        f.sent.push(message);
        f.inject({
          id: message.id,
          result: { thread: message.method === "thread/resume" ? { id: "parent" } : resultThread },
        });
      } else await send(message);
    });
    vi.spyOn(f.request.nativeControl, "prepare").mockResolvedValue({
      mode: "execute",
      action: "fork",
      sessionKey: "a".repeat(64),
      previous: { threadId: "parent", turnId: "old-turn" },
      persistent: true,
    });
    f.request.nativeControl.receipt = async () => ({
      message: "Fork finished",
      status: "complete",
    });
    return f;
  }

  it.each([
    { id: "parent", forkedFromId: "parent" },
    { id: "t", forkedFromId: "unrelated" },
    { id: "" },
  ])("refuses a fork response with invalid identity: %j", async (thread) => {
    const f = forkScenario(thread);
    await expect(f.run()).rejects.toThrow("Codex fork identity is missing or changed");
    expect(f.sent.filter((event) => event.method === "thread/fork")).toHaveLength(1);
    expect(f.sent.some((event) => event.method === "turn/start")).toBe(false);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it.each(["parent", null])(
    "runs a distinct read-only fork with lineage %s",
    async (forkedFromId) => {
      const f = forkScenario({ id: "t", forkedFromId });
      await f.run();
      expect(f.sent.find((event) => event.method === "thread/fork")).toMatchObject({
        params: { threadId: "parent", lastTurnId: "old-turn", sandbox: "read-only" },
      });
      expect(f.sent.find((event) => event.method === "turn/start")).toMatchObject({
        params: { threadId: "t", sandboxPolicy: { type: "readOnly", networkAccess: false } },
      });
      expect(f.events.at(-1)).toEqual({ type: "done" });
    },
  );

  it("finalizes owned state when the computer fails to open before the turn", async () => {
    const f = scenario([]);
    vi.spyOn(f.request, "openRuntimeSession").mockRejectedValue(new Error("Computer unavailable"));
    await expect(f.run()).rejects.toThrow("Computer unavailable");
    expect(f.sent).toEqual([]);
    expect(f.writes).toEqual([]);
    expect(f.finished).toEqual([{ completed: false, paused: false }]);
  });

  it.each(["signal", "runtime"])(
    "does not open a session after %s cancellation during setup",
    async (method) => {
      const f = scenario([]);
      const entered = deferred<void>();
      const release = deferred<void>();
      const prepare = f.request.nativeControl.prepare;
      vi.spyOn(f.request.nativeControl, "prepare").mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return prepare();
      });
      const open = vi.spyOn(f.request, "openRuntimeSession");
      const controller = new AbortController();
      const attempt = f.run(controller.signal);
      await entered.promise;
      if (method === "signal") controller.abort();
      else await f.runtime.abort(f.request.runId);
      release.resolve();
      await attempt;
      expect(open).not.toHaveBeenCalled();
      expect(f.finished).toEqual([{ completed: false, paused: false }]);
      expect(f.events).toEqual([]);
    },
  );

  it("records usage from an earlier model response before a terminal failure, once", async () => {
    const f = scenario([], null, { message: "INFERENCE_OUTPUT_LIMIT" });
    await expect(f.run()).rejects.toThrow("ROST_MODEL_OUTPUT_LIMIT:");
    expect(f.writes).toEqual([expect.objectContaining({ totalTokens: 230 })]);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
  });

  it("does not dispatch a tool after cancellation during its running notification", async () => {
    const f = scenario([], null, undefined, [
      {
        id: 101,
        method: "item/tool/call",
        params: {
          threadId: "t",
          turnId: "v",
          callId: "write-once",
          tool: "rakazo__write_fixture",
          arguments: {},
        },
      },
    ]);
    const execute = vi.spyOn(f.request, "executeTool");
    const close = vi.spyOn(f.session, "close");
    const iterator = f.frames()[Symbol.asyncIterator]();
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error("Tool activity was not reached");
      if (next.value.type === "status" && next.value.value.activity?.status === "running") break;
    }
    await f.runtime.abort(f.request.runId);
    expect((await iterator.next()).done).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it.each(["before receipt verification", "during receipt verification"])(
    "does not publish a native completion after cancellation %s",
    async (when) => {
      const f = scenario([], null, undefined, [
        {
          method: "item/completed",
          params: {
            threadId: "t",
            turnId: "v",
            item: { type: "agentMessage", id: "answer", text: "{}" },
          },
        },
        {
          method: "turn/completed",
          params: { threadId: "t", turn: { id: "v", status: "completed" } },
        },
      ]);
      const entered = deferred<void>();
      const release = deferred<void>();
      const before = when.startsWith("before");
      const receipt = vi.spyOn(f.request.nativeControl, "receipt").mockImplementation(async () => {
        entered.resolve();
        if (!before) await release.promise;
        return { message: "Verified", status: "complete" };
      });
      const iterator = f.frames()[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done) throw new Error("Usage event was not reached");
          if (next.value.type === "usage") break;
        }
        const next = before ? undefined : iterator.next();
        if (next) await entered.promise;
        await f.runtime.abort(f.request.runId);
        release.resolve();
        expect((await (next ?? iterator.next())).done).toBe(true);
        expect(receipt).toHaveBeenCalledTimes(before ? 0 : 1);
        expect(f.writes).toHaveLength(1);
        expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
      } finally {
        release.resolve();
        await iterator.return?.();
      }
    },
  );

  it("closes a quiet session when the consumer returns with a pending read", async () => {
    const f = scenario([]);
    const polling = deferred<void>();
    const released = deferred<void>();
    f.session.messages = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            polling.resolve();
            await released.promise;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const close = vi.spyOn(f.session, "close").mockImplementation(async () => released.resolve());
    const iterator = f.frames()[Symbol.asyncIterator]();
    const next = iterator.next();
    await polling.promise;
    const stopped = iterator.return?.();
    expect((await next).done).toBe(true);
    await stopped;
    expect(close).toHaveBeenCalledOnce();
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });
});

describe("tool result control", () => {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFioAAAAASUVORK5CYII=";
  const tool = {
    id: 101,
    method: "item/tool/call",
    params: {
      threadId: "t",
      turnId: "v",
      callId: "one",
      tool: "rakazo__write_fixture",
      arguments: {},
    },
  };
  const final = [
    {
      method: "item/completed",
      params: {
        threadId: "t",
        turnId: "v",
        item: { id: "answer", type: "agentMessage", text: "{}" },
      },
    },
    { method: "turn/completed", params: { threadId: "t", turn: { id: "v", status: "completed" } } },
  ];

  it.each(contactScenarios)("routes a contact MCP call once: %s", async (mode) => {
    const {
      tools,
      tool: contact,
      ask,
      execute,
      expected,
      args,
      prompts,
    } = await contactToolFixture(mode);
    const name = `rakazo__${contact.name}`;
    const f = scenario([], null, undefined, [
      { ...tool, params: { ...tool.params, tool: name, arguments: args } },
      ...final,
    ]);
    const dispatch = vi.fn(execute);
    const request: AgentRunRequest = f.request;
    request.tools = tools;
    request.executeTool = dispatch;
    f.request.nativeControl.receipt = async () => ({ message: "Reviewed", status: "complete" });
    await f.run();
    expect(f.sent.find((m) => m.method === "thread/start")?.params).toMatchObject({
      dynamicTools: tools.map((t) => ({
        name: `rakazo__${t.name}`,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      contact.name,
      args,
      expect.any(String),
      contact.route,
    );
    expect(ask).toHaveBeenCalledTimes(prompts);
    const reply = protocolReply.parse(f.sent.find((m) => m.id === tool.id)?.result);
    expect(reply.success).toBe(true);
    expect(JSON.parse(reply.contentItems[0]!.text)).toEqual(expected);
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it("does not dispatch a second tool under the same Codex server request ID", async () => {
    const repeated = { ...tool, params: { ...tool.params, callId: "unrelated-call" } };
    const f = scenario([], null, undefined, [tool, repeated, ...final]);
    const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue({ ok: true });
    f.request.nativeControl.receipt = async () => ({ message: "Finished", status: "complete" });
    await expect(f.run()).rejects.toThrow("Repeated or resolved Codex server request");
    expect(execute).toHaveBeenCalledOnce();
    expect(f.sent.filter((message) => message.id === tool.id)).toHaveLength(1);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: false })]);
  });

  it("does not present a native question after its server request has been cleared", async () => {
    const f = scenario([], validateCodexQuestion, undefined, [
      { method: "serverRequest/resolved", params: { threadId: "t", requestId: 0 } },
      {
        id: 0,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "t",
          turnId: "v",
          itemId: "question",
          questions: [
            {
              id: "choice",
              header: "Choice",
              question: "Which option?",
              options: [
                { label: "Keep", description: "First" },
                { label: "Change", description: "Second" },
              ],
            },
          ],
        },
      },
    ]);
    await expect(f.run()).rejects.toThrow("Repeated or resolved Codex server request");
    expect(f.events.some((event) => event.type === "ask")).toBe(false);
    expect(f.sent.some((message) => message.id === 0)).toBe(false);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: false })]);
  });

  it.each([null, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "does not dispatch a tool with malformed request ID %s",
    async (id) => {
      const f = scenario([], null, undefined, [{ ...tool, id }, ...final]);
      const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue({ ok: true });
      f.request.nativeControl.receipt = async () => ({ message: "Finished", status: "complete" });
      await expect(f.run()).rejects.toThrow("Invalid Codex server request ID");
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([0, "0", 1])("accepts the distinct server request ID %s", async (id) => {
    const f = scenario([], null, undefined, [
      { ...tool, id },
      { method: "serverRequest/resolved", params: { threadId: "t", requestId: id } },
      ...final,
    ]);
    const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue({ ok: true });
    f.request.nativeControl.receipt = async () => ({ message: "Finished", status: "complete" });
    await f.run();
    expect(execute).toHaveBeenCalledOnce();
    expect(f.sent.filter((message) => message.id === id && !message.method)).toHaveLength(1);
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it.each(["cancelled", "lease lost"])(
    "discards a helper result when the parent is %s",
    async (state) => {
      const f = scenario([], null, undefined, [
        { ...tool, params: { ...tool.params, tool: "rakazo__run_subagent" } },
        ...final,
      ]);
      f.request.tools.push({
        name: "run_subagent",
        description: "Read-only helper",
        inputSchema: { type: "object" },
      });
      const runHelper = vi.fn(async () => {
        if (state === "lease lost") throw new NativeAttemptLostError();
        await f.runtime.abort(f.request.runId);
        return { name: "Helper", text: "Do not publish this result" };
      });
      Object.assign(f.request, { runHelper });
      const running = f.run();
      if (state === "lease lost")
        await expect(running).rejects.toBeInstanceOf(NativeAttemptLostError);
      else await running;
      expect(runHelper).toHaveBeenCalledOnce();
      expect(
        f.events.filter((event) => event.type === "subagent").map((event) => event.status),
      ).toEqual(["running"]);
      expect(f.sent.some((event) => event.id === 101)).toBe(false);
      expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
    },
  );

  it("omits raw MCP image bytes on a text route without withholding readable tool output", async () => {
    const f = scenario([], null, undefined, [tool, ...final]);
    const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue({
      content: [
        { type: "text", text: "Preview ready, page 1" },
        { type: "image", data: "AAAA".repeat(140_000), mimeType: "image/png" },
      ],
      structuredContent: { page: 1 },
    });
    f.request.nativeControl.receipt = async () => ({
      message: "Preview ready",
      status: "complete",
    });
    await f.run();
    expect(execute).toHaveBeenCalledOnce();
    const reply = protocolReply.parse(f.sent.find((event) => event.id === 101)?.result);
    expect(reply.success).toBe(true);
    expect(reply.contentItems).toHaveLength(1);
    const result = JSON.parse(reply.contentItems[0]!.text);
    expect(result.content[0].text).toBe("Preview ready, page 1");
    expect(result.content[1].data).toMatch(/image.*omitted/i);
    expect(result.structuredContent).toEqual({ page: 1 });
  });

  it("sends verified MCP image bytes as native image content on a qualified route", async () => {
    const f = scenario([], null, undefined, [tool, ...final], undefined, true);
    const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue({
      content: [
        { type: "text", text: "Preview ready, page 1" },
        { type: "image", data: png, mimeType: "image/jpeg" },
        { type: "image", data: "not base64", mimeType: "image/png" },
      ],
    });
    f.request.nativeControl.receipt = async () => ({
      message: "Preview ready",
      status: "complete",
    });
    await f.run();
    expect(execute).toHaveBeenCalledOnce();
    const reply = f.sent.find((event) => event.id === 101)?.result;
    expect(reply).toEqual({
      success: true,
      contentItems: [
        { type: "inputText", text: expect.stringContaining("Preview ready, page 1") },
        { type: "inputImage", imageUrl: `data:image/png;base64,${png}` },
      ],
    });
    const wire = JSON.stringify(reply);
    expect(wire).not.toContain("not base64");
    expect(wire.split(png)).toHaveLength(2);
  });

  it("keeps typed tool text when the configured route cannot receive its image", async () => {
    const f = scenario([], null, undefined, [tool, ...final]);
    vi.spyOn(f.request, "executeTool").mockResolvedValue({
      kind: "agent_tool_result",
      content: [
        { type: "text", text: "Screenshot ready" },
        { type: "image", data: png, mimeType: "image/png" },
      ],
    });
    f.request.nativeControl.receipt = async () => ({
      message: "Screenshot ready",
      status: "complete",
    });
    await f.run();
    expect(f.sent.find((event) => event.id === 101)?.result).toEqual({
      success: true,
      contentItems: [
        { type: "inputText", text: "Screenshot ready" },
        { type: "inputText", text: expect.stringMatching(/image.*omitted/i) },
      ],
    });
  });

  it.each([true, false])(
    "preserves a connector's top-level MCP isError=%s in the Codex reply",
    async (isError) => {
      const f = scenario([], null, undefined, [tool, ...final]);
      const payload = { isError, content: [{ type: "text", text: "Fixture connector result" }] };
      const execute = vi.spyOn(f.request, "executeTool").mockResolvedValue(payload);
      f.request.nativeControl.receipt = async () => ({
        message: "Read tool result",
        status: "complete",
      });
      await f.run();
      expect(execute).toHaveBeenCalledOnce();
      expect(f.sent.find((event) => event.id === 101)?.result).toEqual({
        success: !isError,
        contentItems: [{ type: "inputText", text: JSON.stringify(payload) }],
      });
      expect(f.events).toContainEqual({
        type: "status",
        value: {
          activity: {
            kind: "tool",
            status: isError ? "failed" : "completed",
            durationMs: expect.any(Number),
          },
        },
      });
    },
  );

  it("records a trusted approval pause without sending a completion status or replying to Codex", async () => {
    const nextTool = { ...tool, id: 102, params: { ...tool.params, callId: "two" } };
    const f = scenario([], null, undefined, [tool, nextTool]);
    const execute = vi
      .spyOn(f.request, "executeTool")
      .mockResolvedValue(approvalPausedToolResult());
    await f.run();
    expect(execute).toHaveBeenCalledOnce();
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: true })]);
    expect(f.writes).toHaveLength(1);
    expect(f.sent.some((event) => event.id === 101 || event.id === 102)).toBe(false);
    expect(f.events.some((event) => event.type === "done" || event.type === "ask")).toBe(false);
    expect(
      f.events.some(
        (event) => event.type === "status" && event.value.activity?.status === "completed",
      ),
    ).toBe(false);
  });

  it.each(["tool result", "approval pause"])(
    "does not block the %s on completion audit storage",
    async (outcome) => {
      const paused = outcome === "approval pause";
      const f = scenario([], null, undefined, [tool, ...final]);
      vi.spyOn(f.request, "executeTool").mockResolvedValue(
        paused ? approvalPausedToolResult() : { ok: true },
      );
      f.request.nativeControl.receipt = async () => ({ message: "Finished", status: "complete" });
      const auditStarted = deferred();
      const releaseAudit = deferred();
      const onToolCompleted = vi.fn(() => {
        auditStarted.resolve();
        return releaseAudit.promise;
      });
      Object.assign(f.request, { onToolCompleted });
      let settled = false;
      const running = f.run().finally(() => {
        settled = true;
      });
      try {
        await auditStarted.promise;
        await flush();
        expect(settled).toBe(true);
        expect(onToolCompleted).toHaveBeenCalledOnce();
        expect(f.writes).toHaveLength(1);
        expect(f.finished).toEqual([expect.objectContaining({ completed: !paused, paused })]);
        expect(f.sent.some((message) => message.id === tool.id)).toBe(!paused);
      } finally {
        releaseAudit.resolve();
        await running;
      }
    },
  );

  it("still waits for durable usage before recording the approval pause", async () => {
    const f = scenario([], null, undefined, [tool]);
    vi.spyOn(f.request, "executeTool").mockResolvedValue(approvalPausedToolResult());
    const usageStarted = deferred();
    const releaseUsage = deferred();
    vi.spyOn(f.request, "onUsage").mockImplementation(async (event) => {
      usageStarted.resolve();
      await releaseUsage.promise;
      f.writes.push(event);
    });
    const running = f.run();
    try {
      await usageStarted.promise;
      expect(f.finished).toEqual([]);
      expect(f.sent.some((message) => message.id === tool.id)).toBe(false);
    } finally {
      releaseUsage.resolve();
      await running;
    }
    expect(f.writes).toHaveLength(1);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: true })]);
  });

  it("keeps a saved host approval resumable if the computer disconnects during cleanup", async () => {
    const another = { ...tool, id: 102, params: { ...tool.params, callId: "another" } };
    const f = scenario([], null, undefined, [tool, another, ...final]);
    const execute = vi
      .spyOn(f.request, "executeTool")
      .mockResolvedValue(approvalPausedToolResult());
    const close = vi.spyOn(f.session, "close").mockRejectedValue(new Error("Fixture disconnect"));
    await f.run();
    expect(close).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(f.writes).toHaveLength(1);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: true })]);
    expect(f.sent.some((event) => event.id === 101 || event.id === 102)).toBe(false);
    expect(f.events.some((event) => event.type === "done" || event.type === "ask")).toBe(false);
  });

  it("keeps the trusted pause resumable even if usage persistence fails", async () => {
    const f = scenario([], null, undefined, [tool]);
    vi.spyOn(f.request, "executeTool").mockResolvedValue(approvalPausedToolResult());
    const usage = vi
      .spyOn(f.request, "onUsage")
      .mockRejectedValue(new Error("Private ledger failure"));
    await expect(f.run()).rejects.toThrow(/^ROST_USAGE_RECORD_FAILED:/);
    expect(usage).toHaveBeenCalledOnce();
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: true })]);
    expect(f.sent.some((event) => event.id === 101)).toBe(false);
  });

  it("does not publish an unsaved native question if the computer disconnects during cleanup", async () => {
    const f = scenario(
      [
        {
          native: [
            {
              id: "choice",
              header: "Choice",
              question: "Which option?",
              options: [
                { label: "Keep", description: "First option" },
                { label: "Change", description: "Second option" },
              ],
            },
          ],
        },
      ],
      validateCodexQuestion,
    );
    vi.spyOn(f.session, "close").mockRejectedValue(new Error("Fixture disconnect"));
    await expect(f.run()).rejects.toThrow("Fixture disconnect");
    expect(f.writes).toHaveLength(1);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: false })]);
    expect(f.events.some((event) => event.type === "done" || event.type === "ask")).toBe(false);
  });

  it("treats JSON pause flags from ordinary tool data as data, not control", async () => {
    const f = scenario([], null, undefined, [tool, ...final]);
    vi.spyOn(f.request, "executeTool").mockResolvedValue(
      JSON.parse(JSON.stringify(approvalPausedToolResult())),
    );
    f.request.nativeControl.receipt = async () => ({
      message: "Continue normally",
      status: "complete",
    });
    await f.run();
    expect(f.sent.find((event) => event.id === 101)?.result).toMatchObject({ success: true });
    expect(f.events.at(-1)).toEqual({ type: "done" });
    expect(f.finished).toEqual([expect.objectContaining({ completed: true, paused: false })]);
  });

  it("uses a trusted terminating tool reply without saving an incomplete native session for resume", async () => {
    const f = scenario([], null, undefined, [tool, ...final]);
    const text = "The protected action was not performed.";
    const execute = vi
      .spyOn(f.request, "executeTool")
      .mockResolvedValue(terminatingToolResult(text, { refused: true }));
    await f.run();
    expect(execute).toHaveBeenCalledOnce();
    expect(f.sent.some((event) => event.id === 101)).toBe(false);
    expect(f.events.at(-1)).toEqual({ type: "done", text });
    expect(f.finished).toEqual([expect.objectContaining({ completed: false, paused: false })]);
  });
});

describe("model reply failures", () => {
  const done = {
    method: "turn/completed",
    params: { threadId: "t", turn: { id: "v", status: "completed" } },
  };
  const item = (
    method: "item/started" | "item/completed",
    id: string,
    text: string,
    phase?: string,
  ) => ({
    method,
    params: { threadId: "t", turnId: "v", item: { id, type: "agentMessage", text, phase } },
  });
  const delta = (itemId: string, text: string) => ({
    method: "item/agentMessage/delta",
    params: { threadId: "t", turnId: "v", itemId, delta: text },
  });

  it.each([[], ["Roster "], ["Roster ", "ready"]].map((chunks) => ({ chunks })))(
    "delivers plain completed text once after $chunks",
    async ({ chunks }) => {
      const final = item("item/completed", "final", "Roster ready", "final_answer");
      const f = scenario([], null, undefined, [
        delta("progress", "Checking. "),
        item("item/completed", "progress", "Checking. ", "commentary"),
        ...chunks.map((part) => delta("final", part)),
        final,
        final,
        ...(chunks.length === 2 ? [delta("final", "ready")] : []),
        done,
      ]);
      const request: AgentRunRequest = f.request;
      request.nativeControl = undefined;
      await f.run();
      expect(
        f.events
          .filter((e) => e.type === "text")
          .map((e) => e.text)
          .join(""),
      ).toBe("Checking. Roster ready");
      expect(f.events.at(-1)).toEqual({ type: "done" });
      expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
    },
  );

  it("does not repeat plain text sent by an older adapter without a delta item ID", async () => {
    const f = scenario([], null, undefined, [
      { method: "item/agentMessage/delta", params: { threadId: "t", turnId: "v", delta: "Ready" } },
      item("item/completed", "answer", "Ready.", "final_answer"),
      done,
    ]);
    const request: AgentRunRequest = f.request;
    request.nativeControl = undefined;
    await f.run();
    expect(
      f.events
        .filter((e) => e.type === "text")
        .map((e) => e.text)
        .join(""),
    ).toBe("Ready.");
  });

  it("never joins contradictory streamed and completed text into one reply", async () => {
    const f = scenario([], null, undefined, [
      delta("answer", "No roster"),
      item("item/completed", "answer", "A roster was delivered", "final_answer"),
      done,
    ]);
    const request: AgentRunRequest = f.request;
    request.nativeControl = undefined;
    await expect(f.run()).rejects.toThrow(/^ROST_MODEL_RESPONSE_INVALID:/);
    expect(f.events.some((e) => e.type === "done")).toBe(false);
  });

  it("never treats a documented partial answer as a final receipt", async () => {
    const f = scenario([], null, undefined, [
      item("item/started", "partial", "", "partial_answer"),
      delta("partial", "{}"),
      item("item/completed", "partial", "{}"),
      done,
    ]);
    const receipt = vi.spyOn(f.request.nativeControl, "receipt");
    await expect(f.run()).rejects.toThrow(/^ROST_MODEL_RESPONSE_INVALID:/);
    expect(receipt).not.toHaveBeenCalled();
    expect(f.events.some((event) => event.type === "text" || event.type === "done")).toBe(false);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it("prefers the declared final answer to a later phase-unknown message", async () => {
    const f = scenario([], null, undefined, [
      item("item/started", "comment", "", "commentary"),
      delta("comment", "Still checking"),
      item("item/completed", "final", '{"answer":"final"}', "final_answer"),
      item("item/completed", "unknown", '{"answer":"ambiguous"}'),
      done,
    ]);
    const receipt = vi.spyOn(f.request.nativeControl, "receipt").mockResolvedValue({
      message: "Finished checking",
      status: "complete",
    });
    await f.run();
    expect(receipt).toHaveBeenCalledExactlyOnceWith({ answer: "final" });
    expect(f.events.filter((event) => event.type === "text").map((event) => event.text)).toEqual([
      "Still checking",
      "Finished checking",
    ]);
  });

  it("does not join reply fragments from distinct legacy message IDs", async () => {
    const f = scenario([], null, undefined, [
      delta("earlier", '{"old":true}'),
      delta("last", '{"answer":'),
      delta("last", '"current"}'),
      done,
    ]);
    const receipt = vi.spyOn(f.request.nativeControl, "receipt").mockResolvedValue({
      message: "Finished checking",
      status: "complete",
    });
    await f.run();
    expect(receipt).toHaveBeenCalledExactlyOnceWith({ answer: "current" });
  });

  it("enforces the same receipt byte limit on completed message text", async () => {
    const f = scenario([], null, undefined, [
      item(
        "item/completed",
        "final",
        JSON.stringify({ answer: "x".repeat(64_000) }),
        "final_answer",
      ),
      done,
    ]);
    const receipt = vi.spyOn(f.request.nativeControl, "receipt");
    await expect(f.run()).rejects.toThrow("Completion receipt cap");
    expect(receipt).not.toHaveBeenCalled();
  });

  it("reports a malformed completion without exposing text or publishing a receipt", async () => {
    const f = scenario([], null, undefined, [
      {
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "v",
          item: { id: "answer", type: "agentMessage", text: "PRIVATE MALFORMED PAYLOAD" },
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "v", status: "completed" } },
      },
    ]);
    const receipt = vi.spyOn(f.request.nativeControl, "receipt");
    const attempt = f.run();
    await expect(attempt).rejects.toThrow(/^ROST_MODEL_RESPONSE_INVALID:/);
    await expect(attempt).rejects.not.toThrow("PRIVATE MALFORMED PAYLOAD");
    expect(receipt).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(1);
    expect(f.events.some((event) => event.type === "done" || event.type === "text")).toBe(false);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it("waits for a terminal event while the same Codex turn is recovering", async () => {
    const f = scenario([], null, undefined, [
      {
        method: "error",
        params: {
          threadId: "t",
          turnId: "v",
          willRetry: true,
          error: { message: "Transient provider stream error" },
        },
      },
      {
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "v",
          item: { id: "answer", type: "agentMessage", text: "{}" },
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "v", status: "completed" } },
      },
    ]);
    f.request.nativeControl.receipt = async () => ({ message: "Recovered", status: "complete" });
    await f.run();
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
    expect(f.events.slice(-2)).toEqual([{ type: "text", text: "Recovered" }, { type: "done" }]);
    expect(f.finished).toEqual([expect.objectContaining({ completed: true })]);
  });

  it("surfaces gateway wait status without accepting lookalike CLI JSON or replaying the turn", async () => {
    const f = scenario([], null, undefined, [
      { managedModelPhase: "queued" },
      { [managedModelPhase]: "waiting_provider" },
      {
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "v",
          item: { id: "answer", type: "agentMessage", text: "{}" },
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "v", status: "completed" } },
      },
    ]);
    f.request.nativeControl.receipt = async () => ({ message: "Recovered", status: "complete" });
    const execute = vi.spyOn(f.request, "executeTool");
    await f.run();
    expect(f.events.filter((event) => event.type === "progress")).toEqual([
      { type: "progress", text: "Waiting for fixture" },
    ]);
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    expect(f.events.at(-1)).toEqual({ type: "done" });
  });

  it("classifies an HTTP 413 even when the gateway response body was lost", async () => {
    const f = scenario([], null, {
      message: "Request Entity Too Large",
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 413 } },
      additionalDetails: null,
    });
    await expect(f.run()).rejects.toThrow(/^ROST_MODEL_CONTEXT_LIMIT:/);
    expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
    expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
  });

  it.each([
    ["The model reached its output limit before completing its reply.", "ROST_MODEL_OUTPUT_LIMIT"],
    ["The model service did not deliver a complete reply.", "ROST_MODEL_RESPONSE_FILTERED"],
    ["The model service returned an unusable reply.", "ROST_MODEL_RESPONSE_INVALID"],
    ["Other unrecognized failure.", "ROST_MODEL_RUNTIME"],
  ])(
    "classifies the Codex 422 envelope with only the human-readable reason: %s",
    async (message, code) => {
      const f = scenario([], null, {
        message: `unexpected status 422 Unprocessable Entity: ${message}, url: https://private.invalid`,
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 422 } },
        additionalDetails: null,
      });
      await expect(f.run()).rejects.toThrow(new RegExp(`^${code}:`));
      expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
      expect(f.events.some((event) => event.type === "done" || event.type === "tool")).toBe(false);
      expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
    },
  );

  it.each([
    [
      "INFERENCE_OUTPUT_LIMIT",
      "ROST_MODEL_OUTPUT_LIMIT",
      "The model reached its output limit before finishing.",
    ],
    [
      "INFERENCE_RESPONSE_FILTERED",
      "ROST_MODEL_RESPONSE_FILTERED",
      "The model service did not deliver a complete reply.",
    ],
    [
      "INFERENCE_RESPONSE_INVALID",
      "ROST_MODEL_RESPONSE_INVALID",
      "The model service returned a reply Rost could not use.",
    ],
  ])(
    "maps %s without rerunning the Codex turn or leaking provider text",
    async (upstream, code, summary) => {
      const f = scenario([], null, {
        message: "Model request failed",
        additionalDetails: JSON.stringify({
          error: { code: upstream, message: "PRIVATE RESPONSE" },
        }),
      });
      let received: Error | undefined;
      try {
        await f.run();
      } catch (error) {
        if (error instanceof Error) received = error;
      }
      expect(received?.message).toMatch(new RegExp(`^${code}:`));
      expect(normalizeRunError(received!.message)).toMatchObject({ summary });
      expect(received!.message).not.toContain("PRIVATE RESPONSE");
      expect(f.sent.filter((event) => event.method === "turn/start")).toHaveLength(1);
      expect(f.events.some((event) => event.type === "done" || event.type === "tool")).toBe(false);
      expect(f.finished).toEqual([expect.objectContaining({ completed: false })]);
    },
  );
});

describe("question preflight", () => {
  it("opens no model session and emits no usage or tool calls when ownership is busy", async () => {
    const f = scenario([]);
    f.request.nativeControl.prepare = async () => {
      throw new NativeSessionBusyError();
    };
    const open = vi.spyOn(f.request, "openRuntimeSession");
    await expect(f.run()).rejects.toBeInstanceOf(NativeSessionBusyError);
    expect(open).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
    expect(f.events).toEqual([]);
    expect(f.writes).toEqual([]);
    expect(f.finished).toEqual([]);
  });
  it("uses the same 200-character contract advertised to the model without truncation", () => {
    const args = valid();
    args.form.fields[0].label = "x".repeat(200);
    expect(QuestionFormInput.safeParse(args).success).toBe(true);
    args.form.fields[0].label += "x";
    const result = validateCodexQuestion({ type: "ask", text: args.question, form: args.form });
    expect(result.success).toBe(false);
    expect(args.form.fields[0].label).toHaveLength(201);
    expect(formTools[0]!.description).toContain("1-200");
  });

  it.each([
    (x: PlainQuestion) => {
      x.form.fields[1].id = "first";
    },
    (x: PlainQuestion) => {
      x.form.fields[0].options = ["Keep", "Keep"];
    },
    (x: PlainQuestion) => {
      x.form.fields[0].options = ["", "Change"];
    },
    (x: PlainQuestion) => {
      x.form.fields[2].min = 3;
    },
    (x: PlainQuestion) => {
      x.form.fields[1].type = "password";
    },
    (x: PlainQuestion) => {
      x.form.fields[1].label = "bad\u0000text";
    },
  ])("rejects invalid form meaning through the canonical schema", (mutate) => {
    const args = valid();
    mutate(args);
    expect(
      validateCodexQuestion({ type: "ask", text: args.question, form: args.form }).success,
    ).toBe(false);
  });

  it("corrects two oversized labels in the same live turn before pausing and accounting", async () => {
    const f = scenario([tooLong(), valid()]);
    await f.run();
    const reply = f.sent.find((x) => x.id === 100 && x.result);
    const result = protocolReply.parse(reply?.result);
    expect(result.success).toBe(false);
    const noticeText = result.contentItems[0]!.text;
    const notice = questionNotice.parse(JSON.parse(noticeText));
    expect(notice.code).toBe("ROST_QUESTION_INPUT_INVALID");
    expect(notice.issues.map((i) => i.path)).toEqual([
      ["form", "fields", 1, "label"],
      ["form", "fields", 2, "label"],
    ]);
    expect(noticeText).not.toContain("PRIVATE-SOURCE");
    expect(f.sent.filter((x) => x.method === "turn/start")).toHaveLength(1);
    const asks = f.events.filter((x) => x.type === "ask");
    expect(asks).toHaveLength(1);
    expect(QuestionForm.safeParse(asks[0]?.form).success).toBe(true);
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatchObject({
      provider: "codex-foundry",
      model: "fixture",
      totalTokens: 230,
    });
    expect(f.finished).toHaveLength(1);
    expect(f.finished[0]).toMatchObject({ paused: true, completed: false });
    expect(f.events.some((x) => x.type === "done")).toBe(false);
  });

  it("returns invalid native questions as protocol errors, never fabricated answers", async () => {
    const f = scenario([{ native: [{ question: "x".repeat(201) }] }, valid()]);
    await f.run();
    const reply = f.sent.find((x) => x.id === 100 && x.error);
    expect(reply?.error).toMatchObject({ code: -32602 });
    expect(reply?.result).toBeUndefined();
    expect(f.events.filter((x) => x.type === "ask")).toHaveLength(1);
  });

  it("bounds failed correction attempts, accounts usage and stops without an answer", async () => {
    const f = scenario([tooLong(), tooLong(), tooLong(), tooLong()]);
    await expect(f.run()).rejects.toThrow("ROST_QUESTION_INPUT_INVALID:");
    expect(
      f.sent
        .map((x) => protocolReply.safeParse(x.result))
        .filter((reply) => reply.success && !reply.data.success),
    ).toHaveLength(3);
    expect(f.writes).toHaveLength(1);
    expect(f.events.some((x) => x.type === "ask" || x.type === "done")).toBe(false);
    expect(f.finished[0]?.completed).toBe(false);
    expect(f.finished[0]?.paused).not.toBe(true);
  });

  it("keeps persistence failures distinct after a valid correction", async () => {
    const f = scenario([tooLong(), valid()]);
    f.request.onUsage = async () => {
      throw new Error("private ledger error");
    };
    await expect(f.run()).rejects.toThrow("ROST_USAGE_RECORD_FAILED:");
    expect(f.events.some((x) => x.type === "ask")).toBe(false);
  });

  it("fails closed without a question validator", async () => {
    const f = scenario([valid()], null);
    await expect(f.run()).rejects.toThrow("Question validation is unavailable");
    expect(f.events.some((x) => x.type === "ask")).toBe(false);
  });
});
