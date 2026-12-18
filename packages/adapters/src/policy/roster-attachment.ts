import type { RunContext } from "../runs/assembly/run-context.js";
import { usesRosterStorage } from "./rule-storage.js";

export const unverifiedRosterAttachment = {
  code: "ROSTER_VALIDATION_REQUIRED",
  error:
    "No file was attached. This roster workspace requires managed delivery with independent Rost validation and saved-file readback. Keep the draft private and report any failed or missing check. Do not rename, zip, share through another bot, or start a new solve to get around this.",
} as const;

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
