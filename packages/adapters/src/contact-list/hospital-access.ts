import type { Actor } from "@rakazo/contracts";
import { managerRole } from "../teams/team-policy.js";
import { memberScope, TeamMembershipError } from "../teams/team-storage.js";
import type { HospitalState, HospitalStore } from "./hospital-store.js";
import { HospitalError } from "./hospital-store.js";

export function hospitalGuard(
  ok: unknown,
  message = "Access denied",
  status: 400 | 403 | 404 | 409 = 403,
): asserts ok {
  if (!ok) throw new HospitalError(message, status);
}

export async function hospitalAccessFor(
  store: HospitalStore,
  state: HospitalState,
  actor: Pick<Actor, "userId" | "spaceId">,
) {
  try {
    const member = await memberScope(store.tx, actor.userId, actor.spaceId);
    const admin = managerRole(member.role);
    const role = state.roles[actor.userId];
    return {
      admin,
      canManageDirectory: admin || role === "manager",
      canEdit: admin || role === "maintainer" || role === "manager",
      canReview: admin || role === "approver" || role === "manager",
      canProxy: admin || role === "approver" || role === "manager" || role === "secretary",
      canSchedule: admin || role === "roster" || role === "manager",
      canPublish: admin || role === "secretary",
      canDownload: admin || role === "roster",
    };
  } catch (err) {
    if (err instanceof TeamMembershipError)
      throw new HospitalError("Space membership required", 403);
    throw err;
  }
}
export type HospitalRights = Awaited<ReturnType<typeof hospitalAccessFor>>;
