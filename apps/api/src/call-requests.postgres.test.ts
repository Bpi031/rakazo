import { randomUUID } from "node:crypto";
import type { Actor, CallRequestRemovalInput } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallRequestService } from "./call-requests.js";
import { mountCallRequestHttp } from "./call-requests-http.js";
import { seedHospitalDoctors } from "./hospital-fixture.js";
import { hospitalInstallation } from "./hospital-installation.js";
import type { HospitalState } from "./hospital-store.js";
import { HospitalStore } from "./hospital-store.js";

const describePostgres = describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL);
const secrets = { encryptionKey: "fixture-encryption-key", authSecret: "fixture-auth-secret" };

describePostgres("call requests (PostgreSQL)", () => {
  const suffix = randomUUID();
  const organizationId = `call-org-${suffix}`;
  const spaceId = `call-space-${suffix}`;
  const otherSpaceId = `call-other-${suffix}`;
  const ownerId = `call-owner-${suffix}`;
  const memberId = `call-member-${suffix}`;
  const peerId = `call-peer-${suffix}`;
  const allUserIds = [ownerId, memberId, peerId];
  const owner: Actor = {
    userId: ownerId,
    spaceId,
    email: "manager@example.test",
    isDeploymentOwner: false,
  };
  const member: Actor = { ...owner, userId: memberId };
  const peer: Actor = { ...owner, userId: peerId };
  const otherOwner: Actor = { ...owner, spaceId: otherSpaceId };
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let service: CallRequestService;
  let portalId: string;
  let sessionToken: string;

  const input = (day: number, extra = {}) => ({
    operationId: randomUUID(),
    corpId: "ADA-01",
    confirmedName: "Ada Chan",
    date: `2026-12-${String(day).padStart(2, "0")}`,
    kind: "no_call",
    ...extra,
  });

  async function createPage(actor: Actor, username = "臨床醫生") {
    const { view } = await service.createPortal(actor, { username });
    const portal = view.portal!;
    const { password } = await service.portalPassword(actor);
    const { sessionToken } = await service.signInPortal(portal.id, { username, password });
    return { portal, password, sessionToken };
  }

  async function removalInput(id: string): Promise<CallRequestRemovalInput> {
    const row = await prisma.callRequest.findUnique({ where: { id } });
    if (!row) return { expectedName: "Missing", expectedGroupIds: [id] };
    const records = await prisma.callRequest.findMany({
      where: {
        spaceId: row.spaceId,
        deletedAt: null,
        ...(row.corpId ? { corpId: row.corpId, date: row.date, type: row.type } : { id: row.id }),
      },
      select: { id: true },
    });
    const view = await service.manage({ ...owner, spaceId: row.spaceId }, row.date.slice(0, 7));
    return {
      expectedName: view.requests.find((request) => request.id === id)?.name ?? row.name,
      expectedGroupIds: records.map((record) => record.id),
    };
  }
  async function remove(actor: Actor, id: string) {
    return service.managerRemove(actor, id, await removalInput(id));
  }

  async function cleanPortals() {
    const portals = await prisma.callRequestPortal.findMany({
      where: { ownerUserId: { in: allUserIds } },
      select: { id: true },
    });
    for (const portal of portals)
      await prisma.rateLimit.deleteMany({
        where: { key: { startsWith: `call-request-portal:${portal.id}:` } },
      });
    await prisma.callRequestPortal.deleteMany({ where: { ownerUserId: { in: allUserIds } } });
  }

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!, { poolMax: 10 });
    prisma = db.prisma;
    service = new CallRequestService(prisma, secrets);
    const createdAt = new Date();
    for (const id of allUserIds)
      await prisma.user.create({ data: { id, name: id, email: `${id}@example.test` } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Call requests test", slug: organizationId, createdAt },
    });
    for (const id of [spaceId, otherSpaceId])
      await prisma.space.create({ data: { id, organizationId, name: "Clinic" } });
    await seedHospitalDoctors(
      prisma,
      spaceId,
      [
        { corpId: "ADA-01", name: "Ada Chan" },
        { corpId: "ADA-02", name: "Ada Chan" },
        { corpId: "ZOE-01", name: "Zoe Lee" },
      ],
      secrets.encryptionKey,
    );
    await seedHospitalDoctors(
      prisma,
      otherSpaceId,
      [
        { corpId: "ADA-01", name: "Other doctor" },
        { corpId: "OTHER-01", name: "Another doctor" },
      ],
      secrets.encryptionKey,
    );
    for (const id of allUserIds) {
      await prisma.member.create({
        data: {
          id: `member-${id}`,
          userId: id,
          organizationId,
          role: id === memberId ? "member" : "owner",
          createdAt,
        },
      });
      for (const clinic of [spaceId, otherSpaceId])
        await prisma.spaceMember.create({
          data: { id: `${clinic}-${id}`, spaceId: clinic, organizationId, userId: id, createdAt },
        });
    }
  });

  const changeApp = (actor: Actor, action: "installApp" | "uninstallApp") =>
    prisma.$transaction(async (tx) => {
      const store = new HospitalStore(tx, actor.spaceId, secrets.encryptionKey);
      await store.lock();
      return hospitalInstallation(store, actor, action);
    });

  beforeEach(async () => {
    await prisma.callRequest.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.teamMemberControl.deleteMany({ where: { organizationId } });
    await changeApp(owner, "installApp");
    await changeApp(otherOwner, "installApp");
    await cleanPortals();
    const page = await createPage(owner);
    portalId = page.portal.id;
    sessionToken = page.sessionToken;
  });

  afterAll(async () => {
    if (!prisma) return;
    await cleanPortals();
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: allUserIds } } });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("blocks repeated failed passwords in one browser and preserves the original portal session flow", async () => {
    const { password } = await service.portalPassword(owner);
    const browser = "a".repeat(32);
    const username = (await service.portal(owner)).portal!.username;
    for (let i = 0; i < 5; i++)
      await expect(
        service.signInPortal(
          portalId,
          { username, password: "wrong-password" },
          undefined,
          browser,
        ),
      ).rejects.toMatchObject({ status: 401 });
    await expect(
      service.signInPortal(portalId, { username, password }, undefined, browser),
    ).rejects.toMatchObject({ status: 429 });
    await expect(service.list(portalId, sessionToken)).resolves.toMatchObject({ spaceId });
  });

  it("revokes duty sessions when the app is uninstalled, without reviving them on reinstall", async () => {
    const { password } = await service.portalPassword(owner);
    const username = (await service.portal(owner)).portal!.username;
    await changeApp(owner, "uninstallApp");
    await expect(service.list(portalId, sessionToken)).rejects.toMatchObject({ status: 401 });
    await expect(service.manage(owner, "2026-12")).rejects.toMatchObject({ status: 403 });
    await changeApp(owner, "installApp");
    await expect(service.list(portalId, sessionToken)).rejects.toMatchObject({ status: 401 });
    const fresh = await service.signInPortal(portalId, { username, password });
    await expect(service.list(portalId, fresh.sessionToken)).resolves.toMatchObject({ spaceId });
  });

  it("binds exactly one permanent page to the account across two Spaces and never stores plain passwords", async () => {
    expect(await service.portal(peer)).toEqual({ portal: null });
    const first = await service.portal(owner);
    expect(first.portal).toEqual({
      id: portalId,
      spaceId,
      spaceName: "Clinic",
      username: "臨床醫生",
    });
    expect(portalId).toMatch(/^[a-f0-9]{48}$/);
    const { password } = await service.portalPassword(owner);
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    await expect(service.portalPassword(otherOwner)).rejects.toMatchObject({ status: 409 });
    expect(await service.createPortal(otherOwner, { username: "Ignore this" })).toEqual({
      view: first,
      created: false,
    });
    expect(await service.portal(otherOwner)).toEqual(first);
    const stored = await prisma.callRequestPortal.findUniqueOrThrow({ where: { id: portalId } });
    expect(stored.passwordCiphertext).not.toContain(password);
    await expect(service.portalPassword(peer)).rejects.toMatchObject({ status: 404 });
    await expect(service.createPortal(member, { username: "Doctor" })).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.changePortalPassword(member, {})).rejects.toMatchObject({ status: 403 });
  });

  it("serializes simultaneous first creation requests for the same owner", async () => {
    const results = await Promise.all([
      service.createPortal(peer, { username: "First" }),
      service.createPortal({ ...peer, spaceId: otherSpaceId }, { username: "Second" }),
    ]);
    expect(results.filter(({ created }) => created)).toHaveLength(1);
    expect(results[0]?.view).toEqual(results[1]?.view);
  });

  it("gates and isolates doctor records while keeping manager review at Space scope", async () => {
    const data = input(12, { kind: "prefer_round" });
    await expect(service.submit(portalId, undefined, data)).rejects.toMatchObject({ status: 401 });
    await expect(service.list(portalId, undefined)).rejects.toMatchObject({ status: 401 });
    await expect(service.list(spaceId, sessionToken)).rejects.toMatchObject({ status: 401 });
    const saved = await service.submit(portalId, sessionToken, data);
    expect(saved.request).toMatchObject({ name: "Ada Chan", date: data.date, kind: data.kind });
    expect(saved.request).not.toHaveProperty("corpId");
    expect(saved.withdrawalToken).toMatch(/^[0-9a-f]{64}$/);
    const row = await prisma.callRequest.findUniqueOrThrow({ where: { id: saved.request.id } });
    expect(row).toMatchObject({ portalId, doctorId: null, corpId: "ADA-01" });
    expect(row.withdrawalTokenHash).not.toEqual(saved.withdrawalToken);
    expect(await service.list(portalId, sessionToken)).toEqual({
      spaceId,
      requests: [{ name: "Ada Chan", submittedAt: saved.request.submittedAt }],
    });

    const other = await createPage(peer);
    await expect(service.list(other.portal.id, sessionToken)).rejects.toMatchObject({
      status: 401,
    });
    expect(await service.list(other.portal.id, other.sessionToken)).toEqual({
      spaceId,
      requests: [],
    });
    await expect(
      service.withdraw(other.portal.id, other.sessionToken, saved.request.id, {
        withdrawalToken: saved.withdrawalToken,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await service.manage(peer, "2026-12")).requests[0]?.id).toBe(saved.request.id);
  });

  it("keeps the link and username stable when changing the password and invalidates all old sessions", async () => {
    const expected = await service.portal(owner);
    const old = await service.portalPassword(owner);
    await expect(service.changePortalPassword(owner, { password: "short" })).rejects.toMatchObject({
      name: "ZodError",
    });
    const custom = await service.changePortalPassword(owner, { password: "नया password 2026" });
    expect(await service.portalPassword(owner)).toEqual(custom);
    expect(await service.portal(owner)).toEqual(expected);
    await expect(service.list(portalId, sessionToken)).rejects.toMatchObject({ status: 401 });
    await expect(
      service.signInPortal(portalId, { username: "臨床醫生", ...old }),
    ).rejects.toMatchObject({ status: 401 });
    const fresh = await service.signInPortal(portalId, { username: " 臨床醫生 ", ...custom });
    await expect(service.list(portalId, fresh.sessionToken)).resolves.toEqual({
      spaceId,
      requests: [],
    });
    const generated = await service.changePortalPassword(owner, {});
    expect(generated.password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(generated.password).not.toBe(custom.password);
    await expect(service.list(portalId, fresh.sessionToken)).rejects.toMatchObject({ status: 401 });
  });

  it("limits failed sign-ins across API instances without penalizing another trusted source", async () => {
    const credentials = { username: "臨床醫生", ...(await service.portalPassword(owner)) };
    const blockedIp = "192.0.2.10";
    for (let i = 0; i < 20; i++)
      await expect(
        service.signInPortal(portalId, { ...credentials, password: "wrong" }, blockedIp),
      ).rejects.toMatchObject({ status: 401 });
    const replica = new CallRequestService(prisma, secrets);
    await expect(replica.signInPortal(portalId, credentials, blockedIp)).rejects.toMatchObject({
      status: 429,
      retryAfterSeconds: expect.any(Number),
    });
    await expect(replica.signInPortal(portalId, credentials, "192.0.2.20")).resolves.toHaveProperty(
      "sessionToken",
    );
    const changed = await service.changePortalPassword(owner, {});
    await expect(
      replica.signInPortal(portalId, { ...credentials, ...changed }, blockedIp),
    ).resolves.toHaveProperty("sessionToken");
  });

  it("refuses unregistered or foreign IDs, forged names and Leave before inserting anything", async () => {
    for (const corpId of ["UNKNOWN", "OTHER-01"]) {
      await expect(
        service.submit(portalId, sessionToken, input(1, { corpId })),
      ).rejects.toMatchObject({ status: 404 });
    }
    for (const extra of [{ name: "Zoe Lee" }, { kind: "leave" }, { kind: "others" }]) {
      await expect(service.submit(portalId, sessionToken, input(1, extra))).rejects.toMatchObject({
        name: "ZodError",
      });
    }
    expect((await service.manage(owner, "2026-12")).requests).toEqual([]);
  });

  it("limits the signed-in HTTP log to names and times while keeping IDs in the manager table", async () => {
    const app = new Hono();
    const origin = "https://clinic.example.test";
    mountCallRequestHttp(app, { service, actor: async () => owner }, { webOrigin: origin });
    const path = `/api/call-requests/${portalId}`;
    const headers = {
      authorization: `Bearer ${sessionToken}`,
      origin,
      "content-type": "application/json",
    };
    const submit = (extra: object) =>
      app.request(`${path}/requests`, {
        method: "POST",
        headers,
        body: JSON.stringify(input(4, extra)),
      });
    expect((await submit({ kind: "leave" })).status).toBe(400);
    expect((await submit({ corpId: "OTHER-01" })).status).toBe(404);
    const response = await submit({ corpId: " ada-01 " });
    expect(response.status).toBe(201);
    const saved = await response.json();
    expect(await (await app.request(path, { headers })).json()).toEqual({
      spaceId,
      requests: [{ name: "Ada Chan", submittedAt: saved.request.submittedAt }],
    });
    const manager = await app.request("/api/call-requests/manage?month=2026-12");
    expect(await manager.json()).toEqual({
      spaceId,
      month: "2026-12",
      requests: [{ ...saved.request, corpId: "ADA-01" }],
    });
  });

  it("accepts all five categories, then frees a slot only after exclusion", async () => {
    const kinds = ["prefer_call", "no_call", "prefer_round", "no_round", "no_duty"];
    for (const [index, kind] of kinds.entries())
      await service.submit(portalId, sessionToken, input(index + 1, { kind }));
    const { requests } = await service.manage(owner, "2026-12");
    expect(requests.map((row) => row.kind)).toEqual(kinds);
    await expect(service.submit(portalId, sessionToken, input(6))).rejects.toMatchObject({
      status: 409,
    });
    await remove(owner, requests[0]!.id);
    await service.submit(portalId, sessionToken, input(6));
    const kept = (await service.manage(owner, "2026-12")).requests;
    expect(kept).toHaveLength(5);
    expect(kept.map((r) => r.id)).not.toContain(requests[0]!.id);
  });

  it("locks the canonical ID and month across simultaneous submissions to two portals", async () => {
    const secondPage = await createPage(peer);
    const codes = ["ADA-01", " ada-01 ", "Ada-01", "ada-01", "ADA-01", "aDA-01"];
    const results = await Promise.allSettled(
      codes.map((corpId, i) =>
        i % 2 === 0
          ? service.submit(portalId, sessionToken, input(i + 1, { corpId }))
          : service.submit(secondPage.portal.id, secondPage.sessionToken, input(i + 1, { corpId })),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ status: 409 });
    const { requests } = await service.manage(owner, "2026-12");
    expect(requests.map((r) => r.corpId)).toEqual(Array(5).fill("ADA-01"));
    await expect(
      service.submit(portalId, sessionToken, input(8, { corpId: "ADA-02" })),
    ).resolves.toBeDefined();
    expect((await service.manage(owner, "2026-12")).requests.map((r) => r.name)).toEqual(
      Array(6).fill("Ada Chan"),
    );
    await prisma.callRequestPortal.delete({ where: { id: secondPage.portal.id } });
    const other = await createPage({ ...peer, spaceId: otherSpaceId });
    await expect(
      service.submit(
        other.portal.id,
        other.sessionToken,
        input(8, { confirmedName: "Other doctor" }),
      ),
    ).resolves.toBeDefined();
    await expect(
      service.submit(portalId, sessionToken, input(8, { date: "2027-01-08" })),
    ).resolves.toBeDefined();
  });

  it("requires the exact request capability and releases quota after withdrawal", async () => {
    const entries = [];
    for (const day of [1, 2, 3, 4, 5])
      entries.push(await service.submit(portalId, sessionToken, input(day)));
    const [first, second] = entries;
    const requestId = first!.request.id;
    const correct = { withdrawalToken: first!.withdrawalToken };
    const incorrect = { withdrawalToken: second!.withdrawalToken };
    await expect(service.submit(portalId, sessionToken, input(6))).rejects.toMatchObject({
      status: 409,
    });
    await expect(service.withdraw(portalId, undefined, requestId, correct)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      service.withdraw(portalId, sessionToken, requestId, incorrect),
    ).rejects.toMatchObject({ status: 404 });
    expect(await service.withdraw(portalId, sessionToken, requestId, correct)).toEqual({
      ok: true,
    });
    await expect(service.withdraw(portalId, sessionToken, requestId, correct)).resolves.toEqual({
      ok: true,
    });
    const replacement = await service.submit(portalId, sessionToken, input(6));
    const ids = (await service.manage(owner, "2026-12")).requests.map((entry) => entry.id);
    expect(ids).toContain(replacement.request.id);
    expect(ids).not.toContain(requestId);
  });

  it("keeps authorized manager review sorted by person and day and preserves exclusions", async () => {
    const zoe = await service.submit(
      portalId,
      sessionToken,
      input(1, { corpId: "ZOE-01", confirmedName: "Zoe Lee", kind: "no_duty" }),
    );
    const adaLate = await service.submit(portalId, sessionToken, input(25, { kind: "no_round" }));
    const adaEarly = await service.submit(
      portalId,
      sessionToken,
      input(10, { kind: "prefer_call" }),
    );
    await service.submit(portalId, sessionToken, input(1, { date: "2027-01-01" }));
    expect(await service.canManage(owner)).toBe(true);
    expect(await service.canManage(member)).toBe(false);
    expect((await service.manage(owner, "2026-12")).requests.map((row) => row.id)).toEqual([
      adaEarly.request.id,
      adaLate.request.id,
      zoe.request.id,
    ]);
    expect((await service.manage(otherOwner, "2026-12")).requests).toEqual([]);
    await expect(service.manage(member, "2026-12")).rejects.toMatchObject({ status: 403 });
    await expect(remove(member, adaEarly.request.id)).rejects.toMatchObject({
      status: 403,
    });
    await expect(remove(otherOwner, adaEarly.request.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(await remove(owner, adaEarly.request.id)).toEqual({ ok: true });
    const deleted = await prisma.callRequest.findUniqueOrThrow({
      where: { id: adaEarly.request.id },
    });
    expect(deleted.deletedByUserId).toBe(ownerId);
    expect((await service.manage(owner, "2026-12")).requests.map((row) => row.id)).toEqual([
      adaLate.request.id,
      zoe.request.id,
    ]);
  });

  it("invalidates login and request access when the roster account loses manager eligibility", async () => {
    const credentials = { username: "臨床醫生", ...(await service.portalPassword(owner)) };
    await prisma.teamMemberControl.create({
      data: { organizationId, userId: ownerId, state: "suspended" },
    });
    expect(await service.canManage(owner)).toBe(false);
    await expect(service.manage(owner, "2026-12")).rejects.toMatchObject({ status: 403 });
    await expect(service.signInPortal(portalId, credentials)).rejects.toMatchObject({
      status: 401,
    });
    await expect(service.list(portalId, sessionToken)).rejects.toMatchObject({ status: 401 });
    await expect(service.submit(portalId, sessionToken, input(8))).rejects.toMatchObject({
      status: 401,
    });
  });

  it("keeps unlinked historical rows private and reviewable without charging a namesake", async () => {
    const old = await prisma.callRequest.create({
      data: {
        spaceId,
        name: "Ada Chan",
        nameKey: "ada chan",
        date: "2026-12-03",
        type: "others",
        shift: "Night",
        text: "Prefer not to work late",
      },
    });
    await prisma.callRequest.create({
      data: {
        spaceId,
        name: "Former public request",
        nameKey: "former public request",
        date: "2026-12-03",
        type: "no_call",
        withdrawalTokenHash: "old-token",
      },
    });
    expect(await service.list(portalId, sessionToken)).toEqual({ spaceId, requests: [] });
    expect((await service.manage(owner, "2026-12")).requests[0]).toMatchObject({
      id: old.id,
      corpId: null,
      name: "Ada Chan",
      date: "2026-12-03",
      kind: "other",
      legacy: { shift: "Night", text: "Prefer not to work late" },
    });
    for (const day of [1, 2, 4, 5, 6]) await service.submit(portalId, sessionToken, input(day));
    await expect(service.submit(portalId, sessionToken, input(6))).rejects.toMatchObject({
      status: 409,
    });
    await remove(owner, old.id);
    await expect(service.submit(portalId, sessionToken, input(7))).rejects.toMatchObject({
      status: 409,
    });
  });

  async function editDirectory(change: (state: HospitalState) => void, clinic = spaceId) {
    await prisma.$transaction(async (tx) => {
      const store = new HospitalStore(tx, clinic, secrets.encryptionKey);
      await store.lock();
      const state = await store.read();
      change(state);
      await store.save(state, ownerId, "test", "");
    });
  }

  it("replays a lost submission result and withdrawal without adding requests or reviving exclusions", async () => {
    const data = input(17);
    const saved = await service.submit(portalId, sessionToken, data);
    expect(await service.submit(portalId, sessionToken, data)).toEqual(saved);
    const parallel = await Promise.all(
      Array.from({ length: 4 }, () => service.submit(portalId, sessionToken, data)),
    );
    expect(parallel).toEqual(Array(4).fill(saved));
    expect((await service.manage(owner, "2026-12")).requests).toHaveLength(1);
    await expect(
      service.submit(portalId, sessionToken, { ...data, date: "2026-12-18" }),
    ).rejects.toMatchObject({ status: 409 });
    await service.withdraw(portalId, sessionToken, saved.request.id, {
      withdrawalToken: saved.withdrawalToken,
    });
    await service.withdraw(portalId, sessionToken, saved.request.id, {
      withdrawalToken: saved.withdrawalToken,
    });
    expect(await service.submit(portalId, sessionToken, data)).toEqual({
      ...saved,
      withdrawn: true,
    });
  });

  it("keeps separate identical intentions separate, preserves complementary categories, and hides replays after manager exclusion", async () => {
    const first = input(18),
      same = input(18);
    const a = await service.submit(portalId, sessionToken, first),
      b = await service.submit(portalId, sessionToken, same);
    expect(a.request.id).not.toBe(b.request.id);
    await service.submit(portalId, sessionToken, input(18, { kind: "no_round" }));
    await remove(owner, a.request.id);
    expect(await service.submit(portalId, sessionToken, first)).toMatchObject({
      withdrawn: true,
      request: { id: a.request.id },
    });
    expect((await service.manage(owner, "2026-12")).requests).toHaveLength(2);
  });

  it("does not recover a prior session’s private request through a new login", async () => {
    const original = input(20);
    const first = await service.submit(portalId, sessionToken, original);
    const { password } = await service.portalPassword(owner);
    const login = await service.signInPortal(portalId, { username: "臨床醫生", password });
    const second = await service.submit(portalId, login.sessionToken, original);
    expect(second.request.id).not.toBe(first.request.id);
    expect(second.withdrawalToken).not.toBe(first.withdrawalToken);
    await service.withdraw(portalId, login.sessionToken, second.request.id, {
      withdrawalToken: second.withdrawalToken,
    });
    expect((await service.manage(owner, "2026-12")).requests.map((row) => row.id)).toEqual([
      first.request.id,
    ]);
  });

  it("grants roster management only in the assigned workspace and does not disclose another workspace’s credentials", async () => {
    await editDirectory((state) => {
      state.roles[memberId] = "roster";
    });
    try {
      expect(await service.canManage(member)).toBe(true);
      expect(await service.canManage({ ...member, spaceId: otherSpaceId })).toBe(false);
      await expect(
        service.manage({ ...member, spaceId: otherSpaceId }, "2026-12"),
      ).rejects.toMatchObject({ status: 403 });
      const page = await createPage(member, "Roster page");
      expect(page.portal.spaceId).toBe(spaceId);
      const saved = await service.submit(portalId, sessionToken, input(4));
      await remove(member, saved.request.id);
      await expect(
        service.portalPassword({ ...member, spaceId: otherSpaceId }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(service.portalPassword(otherOwner)).rejects.toMatchObject({ status: 409 });
      await expect(service.changePortalPassword(otherOwner, {})).rejects.toMatchObject({
        status: 409,
      });
    } finally {
      await editDirectory((state) => {
        delete state.roles[memberId];
      });
    }
  });

  it("orders an in-flight submission after a concurrent directory deactivation", async () => {
    const held = deferred<void>(),
      release = deferred<void>();
    const change = prisma.$transaction(
      async (tx) => {
        const store = new HospitalStore(tx, spaceId, secrets.encryptionKey);
        await store.lock();
        held.resolve();
        await release.promise;
        const state = await store.read();
        state.doctors.find((d) => d.corpId === "ADA-01")!.active = false;
        await store.save(state, ownerId, "deactivate", "");
      },
      { timeout: 15000 },
    );
    await held.promise;
    const submission = service.submit(portalId, sessionToken, input(9)).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error }),
    );
    try {
      await vi.waitFor(
        async () => {
          const [row] = await prisma.$queryRaw<
            { waiting: bigint }[]
          >`SELECT count(*) AS waiting FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid::bigint=(hashtextextended(${`hospital:${spaceId}`},0) & 4294967295)`;
          expect(Number(row!.waiting)).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    } finally {
      release.resolve();
    }
    await change;
    try {
      expect((await submission).error).toMatchObject({ status: 409 });
      expect((await service.manage(owner, "2026-12")).requests).toEqual([]);
    } finally {
      await editDirectory((state) => {
        state.doctors.find((d) => d.corpId === "ADA-01")!.active = true;
      });
    }
  });

  it("uses the current doctor name and separates inactive, unverified and missing identities from copyable requests", async () => {
    const original = input(10);
    const a = await service.submit(portalId, sessionToken, original);
    await editDirectory((state) => {
      state.doctors.find((d) => d.corpId === "ADA-01")!.name = "Ada J. Chan";
    });
    expect(await service.submit(portalId, sessionToken, original)).toEqual(a);
    const next = input(11);
    await expect(service.submit(portalId, sessionToken, next)).rejects.toMatchObject({
      status: 409,
      code: "identity_changed",
    });
    expect((await service.manage(owner, "2026-12")).requests).toHaveLength(1);
    await service.submit(portalId, sessionToken, { ...next, confirmedName: "Ada J. Chan" });
    let rows = (await service.manage(owner, "2026-12")).requests;
    expect(rows.map((r) => r.name)).toEqual(["Ada J. Chan", "Ada J. Chan"]);
    expect(rows.find((r) => r.id === a.request.id)?.submittedName).toBe("Ada Chan");
    await editDirectory((state) => {
      state.doctors.find((d) => d.corpId === "ADA-01")!.active = false;
    });
    try {
      expect(await service.doctor(portalId, sessionToken, { corpId: "ADA-01" })).toMatchObject({
        state: "inactive",
      });
      rows = (await service.manage(owner, "2026-12")).requests;
      expect(rows.every((r) => r.identity === "inactive")).toBe(true);
      await expect(service.submit(portalId, sessionToken, input(12))).rejects.toMatchObject({
        status: 409,
      });
    } finally {
      await editDirectory((state) => {
        Object.assign(state.doctors.find((d) => d.corpId === "ADA-01")!, {
          active: true,
          name: "Ada Chan",
        });
      });
    }
    expect(await service.doctor(portalId, sessionToken, { corpId: "UNKNOWN" })).toEqual({
      state: "missing",
    });
    await expect(service.doctor(portalId, undefined, { corpId: "ADA-01" })).rejects.toMatchObject({
      status: 401,
    });
  });

  it("keeps one matching request when two managers exclude different rows from the same old confirmation", async () => {
    const a = await service.submit(portalId, sessionToken, input(22));
    const b = await service.submit(portalId, sessionToken, input(22));
    const expected = await removalInput(a.request.id);
    const outcomes = await Promise.allSettled([
      service.managerRemove(owner, a.request.id, expected),
      service.managerRemove(peer, b.request.id, expected),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((result) => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({ status: 409, code: "group_changed" });
    const kept = (await service.manage(owner, "2026-12")).requests;
    expect(kept).toHaveLength(1);
    const deleted = kept[0]!.id === a.request.id ? b.request.id : a.request.id;
    await expect(service.managerRemove(owner, deleted, expected)).resolves.toEqual({ ok: true });
    await service.managerRemove(peer, kept[0]!.id, await removalInput(kept[0]!.id));
    expect((await service.manage(owner, "2026-12")).requests).toEqual([]);
  });

  it("allows two managers to retry excluding the same row with the original decision", async () => {
    const a = await service.submit(portalId, sessionToken, input(23));
    const b = await service.submit(portalId, sessionToken, input(23));
    const expected = await removalInput(a.request.id);
    await expect(
      Promise.all([
        service.managerRemove(owner, a.request.id, expected),
        service.managerRemove(peer, a.request.id, expected),
      ]),
    ).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect((await service.manage(owner, "2026-12")).requests.map((row) => row.id)).toEqual([
      b.request.id,
    ]);
  });

  it("requires a new decision after matching submissions or withdrawals, but ignores unrelated groups", async () => {
    const a = await service.submit(portalId, sessionToken, input(24));
    const original = await removalInput(a.request.id);
    const b = await service.submit(portalId, sessionToken, input(24));
    await expect(service.managerRemove(owner, a.request.id, original)).rejects.toMatchObject({
      status: 409,
    });
    const both = await removalInput(a.request.id);
    await service.withdraw(portalId, sessionToken, b.request.id, {
      withdrawalToken: b.withdrawalToken,
    });
    await expect(service.managerRemove(owner, a.request.id, both)).rejects.toMatchObject({
      status: 409,
    });
    const latest = await removalInput(a.request.id);
    await service.submit(portalId, sessionToken, input(24, { kind: "no_round" }));
    await service.submit(portalId, sessionToken, input(25));
    await service.submit(portalId, sessionToken, input(24, { corpId: "ADA-02" }));
    await expect(service.managerRemove(owner, a.request.id, latest)).resolves.toEqual({ ok: true });
    expect((await service.manage(owner, "2026-12")).requests).toHaveLength(3);
  });

  it("rejects a stale name in the exclusion confirmation without losing either request", async () => {
    const a = await service.submit(portalId, sessionToken, input(26));
    await service.submit(portalId, sessionToken, input(26));
    const expected = await removalInput(a.request.id);
    await editDirectory((state) => {
      state.doctors.find((d) => d.corpId === "ADA-01")!.name = "Ada Renamed";
    });
    try {
      await expect(service.managerRemove(owner, a.request.id, expected)).rejects.toMatchObject({
        status: 409,
        code: "group_changed",
      });
      expect((await service.manage(owner, "2026-12")).requests).toHaveLength(2);
      await expect(
        service.managerRemove(owner, a.request.id, await removalInput(a.request.id)),
      ).resolves.toEqual({ ok: true });
    } finally {
      await editDirectory((state) => {
        state.doctors.find((d) => d.corpId === "ADA-01")!.name = "Ada Chan";
      });
    }
  });

  it("keeps separate unlinked legacy requests independently excludable", async () => {
    const records = [];
    for (const name of [" Old Doctor ", " Old Doctor "])
      records.push(
        await prisma.callRequest.create({
          data: {
            spaceId,
            name,
            nameKey: "old",
            date: "2026-12-27",
            type: "others",
            text: "Imported historical request",
            corpId: null,
          },
        }),
      );
    const first = await removalInput(records[0]!.id),
      second = await removalInput(records[1]!.id);
    expect(first.expectedGroupIds).toEqual([records[0]!.id]);
    expect(second.expectedGroupIds).toEqual([records[1]!.id]);
    await expect(
      Promise.all([
        service.managerRemove(owner, records[0]!.id, first),
        service.managerRemove(peer, records[1]!.id, second),
      ]),
    ).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect((await service.manage(owner, "2026-12")).requests).toEqual([]);
  });

  it("rejects unknown, pre-portal, or deleting Space URLs", async () => {
    const credentials = { username: "臨床醫生", ...(await service.portalPassword(owner)) };
    await expect(service.signInPortal(spaceId, credentials)).rejects.toMatchObject({ status: 401 });
    await expect(service.signInPortal("a".repeat(48), credentials)).rejects.toMatchObject({
      status: 401,
    });
    await prisma.space.update({ where: { id: spaceId }, data: { deletingAt: new Date() } });
    try {
      await expect(service.signInPortal(portalId, credentials)).rejects.toMatchObject({
        status: 401,
      });
      await expect(service.list(portalId, sessionToken)).rejects.toMatchObject({ status: 401 });
    } finally {
      await prisma.space.update({ where: { id: spaceId }, data: { deletingAt: null } });
    }
  });
});
