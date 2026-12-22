import { createHmac } from "node:crypto";
import {
  defaultLeaveSettings,
  hospitalDoctorSchema,
  hospitalPositionSenior,
  leaveRequestSchema,
  leaveSettingsSchema,
  monthlyDoctor,
} from "@rakazo/contracts";
import { openAesGcm, sealAesGcm } from "@rakazo/core/node/aes-gcm";
import type { Prisma } from "@rakazo/db";
import { z } from "zod";

export type HospitalTx = Prisma.TransactionClient;
export class HospitalError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 503 = 400,
  ) {
    super(message);
  }
}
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
export type HospitalState = z.infer<typeof schema>;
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
  async read() {
    const state = (await this.get("directory", schema)) ?? initialState();
    for (const doctor of state.doctors) {
      doctor.senior = hospitalPositionSenior(doctor.position) ?? doctor.senior;
    }
    return state;
  }
  async save(state: HospitalState, actor: string, action: string, detail: string) {
    state.revision++;
    state.history.push({ actor, action, detail, at: new Date().toISOString() });
    await this.put("directory", schema.parse(state));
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
