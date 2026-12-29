import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { managerRole, memberScope, TeamMembershipError } from "@rakazo/adapters";
import type {
  Actor,
  CallRequestDoctorView,
  CallRequestInput,
  CallRequestManagerView,
  CallRequestPortal,
  CallRequestPortalPassword,
  CallRequestPortalSignIn,
  CallRequestPortalView,
  CallRequestPublicRow,
  CallRequestPublicView,
  CallRequestRow,
  CallRequestSubmitted,
  HospitalAction,
  HospitalDoctor,
} from "@rakazo/contracts";
import {
  callRequestInput,
  callRequestKind,
  callRequestMonth,
  callRequestPortalInput,
  callRequestPortalPasswordInput,
  callRequestPortalSignInInput,
  callRequestRemovalInput,
  callRequestWithdrawalInput,
  hospitalActions,
} from "@rakazo/contracts";
import { openAesGcm, sealAesGcm } from "@rakazo/core/node/aes-gcm";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { z } from "zod";

import { CallRequestError } from "./call-request-error.js";
import { GuestSession } from "./guest-session.js";
import { hospitalGeneration } from "./hospital-installation.js";
import type { HospitalState } from "./hospital-store.js";
import { doctorsForMonth, HospitalError, HospitalStore } from "./hospital-store.js";

type Tx = Prisma.TransactionClient;
const CALL_REQUEST_MONTHLY_LIMIT = 5;
const PORTAL_SESSION_MS = 12 * 60 * 60 * 1000;
const PORTAL_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const PORTAL_LOGIN_FAILURES = 120;
const PORTAL_LOGIN_FAILURES_PER_IP = 20;
const PORTAL_LOGIN_FAILURES_PER_BROWSER = 5;
const PORTAL_ID_PATTERN = /^[a-f0-9]{48}$/;
const PORTAL_SESSION_PATTERN = /^(\d{13})\.([a-f0-9]{32})\.([a-f0-9]{64})$/;
type StoredPortal = CallRequestPortal & { ownerUserId: string; passwordCiphertext: string };
type PortalScope = Pick<StoredPortal, "id" | "spaceId"> & { session: GuestSession };

export { CallRequestError };

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function matches(first: string, second: string) {
  return timingSafeEqual(
    Buffer.from(hashToken(first), "hex"),
    Buffer.from(hashToken(second), "hex"),
  );
}

function portalDto(portal: StoredPortal): CallRequestPortal {
  const { id, spaceId, username } = portal;
  return { id, spaceId, username };
}

function portalLoginPrefix(portalId: string) {
  return `call-request-portal:${portalId}:`;
}

function credentialsError() {
  return new CallRequestError(401, "Incorrect username or password");
}

function missingPortalSession() {
  return new CallRequestError(401, "Sign in to the doctor submission page");
}

async function requireSpace(prisma: Pick<PrismaClient, "space">, spaceId: string) {
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { deletingAt: true },
  });
  if (!space || space.deletingAt) throw new CallRequestError(404, "Call requests are unavailable");
}

function publicRow(value: { name: string; createdAt: Date }): CallRequestPublicRow {
  return { name: value.name, submittedAt: value.createdAt.toISOString() };
}

function guestPrefix(token: string) {
  return `duty-${hashToken(token).slice(0, 32)}-`;
}

function personalPrefix(spaceId: string, doctorId: string) {
  return `personal-${hashToken(JSON.stringify([spaceId, doctorId]))}-`;
}

// Personal request IDs already bind the profile. Guest IDs bind the session for
// retries and withdrawal; keep their profile in the same transaction, beyond logout.
const dutyOwnersKey = (month: string) => `guest-duty-owners:${month}`;
async function dutyDirectory(store: HospitalStore, state: HospitalState, month: string) {
  const owners = (await store.get(dutyOwnersKey(month), z.record(z.string(), z.string()))) ?? {};
  const doctors = new Map<string, HospitalDoctor>();
  for (const doctor of doctorsForMonth(state, month)) {
    if (!doctors.get(doctor.corpId)?.verified) doctors.set(doctor.corpId, doctor);
  }
  const reused = new Set<string>();
  const codes = new Set(state.doctors.map((d) => d.corpId));
  for (const { doctor } of state.pastGuests ?? []) {
    if (codes.has(doctor.corpId)) reused.add(doctor.corpId);
    codes.add(doctor.corpId);
  }
  function resolve({ id, corpId }: { id: string; corpId: string | null }) {
    const doctor = corpId && doctors.get(corpId);
    if (!doctor) return;
    if (id.startsWith("personal-"))
      return id.startsWith(personalPrefix(store.spaceId, doctor.id)) ? doctor : undefined;
    if (Object.hasOwn(owners, id)) return owners[id] === doctor.id ? doctor : undefined;
    // Older, unbound rows can only follow a Corp ID that was never reassigned.
    if (!reused.has(doctor.corpId)) return doctor;
  }
  return { owners, doctors, resolve };
}

async function createDuty(
  store: HospitalStore,
  state: HospitalState,
  doctor: HospitalDoctor,
  { date, kind }: CallRequestInput,
  requestId: string,
  portalId: string | null,
  withdrawalTokenHash: string | null,
) {
  const { spaceId, tx } = store;
  const { corpId, name } = doctor;
  const [identity] = await tx.$queryRaw<{ key: string }[]>`
        SELECT call_request_name_key(${name}) AS "key"
      `;
  const nameKey = identity!.key;
  // A per-person, per-month lock keeps concurrent submissions subject to the same quota.
  const month = date.slice(0, 7);
  const lockId = JSON.stringify(["call-requests", spaceId, corpId, month]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockId}, 0))`;
  const { owners, doctors, resolve } = await dutyDirectory(store, state, month);
  if (doctors.get(corpId)?.id !== doctor.id) {
    const message = "This registration is not active for the selected month.";
    if (portalId) throw new CallRequestError(409, message);
    throw new HospitalError(message, 409);
  }
  const existing = await tx.callRequest.findMany({
    where: {
      spaceId,
      corpId,
      type: { in: callRequestKind.options },
      date: { startsWith: `${month}-` },
      deletedAt: null,
    },
    select: { id: true },
  });
  const count = existing.filter(({ id }) => resolve({ id, corpId })).length;
  if (count >= CALL_REQUEST_MONTHLY_LIMIT) return null;
  const request = await tx.callRequest.create({
    data: {
      id: requestId,
      spaceId,
      portalId,
      corpId,
      name,
      nameKey,
      date,
      type: kind,
      createdAt: new Date(),
      withdrawalTokenHash,
    },
    select: { id: true, name: true, createdAt: true },
  });
  if (portalId) await store.put(dutyOwnersKey(month), { ...owners, [request.id]: doctor.id });
  return { ...publicRow(request), id: request.id, date, kind };
}

// Ownership follows the verified directory record, not a reusable Corp ID or a
// guest's assertion of one. Legacy requests stay in the manager's review scope.
export async function personalDuty(
  store: HospitalStore,
  state: HospitalState,
  doctor: HospitalDoctor,
  action: HospitalAction,
  raw: unknown,
) {
  const { tx, spaceId } = store;
  const prefix = personalPrefix(spaceId, doctor.id);
  const scope = {
    spaceId,
    corpId: doctor.corpId,
    portalId: null,
    type: { in: callRequestKind.options },
  };
  if (action === "doctorDuties") {
    const rows = await tx.callRequest.findMany({
      where: { ...scope, id: { startsWith: prefix }, deletedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, name: true, createdAt: true, date: true, type: true },
    });
    return {
      requests: rows.map((row) => ({
        ...publicRow(row),
        id: row.id,
        date: row.date,
        kind: callRequestKind.parse(row.type),
      })),
    };
  }
  if (action === "withdrawDuty") {
    const { id } = hospitalActions.withdrawDuty.parse(raw);
    if (!id.startsWith(prefix)) throw new HospitalError("Request not found", 404);
    const where = { ...scope, id };
    const result = await tx.callRequest.updateMany({
      where: { ...where, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (!result.count && !(await tx.callRequest.findFirst({ where, select: { id: true } })))
      throw new HospitalError("Request not found", 404);
    return { ok: true };
  }
  if (action !== "submitDuty") throw new HospitalError("Unsupported action", 400);
  const input = hospitalActions.submitDuty.parse(raw);
  if (input.corpId !== doctor.corpId) throw new HospitalError("Use your own account.", 403);
  const id = prefix + input.operationId;
  const prior = await tx.callRequest.findUnique({ where: { id } });
  if (prior) {
    if (
      prior.spaceId !== spaceId ||
      prior.corpId !== doctor.corpId ||
      prior.type !== input.kind ||
      prior.date !== input.date
    )
      throw new HospitalError("Retry the original request or start a new submission.", 409);
    return {
      request: { ...publicRow(prior), id, date: prior.date, kind: input.kind },
      ...(prior.deletedAt ? { withdrawn: true } : {}),
    };
  }
  if (input.confirmedName !== doctor.name)
    throw new HospitalError("Your name changed. Sign in again.", 409);
  const request = await createDuty(store, state, doctor, input, id, null, null);
  if (!request) throw new HospitalError("A maximum of 5 requests is allowed per month", 409);
  return { request };
}

// Use the caller's transaction and directory lock for both management and the monthly export.
export async function monthlyDutyRequests(
  store: HospitalStore,
  state: HospitalState,
  month: string,
): Promise<CallRequestRow[]> {
  const { tx, spaceId } = store;
  const { resolve } = await dutyDirectory(store, state, month);
  const records = await tx.callRequest.findMany({
    where: {
      spaceId,
      date: { startsWith: `${month}-` },
      deletedAt: null,
      type: { in: [...callRequestKind.options, "others"] },
    },
    orderBy: [{ nameKey: "asc" }, { date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      corpId: true,
      date: true,
      type: true,
      createdAt: true,
      shift: true,
      text: true,
    },
  });
  const requests = records.map((record): CallRequestRow => {
    const doctor = resolve(record);
    const identity = !doctor
      ? "missing"
      : !doctor.active
        ? "inactive"
        : !doctor.verified
          ? "unverified"
          : undefined;
    return {
      ...publicRow(record),
      ...(doctor
        ? {
            name: doctor.name,
            ...(record.name !== doctor.name ? { submittedName: record.name } : {}),
          }
        : {}),
      ...(record.corpId && identity ? { identity } : {}),
      id: record.id,
      corpId: record.corpId,
      date: record.date,
      kind: record.type === "others" ? "other" : callRequestKind.parse(record.type),
      ...(record.shift || record.text
        ? { legacy: { shift: record.shift, text: record.text } }
        : {}),
    };
  });
  return requests;
}

export class CallRequestService {
  private readonly passwordKey: Buffer;
  private readonly sessionSecret: string;
  private readonly directoryKey: string;

  constructor(
    private readonly prisma: PrismaClient,
    secrets: { encryptionKey: string; authSecret: string },
  ) {
    // Use a separate encryption key for this record type, associated with the portal ID.
    this.passwordKey = createHmac("sha256", secrets.encryptionKey)
      .update("call-requests/portal-password/v1")
      .digest();
    this.sessionSecret = secrets.authSecret;
    this.directoryKey = secrets.encryptionKey;
  }

  private encryptPassword(portalId: string, password: string) {
    return sealAesGcm(Buffer.from(password), this.passwordKey, Buffer.from(portalId)).toString(
      "base64url",
    );
  }

  private decryptPassword(portal: StoredPortal) {
    const plaintext = openAesGcm(
      Buffer.from(portal.passwordCiphertext, "base64url"),
      this.passwordKey,
      Buffer.from(portal.id),
    );
    if (plaintext === null) throw new Error("Doctor submission page credentials could not be read");
    return plaintext.toString("utf8");
  }

  private signSession(portal: StoredPortal, generation: number, claims: string) {
    return createHmac("sha256", this.sessionSecret)
      .update(
        JSON.stringify([
          "call-requests/portal-session/v1",
          portal.id,
          portal.passwordCiphertext,
          generation,
          claims,
        ]),
      )
      .digest("hex");
  }

  async canManage(
    actor: Pick<Actor, "userId" | "spaceId">,
    prisma: PrismaClient | Tx = this.prisma,
  ): Promise<boolean> {
    try {
      const scope = await memberScope(prisma as PrismaClient, actor.userId, actor.spaceId);
      const store = new HospitalStore(prisma as Tx, actor.spaceId, this.directoryKey);
      if (!(await hospitalGeneration(store))) return false;
      if (managerRole(scope.role)) return true;
      const state = await store.read();
      const role = state.roles[actor.userId];
      return role === "roster" || role === "manager";
    } catch (error) {
      if (error instanceof TeamMembershipError) return false;
      throw error;
    }
  }

  private async requireManager(tx: Tx, actor: Actor) {
    if (!(await this.canManage(actor, tx)))
      throw new CallRequestError(403, "Manager access required");
    await requireSpace(tx, actor.spaceId);
  }

  private async portalOwnerActive(tx: Tx, portal: StoredPortal) {
    const space = await tx.space.findUnique({
      where: { id: portal.spaceId },
      select: { deletingAt: true },
    });
    return (
      !!space &&
      !space.deletingAt &&
      this.canManage({ userId: portal.ownerUserId, spaceId: portal.spaceId }, tx)
    );
  }

  private async ownedPortal(tx: Tx, actor: Actor) {
    await this.requireManager(tx, actor);
    const portal = await tx.callRequestPortal.findUnique({ where: { ownerUserId: actor.userId } });
    if (portal && portal.spaceId !== actor.spaceId && !(await this.portalOwnerActive(tx, portal)))
      throw new CallRequestError(403, "Manager access required");
    return portal;
  }

  private async portalView(tx: Tx, portal: StoredPortal | null): Promise<CallRequestPortalView> {
    if (!portal) return { portal: null };
    const space = await tx.space.findUnique({
      where: { id: portal.spaceId },
      select: { name: true },
    });
    return { portal: { ...portalDto(portal), spaceName: space?.name ?? "" } };
  }

  async portal(actor: Actor): Promise<CallRequestPortalView> {
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.ownedPortal(tx, actor);
      return this.portalView(tx, portal);
    });
  }

  async createPortal(
    actor: Actor,
    raw: unknown,
  ): Promise<{ view: CallRequestPortalView; created: boolean }> {
    const { username } = callRequestPortalInput.parse(raw);
    return this.prisma.$transaction(
      async (tx) => {
        // Serialize account-wide creation across Spaces and API instances.
        const lockId = `call-request-portal-owner:${actor.userId}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockId}, 0))`;
        const existing = await this.ownedPortal(tx, actor);
        if (existing) return { view: await this.portalView(tx, existing), created: false };

        const id = randomBytes(24).toString("hex");
        const portal = await tx.callRequestPortal.create({
          data: {
            id,
            ownerUserId: actor.userId,
            spaceId: actor.spaceId,
            username,
            passwordCiphertext: this.encryptPassword(id, randomBytes(18).toString("base64url")),
          },
        });
        return { view: await this.portalView(tx, portal), created: true };
      },
      { isolationLevel: "ReadCommitted" },
    );
  }

  async portalPassword(actor: Actor): Promise<CallRequestPortalPassword> {
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.ownedPortal(tx, actor);
      if (!portal) throw new CallRequestError(404, "Doctor submission page not found");
      if (portal.spaceId !== actor.spaceId)
        throw new CallRequestError(
          409,
          "Open the submission page’s workspace to manage its credentials",
        );
      return { password: this.decryptPassword(portal) };
    });
  }

  async changePortalPassword(actor: Actor, raw: unknown): Promise<CallRequestPortalPassword> {
    const { password = randomBytes(18).toString("base64url") } =
      callRequestPortalPasswordInput.parse(raw);
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.ownedPortal(tx, actor);
      if (!portal) throw new CallRequestError(404, "Doctor submission page not found");
      if (portal.spaceId !== actor.spaceId)
        throw new CallRequestError(
          409,
          "Open the submission page’s workspace to manage its credentials",
        );
      await tx.callRequestPortal.update({
        where: { id: portal.id },
        data: { passwordCiphertext: this.encryptPassword(portal.id, password) },
      });
      await tx.rateLimit.deleteMany({
        where: { key: { startsWith: portalLoginPrefix(portal.id) } },
      });
      return { password };
    });
  }

  async signInPortal(
    portalId: string,
    raw: unknown,
    ip?: string,
    browserId?: string,
  ): Promise<CallRequestPortalSignIn> {
    if (!PORTAL_ID_PATTERN.test(portalId)) throw credentialsError();
    const { username, password } = callRequestPortalSignInInput.parse(raw);
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Lock the credential row so failed guesses, competing requests and password resets agree.
        const [portal] = await tx.$queryRaw<StoredPortal[]>`
        SELECT "id", "ownerUserId", "spaceId", "username", "passwordCiphertext"
        FROM "call_request_portals" WHERE "id" = ${portalId} FOR UPDATE
      `;
        const generation = portal ? await this.portalGeneration(tx, portal) : null;
        if (!portal || generation === null) return null;

        const prefix = portalLoginPrefix(portalId);
        const keys = [{ key: `${prefix}all`, limit: PORTAL_LOGIN_FAILURES }];
        if (ip) {
          const clientKey = createHmac("sha256", this.sessionSecret)
            .update(`${prefix}${ip}`)
            .digest("hex");
          keys.push({ key: `${prefix}${clientKey}`, limit: PORTAL_LOGIN_FAILURES_PER_IP });
        }
        if (browserId && /^[a-f0-9]{32}$/.test(browserId)) {
          const browserKey = createHmac("sha256", this.sessionSecret)
            .update(`${prefix}browser:${browserId}`)
            .digest("hex");
          keys.push({
            key: `${prefix}browser:${browserKey}`,
            limit: PORTAL_LOGIN_FAILURES_PER_BROWSER,
          });
        }
        const now = Date.now();
        const cutoff = BigInt(now - PORTAL_LOGIN_WINDOW_MS);
        await tx.rateLimit.deleteMany({
          where: { key: { startsWith: prefix }, lastRequest: { lte: cutoff } },
        });
        const limits = await tx.rateLimit.findMany({
          where: { key: { in: keys.map(({ key }) => key) } },
        });
        const limited = limits.filter(
          (row) => row.count >= keys.find(({ key }) => key === row.key)!.limit,
        );
        if (limited.length) {
          const retryAfterSeconds = Math.ceil(
            Math.max(...limited.map((row) => Number(row.lastRequest) - Number(cutoff))) / 1000,
          );
          return { retryAfterSeconds };
        }

        const usernameMatches = matches(username.toLowerCase(), portal.username.toLowerCase());
        const passwordMatches = matches(password, this.decryptPassword(portal));
        if (!usernameMatches || !passwordMatches) {
          for (const { key } of keys)
            await tx.rateLimit.upsert({
              where: { key },
              create: { id: key, key, count: 1, lastRequest: BigInt(now) },
              update: { count: { increment: 1 } },
            });
          return null;
        }
        const claims = `${now + PORTAL_SESSION_MS}.${randomBytes(16).toString("hex")}`;
        const sessionToken = `${claims}.${this.signSession(portal, generation, claims)}`;
        const store = new HospitalStore(tx, portal.spaceId, this.directoryKey);
        await new GuestSession(store, sessionToken).start();
        return { sessionToken };
      },
      { isolationLevel: "ReadCommitted" },
    );
    if (!result) throw credentialsError();
    if (result.retryAfterSeconds !== undefined)
      throw new CallRequestError(
        429,
        "Too many sign-in attempts. Try again shortly.",
        result.retryAfterSeconds,
      );
    return { sessionToken: result.sessionToken };
  }

  private async authorizePortal(
    tx: Tx,
    portalId: string,
    token: string | undefined,
  ): Promise<PortalScope> {
    if (!token || !PORTAL_ID_PATTERN.test(portalId)) throw missingPortalSession();
    const [, expiry, nonce, signature] = PORTAL_SESSION_PATTERN.exec(token) ?? [];
    if (!expiry || !nonce || !signature || Number(expiry) <= Date.now())
      throw missingPortalSession();
    // Holding this lock until the data operation commits orders it before a concurrent reset.
    const [portal] = await tx.$queryRaw<StoredPortal[]>`
      SELECT "id", "ownerUserId", "spaceId", "username", "passwordCiphertext"
      FROM "call_request_portals" WHERE "id" = ${portalId} FOR SHARE
    `;
    const generation = portal ? await this.portalGeneration(tx, portal) : null;
    if (
      !portal ||
      generation === null ||
      !matches(signature, this.signSession(portal, generation, `${expiry}.${nonce}`))
    )
      throw missingPortalSession();
    const session = new GuestSession(
      new HospitalStore(tx, portal.spaceId, this.directoryKey),
      token,
    );
    await session.authorize();
    return { id: portal.id, spaceId: portal.spaceId, session };
  }

  private async portalGeneration(tx: Tx, portal: StoredPortal) {
    const store = new HospitalStore(tx, portal.spaceId, this.directoryKey);
    await store.lock();
    return (await this.portalOwnerActive(tx, portal)) ? hospitalGeneration(store) : null;
  }

  private async guest<T>(
    portalId: string,
    token: string | undefined,
    run: (session: GuestSession) => Promise<T>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.authorizePortal(tx, portalId, token);
      return run(portal.session);
    });
  }

  signOutPortal(portalId: string, token: string | undefined) {
    return this.guest(portalId, token, (session) => session.signOut());
  }

  registerGuest(portalId: string, token: string | undefined, raw: unknown) {
    return this.guest(portalId, token, (session) => session.register(raw));
  }

  guestLeave(portalId: string, token: string | undefined) {
    return this.guest(portalId, token, (session) => session.leave());
  }

  applyGuestLeave(portalId: string, token: string | undefined, raw: unknown) {
    return this.guest(portalId, token, (session) => session.apply(raw));
  }

  async list(portalId: string, sessionToken: string | undefined): Promise<CallRequestPublicView> {
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.authorizePortal(tx, portalId, sessionToken);
      const requests = await tx.callRequest.findMany({
        // A guest may only see the submissions made in this session.
        where: {
          portalId: portal.id,
          id: { startsWith: guestPrefix(sessionToken!) },
          deletedAt: null,
          type: { in: callRequestKind.options },
        },
        select: { name: true, createdAt: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      return { spaceId: portal.spaceId, requests: requests.map(publicRow) };
    });
  }

  async doctor(
    portalId: string,
    sessionToken: string | undefined,
    raw: unknown,
  ): Promise<CallRequestDoctorView> {
    const { corpId } = callRequestInput.pick({ corpId: true }).parse(raw);
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.authorizePortal(tx, portalId, sessionToken);
      const state = await new HospitalStore(tx, portal.spaceId, this.directoryKey).read();
      const matches = state.doctors.filter((d) => d.corpId === corpId);
      if (matches.length > 1) return { state: "conflict" };
      const doctor = matches[0];
      if (!doctor) return { state: "missing" };
      if (!doctor.active) return { state: "inactive" };
      if (!doctor.verified) return { state: "unverified" };
      if (!doctor.rotating) return { state: "personal" };
      return { name: doctor.name, state: "registered" };
    });
  }

  async submit(
    portalId: string,
    sessionToken: string | undefined,
    raw: unknown,
  ): Promise<CallRequestSubmitted> {
    const input = callRequestInput.parse(raw);
    const operation = createHmac("sha256", this.sessionSecret)
      .update(
        JSON.stringify(["call-request-operation/v1", portalId, sessionToken, input.operationId]),
      )
      .digest("hex");
    if (!sessionToken) throw missingPortalSession();
    const requestId = `${guestPrefix(sessionToken)}${operation}`;
    const withdrawalToken = createHmac("sha256", this.sessionSecret)
      .update(`call-request-withdraw/v1/${operation}`)
      .digest("hex");
    return this.prisma.$transaction(
      async (tx) => {
        const { id, spaceId, session } = await this.authorizePortal(tx, portalId, sessionToken);
        const { corpId: inputId, date, kind } = input;
        const store = new HospitalStore(tx, spaceId, this.directoryKey);
        const { doctor, state } = await session.requireDoctor(inputId);
        const prior = await tx.callRequest.findUnique({ where: { id: requestId } });
        if (prior) {
          if (
            prior.portalId !== id ||
            prior.corpId !== inputId ||
            prior.date !== date ||
            prior.type !== kind
          )
            throw new CallRequestError(409, "Retry the original request or start a new submission");
          return {
            request: { ...publicRow(prior), id: prior.id, date, kind },
            withdrawalToken,
            ...(prior.deletedAt ? { withdrawn: true } : {}),
          };
        }
        if (input.confirmedName !== doctor.name)
          throw new CallRequestError(
            409,
            "The doctor’s name changed. Review the current name before submitting again.",
            undefined,
            "identity_changed",
          );
        const request = await createDuty(
          store,
          state,
          doctor,
          input,
          requestId,
          id,
          hashToken(withdrawalToken),
        );
        if (!request)
          throw new CallRequestError(409, "A maximum of 5 requests is allowed per month");
        return { request, withdrawalToken };
      },
      { isolationLevel: "ReadCommitted" },
    );
  }

  async withdraw(portalId: string, sessionToken: string | undefined, id: string, raw: unknown) {
    return this.prisma.$transaction(async (tx) => {
      const portal = await this.authorizePortal(tx, portalId, sessionToken);
      if (!id.startsWith(guestPrefix(sessionToken!)))
        throw new CallRequestError(404, "Request not found");
      const { withdrawalToken } = callRequestWithdrawalInput.parse(raw);
      await portal.session.requireDoctor();
      const result = await tx.callRequest.updateMany({
        where: {
          id,
          portalId: portal.id,
          deletedAt: null,
          withdrawalTokenHash: hashToken(withdrawalToken),
        },
        data: { deletedAt: new Date() },
      });
      if (
        !result.count &&
        !(await tx.callRequest.findFirst({
          where: { id, portalId: portal.id, withdrawalTokenHash: hashToken(withdrawalToken) },
          select: { id: true },
        }))
      )
        throw new CallRequestError(404, "Request not found");
      return { ok: true as const };
    });
  }

  async manage(actor: Actor, rawMonth: string): Promise<CallRequestManagerView> {
    const month = callRequestMonth.parse(rawMonth);
    const { spaceId } = actor;
    return this.prisma.$transaction(async (tx) => {
      await this.requireManager(tx, actor);
      const store = new HospitalStore(tx, spaceId, this.directoryKey);
      await store.lock();
      const state = await store.read();
      const requests = await monthlyDutyRequests(store, state, month);
      return { spaceId, month, requests };
    });
  }

  async managerRemove(actor: Actor, id: string, raw: unknown) {
    return this.prisma.$transaction(async (tx) => {
      await this.requireManager(tx, actor);
      const store = new HospitalStore(tx, actor.spaceId, this.directoryKey);
      await store.lock();
      await this.requireManager(tx, actor);
      const row = await tx.callRequest.findFirst({ where: { id, spaceId: actor.spaceId } });
      if (!row) throw new CallRequestError(404, "Request not found");
      if (row.deletedAt) return { ok: true as const };
      const input = callRequestRemovalInput.parse(raw);
      const records = await tx.callRequest.findMany({
        where: {
          spaceId: actor.spaceId,
          deletedAt: null,
          ...(row.corpId ? { corpId: row.corpId, date: row.date, type: row.type } : { id: row.id }),
        },
        select: { id: true },
      });
      const state = await store.read();
      const { resolve } = await dutyDirectory(store, state, row.date.slice(0, 7));
      const doctor = resolve(row);
      // An unlinked request is its own decision, not a duplicate from the new registration.
      const active = doctor
        ? records
            .filter(({ id }) => resolve({ id, corpId: row.corpId })?.id === doctor.id)
            .map(({ id }) => id)
            .sort()
        : [row.id];
      if (
        JSON.stringify(active) !== JSON.stringify([...input.expectedGroupIds].sort()) ||
        (doctor?.name ?? row.name) !== input.expectedName
      )
        throw new CallRequestError(
          409,
          "This request group changed. Review the updated list before deciding which request to exclude.",
          undefined,
          "group_changed",
        );
      await tx.callRequest.update({
        where: { id: row.id },
        data: { deletedAt: new Date(), deletedByUserId: actor.userId },
      });
      return { ok: true as const };
    });
  }
}
