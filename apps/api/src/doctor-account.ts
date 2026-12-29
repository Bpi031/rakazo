import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { DoctorCredential, HospitalDoctor, HospitalInput } from "@rakazo/contracts";
import { z } from "zod";
import type { HospitalState, HospitalStore } from "./hospital-store.js";
import { HospitalError, hashKey } from "./hospital-store.js";

const credential = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("initial"), expires: z.number(), digest: z.string() }),
  z.object({ kind: z.literal("personal"), salt: z.string(), digest: z.string() }),
]);
const account = z.object({
  version: z.string(),
  personalOnly: z.boolean().optional(),
  login: z.object({ corpId: z.string(), email: z.string(), credential }).nullable(),
});
type Account = z.infer<typeof account>;
const accountKey = (doctorId: string) => `doctor-account:${doctorId}`;
export const personalSession = z.object({ doctorId: z.string(), accountVersion: z.string() });
export const doctorAccount = (store: HospitalStore, doctorId: string) =>
  store.get(accountKey(doctorId), account);

function eligible(doctor: HospitalDoctor) {
  return doctor.active && doctor.verified && !doctor.rotating;
}

// Account writes replace the sealed record, including when the doctor completes activation.
// A manager's review should expire on that change, not on unrelated Leave or Duty requests.
export async function passwordReviewKeys(store: HospitalStore, doctors: readonly HospitalDoctor[]) {
  const targets = doctors.filter(eligible);
  if (!targets.length) return {};
  const records = await store.tx.hospitalRecord.findMany({
    where: { spaceId: store.spaceId, key: { in: targets.map((d) => accountKey(d.id)) } },
    select: { key: true, value: true },
  });
  const versions = new Map(records.map(({ key, value }) => [key, value]));
  return Object.fromEntries(
    targets.map(({ id, name, corpId, email }) => [
      id,
      createHash("sha256")
        .update(JSON.stringify([store.spaceId, id, name, corpId, email]))
        .update(versions.get(accountKey(id)) ?? "")
        .digest("hex"),
    ]),
  );
}

// Initial credentials are random 192-bit, time-limited activation tokens.
// Only the one response to the issuing manager carries the plaintext.
const initialDigest = (value: string) => createHash("sha256").update(value).digest("hex");
async function issue(store: HospitalStore, doctor: HospitalDoctor): Promise<DoctorCredential> {
  const password = randomBytes(24).toString("base64url");
  const { id: doctorId, corpId, email } = doctor;
  const credentials: Account = {
    version: randomUUID(),
    personalOnly: true,
    login: {
      corpId,
      email,
      credential: {
        kind: "initial",
        digest: initialDigest(password),
        expires: Date.now() + 7 * 86400000,
      },
    },
  };
  await store.put(accountKey(doctorId), credentials);
  return { doctorId, corpId, password };
}

// Keep an invalidation marker even if the doctor previously used only email sign-in.
// Re-enabling the same email later must not restore a previous session.
export async function revokeDoctorAccount(store: HospitalStore, doctorId: string) {
  const current = await doctorAccount(store, doctorId);
  await store.put(accountKey(doctorId), {
    version: randomUUID(),
    login: null,
    personalOnly: current?.personalOnly,
  });
}

export async function provisionDoctorAccounts(
  store: HospitalStore,
  state: HospitalState,
  changedIds: readonly string[],
) {
  const changed = new Set(changedIds);
  const issued: DoctorCredential[] = [];
  for (const doctor of state.doctors) {
    if (!changed.has(doctor.id) || !eligible(doctor)) continue;
    if ((await doctorAccount(store, doctor.id))?.login) continue;
    issued.push(await issue(store, doctor));
  }
  return issued;
}

export async function resetDoctorPassword(
  store: HospitalStore,
  state: HospitalState,
  actorId: string,
  input: HospitalInput<"resetDoctorPassword">,
) {
  const doctor = state.doctors.find((d) => d.id === input.doctorId);
  if (!doctor || !eligible(doctor))
    throw new HospitalError("Choose an active, verified, non-rotating doctor.", 409);
  // Completing first sign-in changes only the account. A legacy directory revision
  // cannot prove that a manager has reviewed the doctor's new personal password state.
  const current = input.reviewKey
    ? (await passwordReviewKeys(store, [doctor]))[doctor.id] === input.reviewKey
    : state.revision === input.revision &&
      (await doctorAccount(store, doctor.id))?.login?.credential.kind !== "personal";
  if (!current) throw new HospitalError("Refresh the contact list before issuing a password.", 409);
  const result = await issue(store, doctor);
  await store.save(state, actorId, "resetDoctorPassword", doctor.id);
  return result;
}

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function personalDoctor(
  store: HospitalStore,
  state: HospitalState,
  binding: z.infer<typeof personalSession>,
) {
  const doctor = state.doctors.find((d) => d.id === binding.doctorId);
  const record = await doctorAccount(store, binding.doctorId);
  const login = record?.login;
  if (
    !doctor ||
    !eligible(doctor) ||
    !login ||
    record.version !== binding.accountVersion ||
    login.corpId !== doctor.corpId ||
    login.email !== doctor.email
  )
    throw new HospitalError("Sign in to continue.", 401);
  return { doctor, credential: login.credential };
}

export async function changeInitialPassword(
  store: HospitalStore,
  doctor: HospitalDoctor,
  previous: z.infer<typeof credential>,
  password: string,
) {
  if (previous.kind !== "initial" || previous.expires <= Date.now())
    throw new HospitalError("Sign in again with a temporary password.", 401);
  if (
    timingSafeEqual(
      Buffer.from(initialDigest(password), "hex"),
      Buffer.from(previous.digest, "hex"),
    )
  )
    throw new HospitalError("Choose a different password.", 400);
  const salt = randomBytes(16).toString("hex");
  const digest = (await derive(password, salt)).toString("hex");
  const version = randomUUID();
  const next: Account = {
    version,
    personalOnly: true,
    login: {
      corpId: doctor.corpId,
      email: doctor.email,
      credential: { kind: "personal", salt, digest },
    },
  };
  await store.put(accountKey(doctor.id), next);
  return { doctorId: doctor.id, accountVersion: version };
}

const failures = z.object({ count: z.number(), start: z.number() });
const windowMs = 10 * 60 * 1000;

export type DoctorLoginSource = { ip: string; browserId: string };

export class DoctorLoginLimited extends HospitalError {
  constructor(readonly retryAfterSeconds: number) {
    super("Too many sign-in attempts. Try again later.", 429);
  }
}

// Return null to commit failed-attempt counters under the Space lock.
export async function authenticateDoctor(
  store: HospitalStore,
  secret: string,
  { ip, browserId }: DoctorLoginSource,
  input: HospitalInput<"doctorLogin">,
) {
  const { corpId, password } = input;
  const now = Date.now();
  const state = await store.read();
  const doctor = state.doctors.find((d) => d.corpId === corpId && eligible(d));
  const record = doctor ? await doctorAccount(store, doctor.id) : null;
  const buckets = [];
  let blockedUntil = 0;
  for (const [source, limit] of [
    [`corp:${corpId}:${record?.version ?? ""}`, 5],
    [`browser:${store.spaceId}:${browserId}`, 10],
    [`ip:${ip}`, 50],
    ["space", 180],
  ] as const) {
    const key = `doctor-failures:${hashKey(secret, source)}`;
    const rate = (await store.get(key, failures)) ?? { count: 0, start: now };
    if (rate.count >= limit) blockedUntil = Math.max(blockedUntil, rate.start + windowMs);
    buckets.push({ key, rate });
  }
  // Report the longest remaining wait. A blocked login never extends any window.
  if (blockedUntil > now) throw new DoctorLoginLimited(Math.ceil((blockedUntil - now) / 1000));
  const login = record?.login;
  const current = login?.credential;
  // Unknown, temporary and permanent logins perform the same password work.
  const derived = await derive(
    password,
    current?.kind === "personal" ? current.salt : randomBytes(16).toString("hex"),
  );
  const actual =
    current?.kind === "initial" ? Buffer.from(initialDigest(password), "hex") : derived;
  const matches = timingSafeEqual(
    actual,
    current ? Buffer.from(current.digest, "hex") : Buffer.alloc(32),
  );
  if (
    !matches ||
    !doctor ||
    !login ||
    !current ||
    login.corpId !== corpId ||
    login.email !== doctor.email ||
    (current.kind === "initial" && current.expires <= Date.now())
  ) {
    for (const { key, rate } of buckets) {
      await store.put(
        key,
        { count: rate.count + 1, start: rate.start },
        new Date(rate.start + windowMs),
      );
    }
    return null;
  }
  // A successful login clears its own account only, not shared browser or network counters.
  await store.remove(buckets[0]!.key);
  return {
    binding: { doctorId: doctor.id, accountVersion: record.version },
    mustChange: current.kind === "initial",
  };
}
