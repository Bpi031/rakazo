import { createHash, randomUUID } from "node:crypto";
import type { CallRequestGuestView, GuestLeaveView } from "@rakazo/contracts";
import {
  callRequestGuestInput,
  firstLeaveStart,
  guestLeaveApplication,
  hospitalDoctorSchema,
  latestLeave,
} from "@rakazo/contracts";
import { z } from "zod";
import { CallRequestError } from "./call-request-error.js";
import { doctorAccount } from "./doctor-account.js";
import { saveApplication, withReasons } from "./hospital-leave.js";
import type { HospitalStore } from "./hospital-store.js";

const binding = z.object({
  doctorId: z.string(),
  corpId: z.string(),
  email: z.string(),
  version: z.string().optional(),
  registered: z.boolean(),
  leaves: z.array(z.object({ id: z.string(), version: z.number() })),
});
const guestLogin = z.union([z.literal("open"), binding]);

const conflict = () =>
  new CallRequestError(409, "Check your details or ask your manager to review your profile.");
const mismatch = () =>
  new CallRequestError(403, "Register with your own details. Sign in again to change doctors.");

// A newer version belongs to the manager. Never present the guest's previous approval as
// current or let duplicate detection disclose a change made outside the guest session.
function guestRequests(requests: GuestLeaveView["requests"], session: z.infer<typeof binding>) {
  const owned = new Map(session.leaves.map((item) => [item.id, item.version]));
  const updatedByManager: NonNullable<GuestLeaveView["updatedByManager"]> = [];
  const visible = requests.filter((request) => {
    const version = owned.get(request.id);
    if (request.doctorId !== session.doctorId || version === undefined) return false;
    if (latestLeave(request)?.version === version) return true;
    const submitted = request.versions.find((entry) => entry.version === version);
    if (submitted) updatedByManager.push({ id: request.id, submittedAt: submitted.submittedAt });
    return false;
  });
  return { visible, updatedByManager };
}

// Only construct after validating the portal token and taking the directory lock.
// A shared password and self-reported email never authorize access to personal history.
export class GuestSession {
  private readonly key: string;
  private readonly expires: Date;
  private current?: z.infer<typeof binding>;
  constructor(
    private readonly store: HospitalStore,
    token: string,
  ) {
    this.key = `guest-login:${createHash("sha256").update(token).digest("hex")}`;
    this.expires = new Date(Number(token.split(".")[0]));
  }

  async start() {
    await this.store.tx.hospitalRecord.deleteMany({
      where: {
        spaceId: this.store.spaceId,
        key: { startsWith: "guest-login:" },
        expiresAt: { lt: new Date() },
      },
    });
    await this.store.put(this.key, "open", this.expires);
  }

  async authorize() {
    const login = await this.store.get(this.key, guestLogin);
    if (!login) throw new CallRequestError(401, "Sign in to the doctor submission page");
    this.current = login === "open" ? undefined : login;
  }

  async signOut() {
    await this.store.remove(this.key);
    return { ok: true as const };
  }

  async register(raw: unknown): Promise<CallRequestGuestView> {
    const { corpId, email, confirmedName } = callRequestGuestInput.parse(raw);
    const store = this.store;
    const previous = this.current;
    if (previous && (previous.corpId !== corpId || previous.email !== email)) throw mismatch();
    const state = await store.read();
    const matching = state.doctors.filter((d) => d.corpId === corpId);
    let doctor = matching[0];
    if (previous && previous.doctorId !== doctor?.id) throw mismatch();
    if (matching.length > 1 || state.doctors.some((d) => d.id !== doctor?.id && d.email === email))
      throw conflict();
    if (!doctor) {
      doctor = hospitalDoctorSchema.parse({
        id: randomUUID(),
        corpId,
        name: confirmedName,
        email,
        aliases: [],
        position: "",
        specialty: "",
        senior: false,
        employee: false,
        active: true,
        verified: false,
        rotating: true,
      });
      state.doctors.push(doctor);
      await store.save(state, this.key, "guestRegistration", doctor.id);
    } else {
      if (!doctor.active) throw conflict();
      if (!doctor.rotating)
        throw new CallRequestError(
          403,
          "Use your personal account or contact your manager.",
          undefined,
          "profile_changed",
        );
      if (doctor.email && doctor.email !== email) throw conflict();
      if (doctor.name !== confirmedName)
        throw new CallRequestError(
          409,
          "Review the current name before registering.",
          undefined,
          "identity_changed",
        );
      if (!doctor.email) {
        doctor.email = email;
        await store.save(state, this.key, "guestRegistration", doctor.id);
      }
    }
    const version = (await doctorAccount(store, doctor.id))?.version;
    if (previous && previous.version !== version) throw mismatch();
    await store.put(
      this.key,
      {
        doctorId: doctor.id,
        corpId,
        email,
        version,
        registered: doctor.verified,
        leaves: previous?.leaves ?? [],
      },
      this.expires,
    );
    return { state: doctor.verified ? "registered" : "unverified", corpId, name: doctor.name };
  }

  async requireDoctor(corpId?: string) {
    const current = this.current;
    if (!current?.registered || (corpId && current.corpId !== corpId)) throw mismatch();
    const state = await this.store.read();
    const doctor = state.doctors.find((d) => d.id === current.doctorId);
    if (
      !doctor?.active ||
      !doctor.verified ||
      !doctor.rotating ||
      state.doctors.some((d) => d.id !== current.doctorId && d.corpId === current.corpId) ||
      doctor.corpId !== current.corpId ||
      doctor.email !== current.email ||
      current.version !== (await doctorAccount(this.store, doctor.id))?.version
    )
      throw new CallRequestError(
        409,
        "Your profile has changed. Sign in again or contact your manager.",
        undefined,
        "profile_changed",
      );
    return { doctor, state, current };
  }

  async leave(): Promise<GuestLeaveView> {
    const { state, doctor, current } = await this.requireDoctor();
    const { visible, updatedByManager } = guestRequests(state.requests, current);
    const requests = await withReasons(this.store, visible);
    return {
      doctor: {
        id: "guest",
        corpId: doctor.corpId,
        name: doctor.name,
        verified: true,
        active: true,
      },
      firstStart: firstLeaveStart(state.settings.deadlineDay),
      updatedByManager,
      requests: requests.map((r) => ({
        id: r.id,
        doctorId: "guest",
        versions: r.versions.map(
          ({ decisionWarnings: _warnings, decisionRulesVersion: _rules, ...v }) => v,
        ),
      })),
    };
  }

  async apply(raw: unknown) {
    const { state, doctor, current } = await this.requireDoctor();
    const data = guestLeaveApplication.parse(raw);
    if (
      data.requestId &&
      !current.leaves.some(
        (item) => item.id === data.requestId && item.version >= (data.expectedVersion ?? 0),
      )
    )
      throw new CallRequestError(404, "Request not found.");
    const saved = await saveApplication(
      this.store,
      state,
      this.key,
      "apply",
      data,
      doctor,
      new Set(guestRequests(state.requests, current).visible.map((item) => item.id)),
    );
    if (saved.replayed) return { ok: true as const };
    const previous = current.leaves.find((item) => item.id === saved.requestId);
    if (previous) previous.version = saved.version;
    else current.leaves.push({ id: saved.requestId, version: saved.version });
    await this.store.put(this.key, current, this.expires);
    return { ok: true as const };
  }
}
