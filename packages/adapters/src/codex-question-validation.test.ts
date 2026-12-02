import type { AgentRunRequest, AgentRuntimeEvent, RuntimeSession } from "@rakazo/adapter-kit";
import { formTools, QuestionForm, QuestionFormInput } from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { approvalPausedToolResult, terminatingToolResult } from "./approvals/approval-effect.js";
import { CodexProtocolRuntime } from "./codex-protocol.mjs";
import { validateCodexQuestion } from "./codex-question-validation.js";
import { NativeSessionBusyError } from "./native-control.js";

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
) {
  const sent: Record<string, unknown>[] = [];
  const queue: Record<string, unknown>[] = [];
  const finished: { completed?: boolean; paused?: boolean }[] = [];
  const writes: Extract<AgentRuntimeEvent, { type: "usage" }>[] = [];
  let closed = 0;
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
        result = { data: [{ id: "fixture", inputModalities: ["text"] }] };
      if (m.method === "skills/list") result = { data: [{ skills: [] }] };
      if (m.method === "configRequirements/read") result = { requirements: null };
      if (m.method === "thread/start") result = { thread: { id: "t" } };
      if (m.method === "turn/start") result = { turn: { id: "v" } };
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
        for (let i = 0; i < 100 && queue.length; i++) yield queue.shift()!;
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
      prepare: async () => ({
        mode: "execute",
        action: "none",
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
      tool: async () => {
        throw new Error("No native tools expected");
      },
    },
  } satisfies AgentRunRequest;
  const runtime = new CodexProtocolRuntime({
    baseUrl: "https://provider.test",
    models: ["fixture"],
    key: "x".repeat(64),
    validateQuestion: validator ?? undefined,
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
  return { run, frames, events, sent, writes, finished, request, runtime, session };
}

describe("native session lifecycle", () => {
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
