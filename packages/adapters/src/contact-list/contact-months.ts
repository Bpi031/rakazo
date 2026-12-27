import { createHash } from "node:crypto";
import type { ContactChange } from "@rakazo/contracts";
import { hospitalDoctorSchema } from "@rakazo/contracts";
import { z } from "zod";
import type { HospitalState, HospitalStore } from "./hospital-store.js";
import { contactPresence } from "./hospital-store.js";

// One sealed record per app installation. The rotation review queue is not attendance
// evidence: it also contains partial legacy data and can be dismissed by the manager.
export const key = "contact-list-months";
const schema = z.object({
  generation: z.number(),
  version: z.uuid(),
  directory: z.string(),
  codes: z.array(z.string()),
  months: z.array(z.object({ month: z.string(), absent: z.array(z.string()) })).max(3),
});
export type Ledger = z.infer<typeof schema>;

export function previous(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 7);
}
export function directoryKey(state: HospitalState) {
  // The store persists only true Guest flags. A new personal account has rotating:
  // false until the next read, when that field is absent.
  return createHash("sha256")
    .update(
      JSON.stringify(
        state.doctors.map((d) =>
          hospitalDoctorSchema.parse({ ...d, rotating: d.rotating || undefined }),
        ),
      ),
    )
    .digest("hex");
}
// Pin the registrations (including missing ones), not editable monthly fields.
// The manager can reload a fresh field diff, but must not silently switch doctors.
export function registrationKey(state: HospitalState, changes: ContactChange[]) {
  const codes = new Set(changes.map((c) => c.corpId));
  const targets = state.doctors
    .filter((d) => codes.has(d.corpId))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((d) => [d.corpId, d.id, d.active, d.verified, !!d.rotating]);
  return createHash("sha256").update(JSON.stringify(targets)).digest("hex");
}
export async function read(store: HospitalStore, generation: number | null) {
  const saved = await store.get(key, schema);
  return saved?.generation === generation ? saved : null;
}
export function canRepeat(saved: Ledger | null, state: HospitalState, month: string) {
  return saved?.months[0]?.month === previous(month) && saved.directory === directoryKey(state);
}

export async function repeatSource(
  store: HospitalStore,
  state: HospitalState,
  month: string,
  generation: number | null,
) {
  const saved = await read(store, generation);
  return canRepeat(saved, state, month) && month > (await contactPresence(store, month)).month
    ? saved
    : undefined;
}
