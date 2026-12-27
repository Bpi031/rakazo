import { createHmac } from "node:crypto";
import {
  defaultLeaveSettings,
  emptyMonthlyDoctor,
  hospitalDoctorSchema,
  hospitalPositionSenior,
  leaveRequestSchema,
  leaveSettingsSchema,
  monthlyDoctor,
} from "@rakazo/contracts";
import { openAesGcm, sealAesGcm } from "@rakazo/core/node/aes-gcm";
import type { Prisma } from "@rakazo/db";
import { z } from "zod";
import type { PastGuest } from "./guest-history.js";
import { doctorsForMonth, separatePastGuests } from "./guest-history.js";

export type HospitalTx = Prisma.TransactionClient;
export class HospitalError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 503 = 400,
  ) {
    super(message);
  }
}

export { doctorsForMonth };

const schema = z.object({
  bindings: z.record(z.string(), z.string()).default({}),
  revision: z.number().int(),
  doctors: z.array(hospitalDoctorSchema),
  months: z.record(z.string(), z.record(z.string(), monthlyDoctor)),
  requests: z.array(leaveRequestSchema),
  settings: leaveSettingsSchema,
  separate: z.array(z.string()),
  roles: z.record(
    z.string(),
    z.enum(["maintainer", "approver", "manager", "secretary", "roster", "none"]),
  ),
  history: z.array(
    z.object({ actor: z.string(), at: z.string(), action: z.string(), detail: z.string() }),
  ),
});
export type HospitalState = z.infer<typeof schema> & {
  pastGuests?: PastGuest[];
  guestStarts?: Map<string, string>;
};
const contactPresenceSchema = z.object({
  month: z.string(),
  absent: z.array(z.string()),
  reviewed: z.array(z.string()),
});
export const contactPresenceKey = "contact-list-presence";
export const priorPresenceKey = (month: string) => `${contactPresenceKey}:${month}`;
export async function latestContactPresence(store: HospitalStore) {
  return (
    (await store.get(contactPresenceKey, contactPresenceSchema)) ?? {
      month: "",
      absent: [],
      reviewed: [],
    }
  );
}
export async function contactPresence(store: HospitalStore, month: string) {
  const saved = await latestContactPresence(store);
  // Omission history identifies returning doctors. A decision only covers the reviewed month.
  return saved.month === month ? saved : { ...saved, reviewed: [] };
}
// Never use the latest month's pending decisions as the review for a different month.
export async function contactReviewQueue(store: HospitalStore, month: string) {
  const latest = await latestContactPresence(store);
  if (latest.month === month) return { key: contactPresenceKey, queue: latest };
  if (latest.month < month) return null;
  const key = priorPresenceKey(month);
  const queue = await store.get(key, contactPresenceSchema);
  return queue?.month === month ? { key, queue } : null;
}
// Historical Guest profiles are read-only. A later registration with the same
// corporate ID is not a substitute for the doctor in the selected month.
export function contactReviewDoctors(state: HospitalState, month: string) {
  const visible = new Set(doctorsForMonth(state, month).map((d) => d.id));
  return state.doctors.filter((d) => d.active && d.verified && visible.has(d.id));
}
export async function pendingContactIds(store: HospitalStore, state: HospitalState, month: string) {
  const saved = await contactReviewQueue(store, month);
  if (!saved) return new Set<string>();
  const missing = new Set(saved.queue.absent);
  for (const id of saved.queue.reviewed) missing.delete(id);
  return new Set(
    contactReviewDoctors(state, month)
      .filter((d) => missing.has(d.id))
      .map((d) => d.id),
  );
}
// Older readers treat every stored month row as confirmed and reject blank participation.
const unconfirmedRows = z.array(
  monthlyDoctor.omit({ participation: true }).extend({ month: z.string(), doctorId: z.string() }),
);
export function initialState(): HospitalState {
  return {
    bindings: {},
    revision: 0,
    doctors: [],
    months: {},
    requests: [],
    settings: defaultLeaveSettings,
    separate: [],
    roles: {},
    history: [],
  };
}
export const hashKey = (secret: string, value: string) =>
  createHmac("sha256", secret).update(`hospital/v1/${value}`).digest("hex");
export class HospitalStore {
  private key: Buffer;
  constructor(
    readonly tx: HospitalTx,
    readonly spaceId: string,
    secret: string,
  ) {
    this.key = Buffer.from(hashKey(secret, `storage/${spaceId}`), "hex");
  }
  async lock() {
    await this.tx
      .$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hospital:${this.spaceId}`}, 0))`;
  }
  async get<T>(key: string, format: z.ZodType<T>): Promise<T | null> {
    const record = await this.tx.hospitalRecord.findUnique({
      where: { spaceId_key: { spaceId: this.spaceId, key } },
    });
    if (!record || (record.expiresAt && record.expiresAt <= new Date())) return null;
    const plain = openAesGcm(record.value, this.key, Buffer.from(key));
    if (!plain) throw new HospitalError("Unable to read the protected record", 503);
    return format.parse(JSON.parse(plain.toString("utf8")));
  }
  async put(key: string, content: unknown, expiresAt: Date | null = null) {
    const value = new Uint8Array(
      sealAesGcm(Buffer.from(JSON.stringify(content)), this.key, Buffer.from(key)),
    );
    const spaceId = this.spaceId;
    await this.tx.hospitalRecord.upsert({
      where: { spaceId_key: { spaceId, key } },
      create: { spaceId, key, value, expiresAt },
      update: { value, expiresAt },
    });
  }
  async remove(key: string) {
    await this.tx.hospitalRecord.deleteMany({ where: { spaceId: this.spaceId, key } });
  }
  async read(): Promise<HospitalState> {
    const state = (await this.get("directory", schema)) ?? initialState();
    const deadline = await this.get("leave-deadline", z.number().int().min(1).max(31));
    if (deadline) state.settings = { ...state.settings, deadlineDay: deadline };
    const rotating = new Set((await this.get("rotating-doctors", z.array(z.string()))) ?? []);
    for (const doctor of state.doctors) {
      if (rotating.has(doctor.id)) doctor.rotating = true;
      doctor.senior = hospitalPositionSenior(doctor.position) ?? doctor.senior;
    }
    const partial = await this.get("unconfirmed-roster", unconfirmedRows);
    if (partial?.length) {
      const doctors = new Set(state.doctors.map((d) => d.id));
      for (const { month, doctorId, team, priority, eligibleCall } of partial) {
        if (!doctors.has(doctorId)) continue;
        // A legacy writer may since have set participation or filled some of these fields.
        state.months[month] ??= {};
        const rows = state.months[month];
        rows[doctorId] ??= { ...emptyMonthlyDoctor };
        const row = rows[doctorId];
        row.team ||= team;
        row.priority ||= priority;
        row.eligibleCall ||= eligibleCall;
      }
    }
    separatePastGuests(state);
    return state;
  }
  async save(state: HospitalState, actor: string, action: string, detail: string) {
    state.revision++;
    state.history.push({ actor, action, detail, at: new Date().toISOString() });
    // Older API instances strictly validate doctor profiles during a rolling update.
    const persisted = schema.parse({
      ...state,
      doctors: [...state.doctors, ...(state.pastGuests ?? []).map((p) => p.doctor)],
    });
    // Previous readers use a strict settings schema.
    if (action === "settings") {
      if (persisted.settings.deadlineDay)
        await this.put("leave-deadline", persisted.settings.deadlineDay);
      else await this.remove("leave-deadline");
    }
    delete persisted.settings.deadlineDay;
    const rotating = persisted.doctors.filter((d) => d.rotating).map((d) => d.id);
    for (const doctor of persisted.doctors) delete doctor.rotating;
    const partial: z.infer<typeof unconfirmedRows> = [];
    for (const [month, rows] of Object.entries(persisted.months)) {
      for (const [doctorId, row] of Object.entries(rows)) {
        const { participation, ...fields } = row;
        if (participation) continue;
        partial.push({ month, doctorId, ...fields });
        delete rows[doctorId];
      }
    }
    await this.put("unconfirmed-roster", partial);
    await this.put("rotating-doctors", rotating);
    await this.put("directory", persisted);
  }
}
export async function findHospitalDoctor(
  tx: HospitalTx,
  spaceId: string,
  corpId: string,
  secret: string,
) {
  const state = await new HospitalStore(tx, spaceId, secret).read();
  const doctor = state.doctors.find(
    (d) => d.verified && d.active && d.corpId === corpId.trim().toUpperCase(),
  );
  return doctor ? { name: doctor.name, corpId: doctor.corpId } : null;
}
