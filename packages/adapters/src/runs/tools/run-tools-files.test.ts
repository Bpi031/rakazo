import { createHash } from "node:crypto";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import * as delivery from "../../policy/roster-delivery.js";
import * as job from "../../policy/verified-job.js";
import * as storage from "../../storage/thread-artifacts.js";
import type { RunContext } from "../assembly/run-context.js";
import * as messages from "../assembly/run-messages.js";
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
    state: { reply: {} },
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
  it("marks Office delivery only after the ordinary attachment message commits", async () => {
    const f = fixture();
    const artifact = {
      id: "original-file",
      name: "Ward Assignment.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 123,
    };
    const post = vi.spyOn(messages, "persistMessageInTransaction").mockResolvedValue({
      message: { id: "message" },
      eventSeq: 5,
    } as never);
    const save = vi
      .spyOn(storage, "attachWorkspaceFileToThread")
      .mockImplementation(async ({ prisma }, { onAttached }) => {
        await onAttached?.(prisma, artifact as never);
        return {
          artifactId: artifact.id,
          block: { kind: "file", artifactId: artifact.id, ...artifact },
        };
      });
    try {
      Object.assign(f.ctx.deps.events, { notify: vi.fn().mockResolvedValue(undefined) });
      f.readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
      save.mockRejectedValueOnce(new Error("attachment could not be stored"));
      await expect(f.attach()).resolves.toHaveProperty("error");
      expect(f.ctx.state.reply.officeAttachmentPosted).toBeUndefined();
      await expect(f.attach()).resolves.toMatchObject({ ok: true, artifactId: artifact.id });
      expect(f.ctx.state.reply.officeAttachmentPosted).toBe(true);
      expect(post.mock.calls[0]?.[3]).toEqual([
        expect.objectContaining({
          kind: "file",
          artifactId: artifact.id,
          name: artifact.name,
          mimeType: artifact.mimeType,
        }),
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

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

describe("verified roster delivery", () => {
  const out = `rost-reviewed-jobs/${"a".repeat(64)}`;
  const baseline = "b".repeat(64);
  const binding = "c".repeat(64);
  const reviewDigest = "d".repeat(64);
  const bytes = Buffer.from("saved fixture");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  it.each([
    ["call_list_draft", "draft-6.xlsx", new Uint8Array([0x50, 0x4b, 3, 4])],
    ["roster_document", "draft-6.docx", new Uint8Array([0x50, 0x4b, 3, 4])],
    ["call_list_draft", "draft-6.txt", new Uint8Array([0x50, 0x4b, 3, 4])],
  ])("refuses unchecked %s bytes through a plain attachment (%s)", async (_, name, body) => {
    const f = fixture();
    Object.assign(f.ctx.run, { trigger: "user" });
    Object.assign(f.ctx.bot, { computerId: "computer" });
    Object.assign(f.ctx.deps, { hasOwnedRosterBoundary: () => true });
    f.readFile.mockResolvedValue(body);
    const hash = createHash("sha256").update(body).digest("hex");
    await expect(f.attach(hash, `workspace/${name}`)).resolves.toMatchObject({
      error: expect.stringContaining("saved-file readback"),
    });
    expect(f.put).not.toHaveBeenCalled();
  });

  it("cannot fall back when an owned job has no verifier", async () => {
    const f = fixture();
    vi.mocked(f.ctx.deps.prisma.agentWorkbenchRecord.findFirst).mockResolvedValueOnce({
      id: "owned",
    } as never);
    await expect(
      f.attach(undefined, `${out}/exports/draft-6.xlsx`, "call_list_draft"),
    ).resolves.toHaveProperty("error");
    expect(f.readFile).not.toHaveBeenCalled();
    expect(f.put).not.toHaveBeenCalled();
  });

  it.each([
    ["call_list_draft", "xlsx"],
    ["roster_document", "docx"],
  ])("requires fresh validation and readback before posting %s", async (kind, extension) => {
    const f = fixture();
    Object.assign(f.ctx.run, { trigger: "user" });
    const path = `${out}/exports/formatted.${extension}`;
    const verify = vi.fn().mockResolvedValue({
      schema: "rakazo/roster-draft-readback/v1",
      kind,
      binding,
      reviewDigest,
      sha256,
      solutionSha256: baseline,
    });
    Object.assign(f.ctx.deps, {
      runLease: { runId: f.ctx.run.id, owner: "worker", fence: 1 },
      verifyRosterDraft: verify,
      events: { notify: vi.fn().mockResolvedValue(undefined) },
    });
    const pending = {
      watch: { out, binding, computerId: "computer" },
      claim: { saved: { intent: { outputs: [kind], reviewDigest, caseMonth: "2027-01" } } },
      baseline,
      sourceDigest: "manager-request",
    } as never;
    const source = vi.spyOn(delivery, "readInteractiveRosterDraft").mockResolvedValue(pending);
    const check = vi
      .spyOn(job, "checkedJobEvidence")
      .mockResolvedValue({ revisionEvidence: "validated", solutionSha256: baseline } as never);
    const save = vi
      .spyOn(storage, "attachWorkspaceFileToThread")
      .mockImplementation(async ({ prisma }, { onAttached }) => {
        await onAttached?.(prisma, {
          id: "artifact",
          name: "draft",
          mimeType: "text/plain",
          size: bytes.length,
        } as never);
        return { artifactId: "artifact", block: {} as never };
      });
    const post = vi.spyOn(messages, "persistMessageInTransaction").mockResolvedValue({
      message: { id: "message" },
      eventSeq: 5,
    } as never);
    try {
      f.readFile.mockResolvedValue(bytes);
      check.mockRejectedValueOnce(new Error("seven hard-rule violations"));
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      expect(verify).not.toHaveBeenCalled();
      verify.mockResolvedValueOnce(undefined);
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      f.readFile.mockResolvedValueOnce(Buffer.from("changed after readback"));
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      expect(save).not.toHaveBeenCalled();
      source.mockResolvedValueOnce(pending).mockResolvedValueOnce(undefined);
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      expect(post).not.toHaveBeenCalled();
      expect(f.ctx.state.reply.officeAttachmentPosted).toBeUndefined();
      await expect(f.attach(undefined, path, kind)).resolves.toMatchObject({ ok: true });
      expect(f.ctx.state.reply.officeAttachmentPosted).toBe(true);
      expect(save.mock.lastCall?.[1].expectedSha256).toBe(sha256);
      expect(post).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
