import {
  contactReviewDoctors,
  contactReviewQueue,
  contactPresenceKey as key,
  latestContactPresence,
  pendingContactIds,
  contactPresence as presence,
  priorPresenceKey,
} from "@rakazo/adapters";
import type { HospitalInput } from "@rakazo/contracts";
import { emptyMonthlyDoctor } from "@rakazo/contracts";
import { checkRevision, guard } from "../hospital-directory.js";
import type { HospitalState, HospitalStore } from "../hospital-store.js";

export { contactReviewDoctors, contactReviewQueue, presence };
export async function missingForMonth(store: HospitalStore, state: HospitalState, month: string) {
  return [...(await pendingContactIds(store, state, month))];
}

export function requireReviewedContacts(pending: readonly string[], month: string) {
  guard(
    !pending.length,
    `Ask a manager to review the missing doctors for ${month} in Doctor Contact List first.`,
    409,
  );
}

// A historical workbook must never clear newer review decisions.
export async function markMissing(
  store: HospitalStore,
  state: HospitalState,
  month: string,
  codes: Set<string>,
) {
  const saved = await latestContactPresence(store);
  if (month < saved.month) return [];
  // Keep the latest record compatible with existing installations. Move only
  // unresolved work to a month-specific record before replacing it.
  if (
    saved.month &&
    month > saved.month &&
    saved.absent.some((id) => !saved.reviewed.includes(id))
  ) {
    await store.put(priorPresenceKey(saved.month), saved);
  }
  const absent = contactReviewDoctors(state, month).filter((d) => !codes.has(d.corpId));
  const ids = new Set(absent.map((d) => d.id));
  const reviewed = saved.month === month ? saved.reviewed.filter((id) => ids.has(id)) : [];
  const updated = { month, absent: [...ids], reviewed };
  if (JSON.stringify(updated) !== JSON.stringify(saved)) await store.put(key, updated);
  return absent.filter((d) => !reviewed.includes(d.id)).map((d) => d.id);
}

// A correction can clear reviewed identities without marking unlisted doctors missing.
export async function removeReturned(store: HospitalStore, month: string, ids: Set<string>) {
  if (!ids.size) return;
  const review = await contactReviewQueue(store, month);
  if (!review) return;
  const saved = review.queue;
  await store.put(review.key, {
    month,
    absent: saved.absent.filter((id) => !ids.has(id)),
    reviewed: saved.reviewed.filter((id) => !ids.has(id)),
  });
}

export async function resolveAbsent(
  store: HospitalStore,
  state: HospitalState,
  userId: string,
  input: HospitalInput<"resolveAbsent">,
) {
  const { month, revision, doctorId, decision } = input;
  checkRevision(state, revision);
  const review = await contactReviewQueue(store, month);
  const doctor = contactReviewDoctors(state, month).find((d) => d.id === doctorId);
  guard(
    review &&
      doctor &&
      review.queue.absent.includes(doctorId) &&
      !review.queue.reviewed.includes(doctorId),
    "This review is no longer pending.",
    409,
  );
  const before = state.months[month]?.[doctorId];
  if (decision !== "keep") {
    state.months[month] ??= {};
    state.months[month][doctorId] = { ...(before ?? emptyMonthlyDoctor), participation: decision };
  }
  review.queue.reviewed.push(doctorId);
  await store.put(review.key, review.queue);
  await store.save(
    state,
    userId,
    "resolveAbsent",
    JSON.stringify({ doctorId, month, decision, before }),
  );
  return { ok: true };
}
