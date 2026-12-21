import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { signInCodeEmail } from "@rakazo/auth";
import type { HospitalAction } from "@rakazo/contracts";
import { hospitalActions } from "@rakazo/contracts";
import { z } from "zod";
import { guard } from "./hospital-directory.js";
import { leaveAction } from "./hospital-leave.js";
import type { HospitalStore } from "./hospital-store.js";
import { HospitalError, hashKey } from "./hospital-store.js";

const challenge = z.object({
  digest: z.string(),
  attempts: z.number(),
  sent: z.number(),
  corpId: z.string().optional(),
});
const session = z.object({
  email: z.string(),
  corpId: z.string().optional(),
  doctorId: z.string().optional(),
});
const rate = z.object({ count: z.number(), start: z.number() });
const loginLifetime = 3600;
export type LoginEffects = { token?: string; send?: () => Promise<void>; failed?: HospitalError };
export async function doctorAction(
  store: HospitalStore,
  action: HospitalAction,
  input: unknown,
  options: { domain?: string; secret: string; email?: TransactionalEmailProvider },
  token: string,
  ip: string,
  effects: LoginEffects,
) {
  const now = Date.now();
  const sessionKey = (value: string) => `session:${hashKey(options.secret, value)}`;
  const mailKey = (mail: string) => `otp:${hashKey(options.secret, mail)}`;
  if (action === "sendCode") {
    const { email, corpId } = hospitalActions.sendCode.parse(input);
    const sender = options.email;
    if (!sender || !options.domain)
      throw new HospitalError(
        "Leave email verification is not configured. Contact the administrator.",
        503,
      );
    guard(
      email.split("@")[1] === options.domain.toLowerCase(),
      "Use your institutional email.",
      400,
    );
    await store.tx.hospitalRecord.deleteMany({
      where: { spaceId: store.spaceId, expiresAt: { lt: new Date() } },
    });
    const key = mailKey(email);
    const previous = await store.get(key, challenge);
    if (previous && previous.sent > now - 60_000)
      throw new HospitalError("Wait a minute before requesting another code.", 429);
    for (const [bucket, limit] of [
      [`ip:${ip}`, 50],
      [`address:${email}`, 6],
    ] as const) {
      const slot = `rate:${hashKey(options.secret, bucket)}`;
      const value = (await store.get(slot, rate)) ?? { count: 0, start: now };
      if (value.count >= limit) throw new HospitalError("Too many requests. Try again later.", 429);
      await store.put(slot, { ...value, count: value.count + 1 }, new Date(value.start + 3600000));
    }
    const code = randomInt(1000000).toString().padStart(6, "0");
    await store.put(
      key,
      { corpId, sent: now, digest: hashKey(options.secret, key + code), attempts: 0 },
      new Date(now + 600000),
    );
    effects.send = async () => sender.send(await signInCodeEmail(email, code));
    return { ok: true };
  }
  if (action === "logout") {
    if (token) await store.remove(sessionKey(token));
    effects.token = "";
    return { ok: true };
  }
  if (action === "verifyCode") {
    const { email, code } = hospitalActions.verifyCode.parse(input);
    const key = mailKey(email);
    const proof = await store.get(key, challenge);
    if (
      !proof ||
      !timingSafeEqual(Buffer.from(proof.digest), Buffer.from(hashKey(options.secret, key + code)))
    ) {
      if (proof) {
        if (proof.attempts >= 4) await store.remove(key);
        else
          await store.put(
            key,
            { ...proof, attempts: proof.attempts + 1 },
            new Date(proof.sent + 600000),
          );
      }
      effects.failed = new HospitalError("Invalid or expired code.", 401);
      return { ok: false };
    }
    await store.remove(key);
    const state = await store.read();
    const person = state.doctors.find((d) => d.email === email);
    if (
      person &&
      (!person.active ||
        (proof.corpId && proof.corpId !== person.corpId) ||
        (state.bindings[person.id] !== email && !proof.corpId))
    ) {
      effects.failed = new HospitalError(
        "Check your Corp ID. Include it on first sign-in or after an email change.",
        403,
      );
      return { ok: false };
    }
    if (person && state.bindings[person.id] !== email) {
      state.bindings[person.id] = email;
      await store.save(state, person.id, "bind", person.id);
    }
    if (token) await store.remove(sessionKey(token));
    effects.token = randomBytes(32).toString("hex");
    await store.put(
      sessionKey(effects.token),
      { email, corpId: proof.corpId, doctorId: person?.id },
      new Date(now + loginLifetime * 1000),
    );
    return { ok: true, needsRegistration: !person };
  }
  const binding = token ? await store.get(sessionKey(token), session) : null;
  if (!binding) throw new HospitalError("Sign in to continue.", 401);
  const state = await store.read();
  if (action === "register") {
    const data = hospitalActions.register.parse(input);
    const corpId = binding.corpId ?? data.corpId;
    guard(corpId && (!data.corpId || corpId === data.corpId), "Check your Corp ID.", 400);
    guard(
      !binding.doctorId && !state.doctors.some((d) => d.email === binding.email),
      "Already registered. Sign in again.",
      409,
    );
    // A claimed code alone never gives access to someone else's records.
    const id = randomUUID();
    state.doctors.push({
      id,
      email: binding.email,
      corpId,
      name: data.alias,
      aliases: [data.alias],
      employee: data.employee,
      active: true,
      verified: false,
      senior: false,
      position: "",
      specialty: "",
    });
    state.bindings[id] = binding.email;
    await store.save(state, id, "register", id);
    await store.put(
      sessionKey(token),
      { ...binding, doctorId: id, corpId },
      new Date(now + loginLifetime * 1000),
    );
    return { ok: true };
  }
  const doctor = state.doctors.find(
    (d) =>
      d.id === binding.doctorId &&
      d.email === binding.email &&
      state.bindings[d.id] === d.email &&
      d.active,
  );
  if (!doctor) throw new HospitalError("Complete registration or sign in again.", 401);
  return leaveAction(store, state, doctor.id, action, input, doctor);
}
