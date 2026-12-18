import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import * as delivery from "../../policy/roster-delivery.js";
import { ruleIntent } from "../../policy/rule-intent.js";
import * as job from "../../policy/verified-job.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { fileTools, readWorkspaceFile } from "./run-tools-files.js";

function fixture(signal = new AbortController().signal) {
  const readFile = vi.fn();
  const computer = vi.fn().mockResolvedValue({ id: "computer" });
  const put = vi.fn();
  const run = {
    id: "run",
    spaceId: "space",
    userId: "owner",
    botId: "bot",
    threadId: "thread",
    trigger: "routine",
  };
  const ctx = {
    deps: {
      artifacts: { put },
      sandbox: { readFile },
      maxUploadSizeBytes: 1024 * 1024,
      events: { append: vi.fn().mockResolvedValue(undefined) },
      prisma: {
        run: { findUnique: vi.fn().mockResolvedValue(run) },
        agentWorkbenchRecord: { findFirst: vi.fn().mockResolvedValue(null) },
      },
    },
    bot: { id: "bot", profile: "general" },
    tools: { offered: [] },
    computer: { mode: "dedicated", get: computer },
    context: { signal },
    run,
    runId: run.id,
    source: {},
    thread: { id: run.threadId },
    secrets: [],
  } as unknown as RunContext;
  const filePath = "workspace/output/roster.xlsx";
  const call = {
    name: "attach_file",
    executionId: "delivery",
    finish: async (result: unknown) => result,
  } as ToolCall;
  return {
    ctx,
    readFile,
    computer,
    put,
    read: (file = filePath) => readWorkspaceFile(ctx, call, file),
    attach: (expectedSha256?: string, path = filePath, rosterOutput?: string) =>
      fileTools.attach_file!(ctx, { ...call, args: { path, expectedSha256, rosterOutput } }),
  };
}

describe("workspace attachment reads", () => {
  it("reports a file above the configured attachment limit as too large, not missing", async () => {
    const f = fixture();
    f.readFile.mockRejectedValue(new SandboxFileTooLargeError(1024 * 1024));
    await expect(f.read()).resolves.toEqual({ error: "file exceeds the 1 MiB attachment limit" });
  });

  it("does not report cancellation as a missing workbook", async () => {
    const controller = new AbortController();
    const f = fixture(controller.signal);
    const reason = new Error("fixture run cancelled");
    f.readFile.mockImplementation(async () => {
      controller.abort(reason);
      throw reason;
    });
    await expect(f.read()).rejects.toBe(reason);
  });

  it("returns a recovery result instead of posting changed bytes from a completion routine", async () => {
    const f = fixture();
    f.readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
    await expect(f.attach("a".repeat(64))).resolves.toEqual({
      error: expect.stringMatching(/changed after readback.*not attached/i),
      path: "workspace/output/roster.xlsx",
    });
    expect(f.put).not.toHaveBeenCalled();
  });

  it("does not open a computer to attach with a malformed readback digest", async () => {
    const f = fixture();
    await expect(f.attach("invalid")).resolves.toMatchObject({
      error: expect.stringContaining("readback receipt"),
    });
    expect(f.computer).not.toHaveBeenCalled();
    expect(f.put).not.toHaveBeenCalled();
  });
});

describe("roster delivery without an owned validation receipt", () => {
  it.each([
    ["codex", "Gemini", "workspace/output/Draft6.xlsx"],
    ["codex", "GPT", "workspace/output/renamed.zip"],
    ["claude-code", "Claude", "workspace/output/Draft6.docx"],
    ["pi", "Gemini", "workspace/output/report.txt"],
  ])(
    "rejects the %s/%s interactive Draft 6 request before reading the file",
    async (runtime, model, name) => {
      const f = fixture();
      Object.assign(f.ctx.run, { trigger: "user", modelProvider: runtime, modelId: model });
      Object.assign(f.ctx.bot, { profile: "roster" });
      const confirm =
        "Proceed with the extra team lead off as listed. Please move Sample B to 31/1 round.";
      // No classifier state is present. A caller-supplied digest still must not
      // make this file eligible for delivery.
      expect(ruleIntent(confirm)).toBe("edit");
      await expect(f.attach("a".repeat(64), name)).resolves.toMatchObject({
        error: expect.stringContaining("No file was attached"),
      });
      expect(f.readFile).not.toHaveBeenCalled();
      expect(f.put).not.toHaveBeenCalled();
    },
  );

  it("recognizes a legacy roster from durable review records even without policy tools", async () => {
    const f = fixture();
    Object.assign(f.ctx.run, { trigger: "user" });
    Object.assign(f.ctx.bot, { profile: null, computer: { scope: "dedicated" } });
    const lookup = vi.mocked(f.ctx.deps.prisma.agentWorkbenchRecord.findFirst);
    lookup.mockResolvedValueOnce({ id: "previous-review" } as never);
    await expect(f.attach()).resolves.toMatchObject({
      error: expect.stringContaining("managed delivery"),
    });
    expect(lookup).toHaveBeenCalledWith({
      where: { spaceId: "space", botId: "bot", kind: "policy_owner_review" },
      select: { id: true },
    });
    expect(f.computer).not.toHaveBeenCalled();
  });

  it("does not fall back from an owned routine with no qualified verifier", async () => {
    const f = fixture();
    Object.assign(f.ctx.bot, { profile: "roster" });
    vi.mocked(f.ctx.deps.prisma.agentWorkbenchRecord.findFirst).mockResolvedValueOnce({
      id: "owned-job",
    } as never);
    await expect(f.attach(undefined, undefined, "call_list_draft")).resolves.toMatchObject({
      error: expect.stringContaining("No new file was attached"),
    });
    expect(f.computer).not.toHaveBeenCalled();
    expect(f.put).not.toHaveBeenCalled();
  });

  it("does not read or attach a workbook after an owned candidate fails validation", async () => {
    const f = fixture();
    const out = `rost-reviewed-jobs/${"a".repeat(64)}`;
    const verifyRosterDraft = vi.fn();
    Object.assign(f.ctx.deps, { runLease: { runId: f.ctx.run.id }, verifyRosterDraft });
    vi.mocked(f.ctx.deps.prisma.agentWorkbenchRecord.findFirst).mockResolvedValueOnce({
      id: "owned-job",
    } as never);
    const pending = vi.spyOn(delivery, "readRosterDelivery").mockResolvedValue({
      claim: { saved: { intent: { outputs: ["call_list_draft"] } } },
      watch: { out, computerId: "computer" },
      candidate: {},
    } as never);
    const receipt = vi.spyOn(delivery, "existingRosterDraft").mockResolvedValue(undefined);
    const validate = vi
      .spyOn(job, "checkedJobEvidence")
      .mockRejectedValue(new Error("Rost validation failed: 7 hard rule violations"));
    try {
      await expect(
        f.attach(undefined, `${out}/exports/draft6.xlsx`, "call_list_draft"),
      ).resolves.toMatchObject({ error: expect.stringContaining("No new file was attached") });
      expect(validate).toHaveBeenCalledOnce();
      expect(verifyRosterDraft).not.toHaveBeenCalled();
      expect(f.computer).not.toHaveBeenCalled();
      expect(f.put).not.toHaveBeenCalled();
    } finally {
      pending.mockRestore();
      receipt.mockRestore();
      validate.mockRestore();
    }
  });
});
