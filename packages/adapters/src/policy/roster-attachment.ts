import type { Prisma, Run, RunLease } from "@rakazo/db";
import type { RunContext } from "../runs/assembly/run-context.js";
import { currentDirectDeliverySource } from "./roster-interactive-delivery.js";
import { usesRosterStorage } from "./rule-storage.js";

export const unverifiedRosterAttachment = {
  code: "ROSTER_VALIDATION_REQUIRED",
  error:
    "No file was attached. Rost validation and saved-file readback are required for roster drafts; files of unknown origin stay private. You can still give analysis in chat. Do not rename, zip, hand off, or start a solve to bypass a check.",
} as const;

/** An input file may be returned unchanged to the same private chat, never handed off. */
export async function sameTurnRosterInput(
  tx: Prisma.TransactionClient,
  run: Run,
  lease: RunLease,
  bytes: { hash: string; size: number; mimeType: string },
) {
  const direct = await currentDirectDeliverySource(tx, run, lease);
  const ids = direct?.source.blocks.flatMap((block) =>
    block.kind === "file" || block.kind === "image" ? [block.artifactId] : [],
  );
  if (!ids?.length) return;
  return tx.artifact.findFirst({
    where: {
      id: { in: ids },
      spaceId: run.spaceId,
      userId: run.userId,
      branchId: run.branchId,
      groupId: null,
      runId: null,
      checkpointHidden: false,
      hash: bytes.hash,
      size: bytes.size,
      mimeType: bytes.mimeType,
    },
    select: { id: true, name: true },
  });
}

/** Enforce this on the workspace owner, regardless of intent, filename, or model. */
export async function requiresManagedRosterAttachment(
  ctx: Pick<RunContext, "bot" | "tools" | "run" | "deps">,
) {
  const { bot, run, deps } = ctx;
  if (
    usesRosterStorage(ctx) ||
    (!!bot.computerId &&
      deps.hasOwnedRosterBoundary?.({
        spaceId: run.spaceId,
        userId: run.userId,
        botId: bot.id,
        computerId: bot.computerId,
      }) === true)
  )
    return true;
  // A legacy bot can lose access to policy tools in group or resumed turns.
  // Use its existing scoped review records as a durable roster signal.
  if (bot.profile !== null || bot.computer?.scope !== "dedicated") return false;
  return !!(await deps.prisma.agentWorkbenchRecord.findFirst({
    where: { spaceId: run.spaceId, botId: bot.id, kind: "policy_owner_review" },
    select: { id: true },
  }));
}
