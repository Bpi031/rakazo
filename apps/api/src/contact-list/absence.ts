import type { HospitalInput } from "@rakazo/contracts";
import { emptyMonthlyDoctor } from "@rakazo/contracts";
import { z } from "zod";
import { revokeDoctorAccount } from "../doctor-account.js";
import { checkRevision, guard } from "../hospital-directory.js";
import type { HospitalState, HospitalStore } from "../hospital-store.js";

const key = "contact-list-presence";
const schema = z.object({
  month: z.string(),
  absent: z.array(z.string()),
  reviewed: z.array(z.string()),
});
export async function presence(store: HospitalStore, month: string) {
  const saved = (await store.get(key, schema)) ?? { month: "", absent: [], reviewed: [] };
  // Omission history identifies returning doctors. A decision only covers the reviewed month.
  return saved.month === month ? saved : { ...saved, reviewed: [] };
}
export async function missingForMonth(store: HospitalStore, state: HospitalState, month: string) {
  const saved = await presence(store, month);
  if (saved.month !== month) return [];
  const missing = new Set(saved.absent);
  for (const id of saved.reviewed) missing.delete(id);
  return state.doctors.filter((d) => d.active && d.verified && missing.has(d.id)).map((d) => d.id);
}

// A historical workbook must never clear newer review decisions.
export async function markMissing(
  store: HospitalStore,
  state: HospitalState,
  month: string,
  codes: Set<string>,
) {
  const saved = await presence(store, month);
  if (month < saved.month) return [];
  const absent = state.doctors.filter((d) => d.active && d.verified && !codes.has(d.corpId));
  const ids = new Set(absent.map((d) => d.id));
  const reviewed = saved.reviewed.filter((id) => ids.has(id));
  const updated = { month, absent: [...ids], reviewed };
  if (JSON.stringify(updated) !== JSON.stringify(saved)) await store.put(key, updated);
  return absent.filter((d) => !reviewed.includes(d.id)).map((d) => d.id);
}

export async function resolveAbsent(
  store: HospitalStore,
  state: HospitalState,
  userId: string,
  input: HospitalInput<"resolveAbsent">,
) {
  const { month, revision, doctorId, decision } = input;
  checkRevision(state, revision);
  const saved = await presence(store, month);
  const doctor = state.doctors.find((d) => d.id === doctorId && d.verified && d.active);
  guard(
    doctor &&
      saved.month === month &&
      saved.absent.includes(doctorId) &&
      !saved.reviewed.includes(doctorId),
    "This review is no longer pending.",
    409,
  );
  const before = state.months[month]?.[doctorId];
  if (decision === "remove") {
    doctor.active = false;
    delete state.bindings[doctorId];
    await revokeDoctorAccount(store, doctorId);
  } else if (decision !== "keep") {
    state.months[month] ??= {};
    state.months[month][doctorId] = { ...(before ?? emptyMonthlyDoctor), participation: decision };
  }
  saved.reviewed.push(doctorId);
  await store.put(key, saved);
  await store.save(
    state,
    userId,
    "resolveAbsent",
    JSON.stringify({ doctorId, month, decision, before }),
  );
  return { ok: true };
}
