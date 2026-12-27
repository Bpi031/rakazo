import type { AdapterContext } from "@rakazo/adapter-kit";
import { MessageBlock } from "@rakazo/contracts";
import { readMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { managerRole } from "../teams/team-policy.js";
import { memberScope, TeamMembershipError } from "../teams/team-storage.js";
import type { HospitalStore } from "./hospital-store.js";

const installation = z.object({ active: z.boolean(), generation: z.number().int().positive() });

// The caller supplies the executor's identity. Tool arguments never select a space,
// user, thread or branch, and registration is not itself an authorization to run.
export async function contactScope(store: HospitalStore, context: AdapterContext) {
  const { runId, botId, userId, spaceId } = context;
  if (!runId || !botId || spaceId !== store.spaceId || context.signal.aborted) return;
  const installed = await store.get("app-installation", installation);
  if (!installed?.active) return;
  const { tx } = store;
  const run = await tx.run.findFirst({
    where: {
      id: runId,
      userId,
      spaceId,
      botId,
      trigger: { in: ["user", "follow_up"] },
      status: "running",
      delegatedFromRunId: null,
      routineId: null,
      space: { deletingAt: null },
      bot: { userId, spaceId, archivedAt: null },
      thread: {
        spaceId,
        userId,
        botId,
        groupId: null,
        externalConversationId: null,
        helperBotId: null,
        checkpointBlocked: false,
      },
    },
    select: {
      threadId: true,
      branchId: true,
      checkpointGeneration: true,
      thread: { select: { activeBranchId: true, checkpointGeneration: true } },
      sourceMessageId: true,
    },
  });
  if (
    !run?.sourceMessageId ||
    run.thread.activeBranchId !== run.branchId ||
    run.thread.checkpointGeneration !== run.checkpointGeneration
  )
    return;
  const messages = {
    threadId: run.threadId,
    branchId: run.branchId,
    authorUserId: userId,
    role: "user",
  };
  const source = await tx.message.findFirst({
    where: { ...messages, id: run.sourceMessageId },
    select: { id: true, seq: true, blocks: true },
  });
  if (!source) return;
  const { blocks, intact } = readMessageBlocks(source);
  if (!intact || blocks.some((b) => b.kind === "channel_message")) return;
  const text = blocks
    .flatMap((b) => (b.kind === "text" && typeof b.text === "string" ? [b.text] : []))
    .join("\n")
    .trim();
  if (!text) return;
  const member = await memberScope(tx, userId, spaceId).catch((error: unknown) => {
    if (error instanceof TeamMembershipError) return null;
    throw error;
  });
  if (!member) return;
  const state = await store.read();
  if (!managerRole(member.role) && state.roles[userId] !== "manager") return;
  return {
    state,
    generation: installed.generation,
    runId,
    botId,
    userId,
    spaceId,
    messages,
    source,
    text,
  };
}

export type ContactScope = NonNullable<Awaited<ReturnType<typeof contactScope>>>;

export async function reviewFile(
  store: HospitalStore,
  scope: ContactScope,
  input: { artifactId?: string; fileName?: string },
) {
  const { source, messages, userId, spaceId, botId } = scope;
  // Prefer the newest upload. Never fall through to an older workbook when a
  // selection is ambiguous, untrusted or no longer available in this branch.
  const rows = await store.tx.message.findMany({
    where: { ...messages, seq: { lte: source.seq } },
    orderBy: { seq: "desc" },
    select: { id: true, blocks: true },
    take: 50,
  });
  for (const row of rows) {
    const { intact, blocks } = readMessageBlocks(row);
    if (!intact || blocks.some((b) => b.kind === "channel_message")) continue;
    const files = blocks.flatMap((b) => {
      if (b.kind !== "file") return [];
      const item = MessageBlock.safeParse(b).data;
      if (item?.kind !== "file" || !item.name.toLowerCase().endsWith(".xlsx")) return [];
      if (input.artifactId && input.artifactId !== item.artifactId) return [];
      if (input.fileName && input.fileName !== item.name) return [];
      return [item];
    });
    if (!files.length) continue;
    if (files.length !== 1) return;
    const selected = files[0]!;
    const file = await store.tx.artifact.findFirst({
      where: {
        id: selected.artifactId,
        spaceId,
        botId,
        userId,
        branchId: messages.branchId,
        runId: null,
        groupId: null,
        checkpointHidden: false,
        standalone: false,
        size: { gt: 0, lte: 5 * 1024 * 1024 },
      },
      select: { id: true, name: true, storageKey: true, hash: true, size: true },
    });
    if (!file || file.name !== selected.name || file.name.length > 512) return;
    return file;
  }
}
