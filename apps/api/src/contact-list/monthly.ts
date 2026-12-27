import { randomUUID } from "node:crypto";
import { contactMonths } from "@rakazo/adapters";
import type { ContactProposal, HospitalDoctor } from "@rakazo/contracts";
import { doctorAccount } from "../doctor-account.js";
import { hospitalGeneration } from "../hospital-installation.js";
import type { HospitalState, HospitalStore } from "../hospital-store.js";
import { HospitalError } from "../hospital-store.js";
import { contactReviewDoctors, contactReviewQueue, presence } from "./absence.js";

const { key, previous, read, canRepeat, directoryKey } = contactMonths;
function identity(d: HospitalDoctor) {
  return JSON.stringify([d.id, d.corpId]);
}

export async function repeatFrom(store: HospitalStore, state: HospitalState, month: string) {
  const source = await contactMonths.repeatSource(
    store,
    state,
    month,
    await hospitalGeneration(store),
  );
  return source?.months[0]?.month;
}

export async function reviewMonth(
  store: HospitalStore,
  state: HospitalState,
  draft: { month: string; generation: number; repeatPrevious?: boolean; skippedCount?: number },
  codes: Set<string>,
  complete: boolean,
) {
  const { month, generation, repeatPrevious } = draft;
  const saved = await read(store, generation);
  const queue = await presence(store, month);
  const prior = previous(month);
  if (repeatPrevious) {
    if (!saved || !canRepeat(saved, state, month) || month <= queue.month)
      throw new HospitalError(
        "Upload a complete list. The previous month is unavailable or the directory changed.",
        409,
      );
    codes = new Set(saved.codes);
  }
  const historical = month < queue.month || month < (saved?.months[0]?.month ?? "");
  const monthly: NonNullable<ContactProposal["monthly"]> = {
    status: historical ? "historical" : complete ? "record" : "incomplete",
    ...(repeatPrevious && { repeatFrom: prior }),
  };
  const priorMonths = [prior, previous(prior)].map((m) =>
    saved?.months.find((entry) => entry.month === m),
  );
  const absent: string[] = [];
  const targets: string[][] = [];
  const missing: ContactProposal["missing"] = [];
  const returned: ContactProposal["returned"] = [];
  if (!historical && (complete || draft.skippedCount === undefined)) {
    for (const d of contactReviewDoctors(state, month)) {
      const person = { name: d.name, corpId: d.corpId };
      if (codes.has(d.corpId)) {
        if (queue.absent.includes(d.id)) returned.push(person);
        continue;
      }
      const item: ContactProposal["missing"][number] = person;
      if (complete && !d.rotating) {
        const id = identity(d);
        absent.push(id);
        let consecutive = 1;
        for (const entry of priorMonths) {
          if (!entry?.absent.includes(id)) break;
          consecutive++;
        }
        item.consecutive = consecutive;
        if (consecutive === 3 && !queue.reviewed.includes(d.id)) {
          const account = await doctorAccount(store, d.id);
          if (account?.login?.corpId === d.corpId && account.login.email === d.email) {
            item.deactivateId = d.id;
            targets.push([d.id, account.version]);
          }
        }
      }
      if (!queue.reviewed.includes(d.id)) missing.push(item);
    }
  }
  return {
    monthly,
    missing,
    returned,
    codes,
    targets,
    version: saved?.version,
    months: [{ month, absent }, ...priorMonths.filter((m) => m !== undefined)],
  };
}

export async function recordMonth(
  store: HospitalStore,
  state: HospitalState,
  generation: number,
  review: Awaited<ReturnType<typeof reviewMonth>>,
) {
  await store.put(key, {
    generation,
    version: randomUUID(),
    directory: directoryKey(state),
    codes: [...review.codes],
    months: review.months,
  } satisfies contactMonths.Ledger);
}

// A fully reviewed queue may have been retired when the next month opened.
// Its omissions still count in the rolling ledger until positively corrected.
export async function correctedDoctors(
  store: HospitalStore,
  state: HospitalState,
  generation: number,
  month: string,
  codes: Set<string>,
) {
  const review = await contactReviewQueue(store, month);
  const saved = await read(store, generation);
  const absent = new Set(review?.queue.absent);
  const omissions = new Set(saved?.months.find((m) => m.month === month)?.absent);
  return contactReviewDoctors(state, month).filter(
    (d) => codes.has(d.corpId) && (absent.has(d.id) || omissions.has(identity(d))),
  );
}

// A positive sighting on a correction can break a streak, never extend it.
export async function clearOmissions(
  store: HospitalStore,
  state: HospitalState,
  generation: number,
  month: string,
  codes: Set<string>,
) {
  const saved = await read(store, generation);
  if (!saved) return;
  const entry = saved.months.find((m) => m.month === month);
  if (!entry) {
    if (
      saved.months[0]?.month === previous(month) &&
      [...codes].some((c) => !saved.codes.includes(c))
    ) {
      await store.put(key, { ...saved, directory: "", version: randomUUID() });
    }
    return;
  }
  const seen = new Set(state.doctors.filter((d) => codes.has(d.corpId)).map(identity));
  const absent = entry.absent.filter((id) => !seen.has(id));
  if (absent.length === entry.absent.length) return;
  entry.absent = absent;
  // A change to an older month does not alter the latest confirmed list.
  if (saved.months[0]?.month === month) saved.directory = "";
  await store.put(key, { ...saved, version: randomUUID() });
}
