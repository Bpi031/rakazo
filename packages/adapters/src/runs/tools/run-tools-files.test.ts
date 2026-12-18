import { createHash } from "node:crypto";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import * as delivery from "../../policy/roster-delivery.js";
import * as interactive from "../../policy/roster-interactive-delivery.js";
import { ruleIntent } from "../../policy/rule-intent.js";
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
        agentWorkbenchRecord: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn() },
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
      code: "ROSTER_VALIDATION_REQUIRED",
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

describe("interactive delivery in a roster workspace", () => {
  const bytes = Buffer.from("captured fixture");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const baseline = "b".repeat(64);
  const binding = "c".repeat(64);
  const reviewDigest = "d".repeat(64);
  const out = `rost-reviewed-jobs/${"a".repeat(64)}`;
  const lease = { runId: "run", owner: "worker", fence: 1 };

  function setup() {
    const f = fixture();
    Object.assign(f.ctx.run, { trigger: "user", sourceMessageId: "source", branchId: null });
    Object.assign(f.ctx.bot, { profile: "roster" });
    f.readFile.mockResolvedValue(bytes);
    const verifyRosterDraft = vi.fn(async ({ kind }: { kind: string }) => ({
      schema: "rakazo/roster-draft-readback/v1",
      kind,
      sha256: hash,
      binding,
      reviewDigest,
      solutionSha256: baseline,
    }));
    const artifact = {
      id: "verified",
      name: "verified",
      mimeType: "text/plain",
      size: bytes.length,
    };
    Object.assign(f.ctx.deps, {
      runLease: lease,
      verifyRosterDraft,
      events: { notify: vi.fn(async () => undefined), append: vi.fn(async () => undefined) },
    });
    const save = vi
      .spyOn(storage, "attachWorkspaceFileToThread")
      .mockImplementation(async ({ prisma }, { onAttached }) => {
        await onAttached?.(prisma, artifact as never);
        return { artifactId: artifact.id, block: {} as never };
      });
    const post = vi.spyOn(messages, "persistMessageInTransaction").mockResolvedValue({
      message: { id: "posted" },
      eventSeq: 5,
    } as never);
    return { ...f, verifyRosterDraft, save, post };
  }

  it.each([
    ["call_list_draft", "xlsx"],
    ["roster_document", "docx"],
  ])("posts verified formatting of the same assignments (%s)", async (kind, extension) => {
    const f = setup();
    const pending = {
      watch: { out, binding, computerId: "computer" },
      claim: { saved: { intent: { outputs: [kind], reviewDigest, caseMonth: "2027-01" } } },
      baseline,
      digest: "current",
    } as never;
    const scope = vi.spyOn(interactive, "readInteractiveRosterDelivery").mockResolvedValue(pending);
    const validate = vi.spyOn(job, "checkedJobEvidence").mockResolvedValue({
      revisionEvidence: "validated",
      solutionSha256: baseline,
    } as never);
    try {
      const path = `${out}/exports/formatted.${extension}`;
      await expect(f.attach(undefined, path, kind)).resolves.toMatchObject({ ok: true });
      expect(scope).toHaveBeenCalledTimes(2);
      expect(f.verifyRosterDraft).toHaveBeenCalledWith(
        expect.objectContaining({ kind, binding, reviewDigest, solutionSha256: baseline }),
        f.ctx.context,
      );
      expect(f.post).toHaveBeenCalledOnce();
      expect(f.save.mock.calls[0]?.[1].expectedSha256).toBe(hash);

      f.save.mockClear();
      f.post.mockClear();
      f.readFile.mockResolvedValueOnce(Buffer.from("file changed"));
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      expect(f.save).not.toHaveBeenCalled();

      validate.mockResolvedValueOnce({
        revisionEvidence: "validated",
        solutionSha256: hash,
      } as never);
      f.verifyRosterDraft.mockClear();
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      expect(f.verifyRosterDraft).not.toHaveBeenCalled();

      scope.mockResolvedValueOnce(pending);
      scope.mockResolvedValueOnce(undefined);
      await expect(f.attach(undefined, path, kind)).resolves.toHaveProperty("error");
      expect(f.post).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("returns a matching user upload, not arbitrary generated bytes or a renamed Office document", async () => {
    const f = setup();
    const source = vi.spyOn(interactive, "currentDirectDeliverySource").mockResolvedValue({
      source: { blocks: [{ kind: "file", artifactId: "user-upload" }] },
    } as never);
    const lookup = vi.fn(async ({ where }) =>
      where.hash === hash && where.mimeType === "text/plain"
        ? { id: "user-upload", name: "original.txt" }
        : null,
    );
    Object.assign(f.ctx.deps.prisma, { artifact: { findFirst: lookup } });
    try {
      await expect(f.attach(undefined, "workspace/returned.txt")).resolves.toHaveProperty(
        "ok",
        true,
      );
      expect(f.save.mock.calls[0]?.[1].name).toBe("original.txt");
      expect(lookup).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { in: ["user-upload"] },
            spaceId: "space",
            branchId: null,
            runId: null,
          }),
        }),
      );
      f.save.mockClear();
      await expect(f.attach(undefined, "workspace/renamed.xlsx")).resolves.toHaveProperty("error");
      f.readFile.mockResolvedValueOnce(Buffer.from("unreviewed generated file"));
      await expect(f.attach(undefined, "workspace/report.txt")).resolves.toHaveProperty("error");
      source.mockResolvedValueOnce(undefined);
      await expect(f.attach(undefined, "workspace/returned.txt")).resolves.toHaveProperty("error");
      expect(f.save).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
