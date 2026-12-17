import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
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
    bot: { id: "bot" },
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
    readFile,
    computer,
    put,
    read: (file = filePath) => readWorkspaceFile(ctx, call, file),
    attach: (expectedSha256: string) =>
      fileTools.attach_file!(ctx, { ...call, args: { path: filePath, expectedSha256 } }),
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
