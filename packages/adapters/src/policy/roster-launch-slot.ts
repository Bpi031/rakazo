import type { PrismaClient } from "@rakazo/db";

export const rosterLaunchKind = "roster_owned_launch";
// Restore is not evidence that a dispatched job stopped. A candidate holds the slot until
// the physical job and every requested delivery are reconciled.
export const rosterLaunchHoldingStates = [
  "reserved",
  "dispatching",
  "running",
  "watching",
  "watch_unconfirmed",
  "outcome_unknown",
  "terminal",
  "validating",
] as const;

export async function rosterLaunchSlotOccupied(
  db: Pick<PrismaClient, "agentWorkbenchRecord">,
  scope: { spaceId: string; userId: string; botId: string; threadId: string },
) {
  const { spaceId, userId, botId, threadId } = scope;
  return !!(await db.agentWorkbenchRecord.findFirst({
    where: {
      spaceId,
      userId,
      botId,
      kind: rosterLaunchKind,
      status: { in: [...rosterLaunchHoldingStates] },
      payload: { path: ["threadId"], equals: threadId },
    },
    select: { id: true },
  }));
}
