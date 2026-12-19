import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import { formatRosterDeliveryReply, isOfficeDeliveryBlock } from "./roster-delivery-reply.js";
import { completeRun } from "./run-complete.js";
import { createReplyState, flushProgress } from "./run-progress.js";

const hash = "f".repeat(64);
const originalFile: MessageBlock = {
  kind: "file",
  artifactId: "unchanged-attachment",
  name: "TKO Ward Assignment.xlsx",
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  size: 69000,
};
const report = [
  "**Attached Deliverables (LibreOffice & Readback Verified)**",
  "",
  "- `workspace/dec2026/TKO Ward Assignment.xlsx`: 54/54 duty rows checked under LibreOffice Calc (",
  `  \`workbook_sha256: ${hash}\`).`,
  "- /home/rakazo/workspace/roster.docx: `rost validate --solution output.json` passed.",
  "- **Warning:** two December 26 changes still need approval.",
].join("\n");

describe("roster delivery text", () => {
  it("removes verification plumbing without losing the business result or warning", () => {
    const text = formatRosterDeliveryReply(report);
    expect(text).toContain("54/54 duty rows");
    expect(text).toContain("two December 26 changes still need approval");
    expect(text).not.toMatch(/workspace\/|LibreOffice|sha256|rost validate|f{64}/i);
    expect(text).toContain("TKO Ward Assignment.xlsx");
    expect(text).toContain("roster.docx");
  });

  it("drops receipt-only text without altering real links or simple metrics", () => {
    expect(formatRosterDeliveryReply(`**sourceSha256:** ${hash}`).trim()).toBe("");
    expect(
      formatRosterDeliveryReply("Failure on 25/12. Download [original](/app/artifacts/abc)."),
    ).toBe("Failure on 25/12. Download [original](/app/artifacts/abc).");
    expect(isOfficeDeliveryBlock(originalFile)).toBe(true);
    expect(isOfficeDeliveryBlock({ kind: "text", text: originalFile.name })).toBe(false);
  });
});

async function context(profile: string | null, files: MessageBlock[]) {
  const append = vi.fn();
  const finalizeRun = vi.fn(async () => ({}));
  const run = {
    id: "run",
    spaceId: "space",
    threadId: "thread",
    botId: "bot",
    userId: "owner",
    taskId: "task",
    trigger: "user",
  };
  const deps = {
    events: { append, finalizeRun },
    prisma: {
      message: { findMany: async () => [{ id: "earlier", blocks: files }] },
      run: { updateMany: async () => ({ count: 1 }) },
      thread: {
        findUniqueOrThrow: async () => ({ nextMessageSeq: 0, historyCompactedUpToSeq: null }),
      },
    },
  };
  const reply = await createReplyState(deps as never, run as never, []);
  reply.pendingProgress = report;
  reply.assembled = report;
  reply.currentTextSegment = report;
  const ctx = {
    deps,
    run,
    runId: run.id,
    attempt: { id: "attempt" },
    workerId: "worker",
    fence: 1,
    bot: { id: run.botId, profile, computer: { scope: "dedicated" } },
    thread: { id: run.threadId, botId: run.botId, groupId: null },
    computer: { lazy: { throwIfFailed: () => {} }, checkpoint: { flush: vi.fn() } },
    state: {
      reply,
      lease: { valid: true, lastCheckAt: Date.now() },
      approval: {},
      computerUse: {},
    },
    tools: { offered: [{ name: "policy_workflow" }], approvedReplays: { assertDrained: () => {} } },
    source: {},
    memory: {},
    secrets: [],
    replyMode: "chat",
    allowSilentEmptyRun: true,
    settleRunningHelpers: async () => {},
    stopHeartbeatAfterCompletion: () => {},
  } as unknown as RunContext;
  return { ctx, append, finalizeRun };
}

it.each(["roster", null])(
  "cleans the persisted reply and stream for a %s delivery",
  async (profile) => {
    const { ctx, append, finalizeRun } = await context(profile, [originalFile]);
    await flushProgress(ctx);
    expect(append).not.toHaveBeenCalled();
    await completeRun(ctx);
    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: [{ kind: "text", text: expect.stringContaining("still need approval") }],
      }),
    );
    expect(JSON.stringify(finalizeRun.mock.calls)).not.toContain(hash);
    expect(originalFile.artifactId).toBe("unchanged-attachment");
  },
);

it.each([
  ["general", [originalFile]],
  ["roster", []],
] as const)(
  "does not change diagnostics for %s outside of roster delivery",
  async (profile, files) => {
    const { ctx, finalizeRun } = await context(profile, [...files]);
    await completeRun(ctx);
    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: [{ kind: "text", text: report }],
      }),
    );
  },
);
