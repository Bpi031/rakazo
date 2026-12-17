import { runAsSystem, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ScheduleToolDeps } from "../schedule-tools.js";
import { scheduleOwnedRosterWatch } from "../schedule-tools.js";
import type { LaunchIntent, RosterLaunchObserver } from "./roster-launch.js";
import {
  currentOwnedRosterScope,
  pendingRosterWatch,
  reconcileRosterLaunch,
  rosterWatchRecoveryStates,
} from "./roster-launch.js";
import { rosterLaunchKind } from "./roster-launch-slot.js";

const RECOVERY_GRACE_MS = 2 * 60_000;
const RECOVERY_BATCH = 8;
const select = {
  id: true,
  spaceId: true,
  userId: true,
  botId: true,
  digest: true,
  payload: true,
  status: true,
} as const;

/** One bounded, read-only host poll per item; this service has no start or review callback. */
export function createRosterWatchRecovery(
  deps: ScheduleToolDeps,
  observerFor: (scope: LaunchIntent["scope"]) => RosterLaunchObserver | undefined,
) {
  let cursor: string | undefined;
  return async (now = new Date()) => {
    const rows = await runAsSystem("find owned roster watches needing recovery", () =>
      deps.prisma.agentWorkbenchRecord.findMany({
        where: {
          kind: rosterLaunchKind,
          status: { in: [...rosterWatchRecoveryStates] },
          updatedAt: { lte: new Date(now.getTime() - RECOVERY_GRACE_MS) },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: RECOVERY_BATCH,
        select,
      }),
    );
    cursor = rows.length === RECOVERY_BATCH ? rows.at(-1)?.id : undefined;
    for (const row of rows) {
      const candidate = pendingRosterWatch(row);
      if (!candidate) continue;
      const { scope } = candidate.intent;
      try {
        await runAsTenant({ spaceId: row.spaceId, userId: row.userId }, async () => {
          if (!(await currentOwnedRosterScope(deps.prisma, scope))) return;
          const observe = observerFor(scope);
          if (!observe) return;
          if (
            !candidate.receipt ||
            candidate.status === "reserved" ||
            candidate.status === "dispatching" ||
            candidate.status === "outcome_unknown"
          )
            await reconcileRosterLaunch(deps.prisma, scope, row.id, observe);
          // Load the authoritative receipt again, including a job that finished while
          // the original worker was disconnected. A consumed watch is never rearmed.
          const current = await deps.prisma.agentWorkbenchRecord.findFirst({
            where: {
              id: row.id,
              spaceId: row.spaceId,
              userId: row.userId,
              botId: row.botId,
              kind: rosterLaunchKind,
            },
            select,
          });
          const saved = current && pendingRosterWatch(current);
          if (
            saved?.receipt &&
            (saved.status === "running" ||
              saved.status === "terminal" ||
              saved.status === "watch_unconfirmed")
          )
            await scheduleOwnedRosterWatch(deps, saved.intent, saved.receipt);
        });
      } catch {
        // The hold survives outages or stale evidence. Do not leak paths or provider errors.
        getLogger().warn("Owned roster completion watch recovery deferred");
      }
    }
  };
}
