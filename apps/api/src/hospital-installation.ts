import { managerRole, memberScope, TeamMembershipError } from "@rakazo/adapters";
import type { Actor, HospitalAppStatus } from "@rakazo/contracts";
import { z } from "zod";
import type { HospitalStore } from "./hospital-store.js";
import { HospitalError } from "./hospital-store.js";

const key = "app-installation";
const installation = z.object({ active: z.boolean(), generation: z.number().int().positive() });

export async function hospitalGeneration(store: HospitalStore): Promise<number | null> {
  const status = await store.get(key, installation);
  return status?.active ? status.generation : null;
}

// The HTTP caller holds the Space's hospital transaction lock for this entire operation.
export async function hospitalInstallation(
  store: HospitalStore,
  actor: Actor,
  action: "appStatus" | "installApp" | "uninstallApp",
): Promise<HospitalAppStatus> {
  const canManage = await memberScope(store.tx, actor.userId, store.spaceId)
    .then(({ role }) => managerRole(role))
    .catch((error: unknown) => {
      if (error instanceof TeamMembershipError)
        throw new HospitalError("Workspace unavailable", 404);
      throw error;
    });
  const current = await store.get(key, installation);
  let installed = current?.active ?? false;
  if (action !== "appStatus") {
    if (!canManage) throw new HospitalError("Space administrator access required", 403);
    const next = action === "installApp";
    if (next !== installed) {
      const generation = (current?.generation ?? 0) + 1;
      await store.put(key, { active: next, generation });
      await store.put(`${key}:${generation}`, {
        actor: actor.userId,
        at: new Date().toISOString(),
        action,
      });
      if (!next)
        await store.tx.hospitalRecord.deleteMany({
          where: {
            spaceId: store.spaceId,
            OR: ["session:", "otp:"].map((prefix) => ({
              key: { startsWith: prefix },
            })),
          },
        });
      installed = next;
    }
  }
  return {
    installed,
    canManage,
    canManageDutyRequests:
      installed &&
      (canManage || ["roster", "manager"].includes((await store.read()).roles[actor.userId] ?? "")),
  };
}
