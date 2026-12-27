import type { HospitalDoctor } from "@rakazo/contracts";
import type { HospitalState } from "./hospital-store.js";

const offset = 8 * 60 * 60 * 1000;
const monthOf = (time: number) => new Date(time + offset).toISOString().slice(0, 7);

// Keep the local time of day, clamping a month-end anniversary to its last day.
function guestExpiry(time: number) {
  const local = new Date(time + offset);
  const day = local.getUTCDate();
  local.setUTCMonth(local.getUTCMonth() + 4, 0);
  local.setUTCDate(Math.min(day, local.getUTCDate()));
  return local.getTime() - offset;
}

export type PastGuest = { doctor: HospitalDoctor; until: string; since: string };

// Use the original enrolment even when the profile has since been edited.
// The same audit trail covers older imports, manual creation and self-registration.
export function separatePastGuests(state: HospitalState, now = Date.now()) {
  const guests = new Set(state.doctors.filter((d) => d.rotating).map((d) => d.id));
  if (!guests.size) return;
  const starts = new Map<string, number>();
  for (const { action, detail, at } of state.history) {
    const time = Date.parse(at);
    if (!Number.isFinite(time)) continue;
    if (action === "guestRegistration" && guests.has(detail) && !starts.has(detail))
      starts.set(detail, time);
    if (action !== "saveDoctor" && action !== "confirmContacts") continue;
    let record: {
      doctorId: string;
      before?: Partial<HospitalDoctor>;
      after?: Partial<HospitalDoctor>;
      history?: { doctorId: string; created: boolean; rotating?: boolean }[];
    };
    try {
      record = JSON.parse(detail);
    } catch {
      continue;
    }
    if (
      action === "saveDoctor" &&
      guests.has(record?.doctorId) &&
      record.after?.rotating &&
      !record.before?.rotating
    )
      starts.set(record.doctorId, time);
    if (action === "confirmContacts" && Array.isArray(record?.history)) {
      for (const item of record.history)
        if (item?.created && item.rotating && guests.has(item.doctorId))
          starts.set(item.doctorId, time);
    }
  }
  const last = new Map(starts);
  for (const { doctorId, versions } of state.requests) {
    if (!guests.has(doctorId)) continue;
    const submitted = Date.parse(versions[0]?.submittedAt ?? "");
    if (submitted > (last.get(doctorId) ?? 0)) last.set(doctorId, submitted);
  }
  const past: PastGuest[] = [];
  state.doctors = state.doctors.filter((doctor) => {
    if (!doctor.rotating) return true;
    const time = last.get(doctor.id);
    if (!time || guestExpiry(time) > now) return true;
    past.push({
      doctor,
      since: monthOf(starts.get(doctor.id) ?? time),
      until: monthOf(guestExpiry(time)),
    });
    return false;
  });
  if (past.length) {
    state.pastGuests = past;
    state.guestStarts = new Map(Array.from(starts, ([id, at]) => [id, monthOf(at)]));
  }
}

// Past profiles stay linked to their own requests. A returning guest has a new ID.
export function doctorsForMonth(state: HospitalState, month?: string) {
  if (!month || !state.pastGuests) return state.doctors;
  const historical = state.pastGuests.filter(
    (p) => month < p.until && (month >= p.since || state.months[month]?.[p.doctor.id]),
  );
  const previousCodes = new Set(state.pastGuests.map((p) => p.doctor.corpId));
  const selected = new Map<string, PastGuest>();
  for (const item of historical) {
    const prior = selected.get(item.doctor.corpId);
    if (!prior || item.until < prior.until) selected.set(item.doctor.corpId, item);
  }
  const current = state.doctors.filter((d) => {
    if (!previousCodes.has(d.corpId)) return true;
    const start = state.guestStarts?.get(d.id);
    return !selected.has(d.corpId) && (!start || start <= month || !!state.months[month]?.[d.id]);
  });
  return [...current, ...Array.from(selected.values(), (p) => p.doctor)];
}
