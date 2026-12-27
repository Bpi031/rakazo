import { randomBytes } from "node:crypto";
import type { HospitalAction } from "@rakazo/contracts";
import { hospitalActions } from "@rakazo/contracts";
import type { z } from "zod";
import { personalDuty } from "./call-requests.js";
import type { DoctorLoginSource } from "./doctor-account.js";
import {
  authenticateDoctor,
  changeInitialPassword,
  personalDoctor,
  personalSession,
} from "./doctor-account.js";
import { guard } from "./hospital-directory.js";
import { leaveAction } from "./hospital-leave.js";
import type { HospitalStore } from "./hospital-store.js";
import { HospitalError, hashKey } from "./hospital-store.js";

// Old email sessions lack an account version and must sign in again.
const session = personalSession.nullable().catch(null);
const loginLifetime = 3600;
export type LoginEffects = { token?: string; failed?: HospitalError };
export async function doctorAction(
  store: HospitalStore,
  action: HospitalAction,
  input: unknown,
  secret: string,
  token: string,
  source: DoctorLoginSource | undefined,
  effects: LoginEffects,
) {
  const sessionKey = (value: string) => `session:${hashKey(secret, value)}`;
  async function rotateSession(binding: z.infer<typeof personalSession>) {
    if (token) await store.remove(sessionKey(token));
    effects.token = randomBytes(32).toString("hex");
    await store.put(
      sessionKey(effects.token),
      binding,
      new Date(Date.now() + loginLifetime * 1000),
    );
  }
  if (action === "doctorLogin") {
    if (!source) throw new HospitalError("Sign-in unavailable.", 503);
    const signedIn = await authenticateDoctor(
      store,
      secret,
      source,
      hospitalActions.doctorLogin.parse(input),
    );
    if (!signedIn) {
      effects.failed = new HospitalError("Incorrect Corp ID or password.", 401);
      return { ok: false };
    }
    await store.tx.hospitalRecord.deleteMany({
      where: { spaceId: store.spaceId, expiresAt: { lt: new Date() } },
    });
    await rotateSession(signedIn.binding);
    return { doctorId: signedIn.binding.doctorId, mustChange: signedIn.mustChange };
  }
  if (action === "logout") {
    if (token) await store.remove(sessionKey(token));
    effects.token = "";
    return { ok: true };
  }
  const binding = token ? await store.get(sessionKey(token), session) : null;
  if (!binding?.accountVersion) throw new HospitalError("Sign in to continue.", 401);
  const state = await store.read();
  const { doctor, credential } = await personalDoctor(store, state, binding);
  if (action === "doctorPassword") {
    const { password } = hospitalActions.doctorPassword.parse(input);
    await rotateSession(await changeInitialPassword(store, doctor, credential, password));
    return { ok: true };
  }
  guard(credential.kind === "personal", "Change your temporary password before continuing.");
  if (action === "mine" || action === "apply")
    return leaveAction(store, state, doctor.id, action, input, doctor);
  guard(!doctor.rotating, "Use the guest link for duty requests.");
  return personalDuty(store, state, doctor, action, input);
}
