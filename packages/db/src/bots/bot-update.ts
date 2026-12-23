import { displayName } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Bot, Prisma, PrismaClient } from "../database/client.js";
import { appendEventInTransaction, THREAD_LOCK_TRANSACTION_OPTIONS } from "../threads/events.js";
import { writeBotInstructions } from "./bot-instructions.js";

type AppendEvent = typeof appendEventInTransaction;
type RememberedModelChoice = {
  userId: string;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
};

/**
 * When profile labels or instructions change, write `bot.updated` in the same
 * transaction so clients can refresh after every successful write.
 * Realtime notify stays best-effort after commit.
 */
export async function commitBotUpdate(
  options: {
    prisma: PrismaClient;
    notify: (threadId: string, seq: number) => Promise<void>;
    spaceId: string;
    threadId: string;
    botId: string;
    data: Omit<Prisma.BotUncheckedUpdateInput, "instructions"> & { instructions?: string };
    emitBotUpdated: boolean;
    rememberModelChoice?: RememberedModelChoice;
    expectedInstructions?: string;
    /** Write only while these settings hold; otherwise Prisma throws P2025. */
    expectedSettings?: Partial<
      Pick<
        Bot,
        "modelProvider" | "modelId" | "thinkingLevel" | "autoSpeak" | "voiceId" | "avatarSetPinned"
      >
    >;
    /**
     * Write only while the owner's default avatar set still equals this value, read
     * under FOR SHARE before the thread lock. A newer save of the default either
     * landed first (this update returns null and that save's pass owns the bot) or
     * waits for this transaction and lists its write before styling anything.
     */
    expectedUserAvatarSet?: { userId: string; botAvatarSet: string };
    instructionRestore?: { versionId: string; undo?: boolean };
    reason?: string;
  },
  appendEvent: AppendEvent = appendEventInTransaction,
): Promise<{ id: string; name: string; description: string } | null> {
  if (typeof options.data.name === "string") {
    options = {
      ...options,
      data: { ...options.data, name: displayName(options.data.name, "") },
    };
  }
  if (
    !options.emitBotUpdated &&
    options.data.instructions === undefined &&
    !options.instructionRestore
  ) {
    const save = (tx: Prisma.TransactionClient) =>
      tx.bot.update({
        where: { id: options.botId, ...options.expectedSettings },
        data: options.data,
        select: { id: true, name: true, description: true },
      });
    if (!options.rememberModelChoice) return save(options.prisma);
    return options.prisma.$transaction(async (tx) => {
      await rememberModelChoice(tx, options.spaceId, options.rememberModelChoice);
      return save(tx);
    });
  }

  const { instructions, ...data } = options.data;
  const committed = await options.prisma.$transaction(async (tx) => {
    // The owner's share lock comes first: a timezone save holds the user row while it
    // moves routines, and a routine wake inserts a task whose foreign key waits for the
    // thread, so thread → user closes a cycle user → routines → thread around this write.
    if (options.expectedUserAvatarSet) {
      const [owner] = await tx.$queryRaw<Array<{ botAvatarSet: string | null }>>`
        SELECT "botAvatarSet" FROM "user" WHERE id = ${options.expectedUserAvatarSet.userId} FOR SHARE`;
      if (owner?.botAvatarSet !== options.expectedUserAvatarSet.botAvatarSet) return null;
    }
    await rememberModelChoice(tx, options.spaceId, options.rememberModelChoice);
    // Event appends also lock the thread; all writers take it before the bot row.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${options.threadId} FOR UPDATE`;
    if (typeof instructions === "string" || options.instructionRestore) {
      await writeBotInstructions(tx, {
        botId: options.botId,
        instructions,
        reason: options.instructionRestore ? "Restore" : (options.reason ?? "Manual edit"),
        expectedInstructions: options.expectedInstructions,
        ...options.instructionRestore,
      });
    }
    const updated = await tx.bot.update({
      where: { id: options.botId, ...options.expectedSettings },
      data,
      select: { id: true, name: true, description: true },
    });
    const event = await appendEvent(tx, {
      spaceId: options.spaceId,
      threadId: options.threadId,
      botId: options.botId,
      type: "bot.updated",
      payload: {
        botId: updated.id,
        name: updated.name,
        description: updated.description,
      },
    });
    return { updated, seq: event.seq };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (!committed) return null;
  await options.notify(options.threadId, committed.seq).catch((error) => {
    getLogger().error("bot.updated realtime notification", error);
  });
  return committed.updated;
}

async function rememberModelChoice(
  tx: Prisma.TransactionClient,
  spaceId: string,
  choice?: RememberedModelChoice,
) {
  if (!choice) return;
  await tx.spaceMember.update({
    where: { spaceId_userId: { spaceId, userId: choice.userId } },
    data: {
      lastChatModelProvider: choice.modelProvider,
      lastChatModelId: choice.modelId,
      lastChatModelThinkingLevel: choice.thinkingLevel,
    },
    select: { id: true },
  });
}

export function botProfileLabelsChanged(input: {
  name?: unknown;
  description?: unknown;
  color?: unknown;
  avatarSet?: unknown;
}): boolean {
  return (
    input.name !== undefined ||
    input.description !== undefined ||
    input.color !== undefined ||
    input.avatarSet !== undefined
  );
}
