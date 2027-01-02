import type { AdapterContext } from "@rakazo/adapter-kit";
import { readMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { contactReviewRun } from "../contact-list/contact-scope.js";
import { hospitalAccessFor } from "../contact-list/hospital-access.js";
import type { HospitalStore } from "../contact-list/hospital-store.js";
import { HospitalError } from "../contact-list/hospital-store.js";

const installation = z.object({ active: z.boolean(), generation: z.number().int().positive() });

export async function leaveScope(store: HospitalStore, context: AdapterContext) {
  const { runId, botId, userId, spaceId } = context;
  if (!runId || !botId || spaceId !== store.spaceId || context.signal.aborted) return;
  const installed = await store.get("app-installation", installation);
  if (!installed?.active) return;
  const run = await contactReviewRun(store, runId, userId, botId);
  if (!run?.sourceMessageId) return;
  const source = await store.tx.message.findFirst({
    where: {
      id: run.sourceMessageId,
      threadId: run.threadId,
      branchId: run.branchId,
      authorUserId: userId,
      role: "user",
    },
    select: { id: true, blocks: true },
  });
  if (!source) return;
  const { blocks, intact } = readMessageBlocks(source);
  if (!intact || blocks.some((block) => block.kind === "channel_message")) return;
  if (
    !blocks.some(
      (block) => block.kind === "text" && typeof block.text === "string" && block.text.trim(),
    )
  )
    return;
  const state = await store.read();
  const rights = await hospitalAccessFor(store, state, { userId, spaceId }).catch(
    (error: unknown) => {
      if (error instanceof HospitalError && error.status === 403) return null;
      throw error;
    },
  );
  if (!rights?.canProxy) return;
  return {
    state,
    rights,
    generation: installed.generation,
    runId,
    botId,
    userId,
    spaceId,
    threadId: run.threadId,
    branchId: run.branchId,
    checkpointGeneration: run.checkpointGeneration,
    sourceMessageId: run.sourceMessageId,
  };
}

export type LeaveScope = NonNullable<Awaited<ReturnType<typeof leaveScope>>>;
