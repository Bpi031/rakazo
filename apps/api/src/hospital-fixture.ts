import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { HospitalStore } from "./hospital-store.js";
export async function seedHospitalDoctors(
  db: PrismaClient,
  spaceId: string,
  doctors: { corpId: string; name: string }[],
  secret: string,
) {
  await db.$transaction(async (tx) => {
    const store = new HospitalStore(tx, spaceId, secret);
    await store.lock();
    const state = await store.read();
    for (const row of doctors)
      if (!state.doctors.some((d) => d.corpId === row.corpId))
        state.doctors.push({
          ...row,
          id: randomUUID(),
          email: "",
          specialty: "",
          aliases: [],
          position: "",
          employee: true,
          verified: true,
          senior: false,
          active: true,
        });
    await store.save(state, "fixture", "seed", "");
  });
}
