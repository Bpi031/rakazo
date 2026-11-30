import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CallRequestService } from "./call-requests.js";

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
    name: "Ada Chan",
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

  beforeEach(async () => {
    await prisma.callRequest.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.teamMemberControl.deleteMany({ where: { organizationId } });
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

  it("binds exactly one permanent page to the account across two Spaces and never stores plain passwords", async () => {
    expect(await service.portal(peer)).toEqual({ portal: null });
    const first = await service.portal(owner);
    expect(first.portal).toEqual({ id: portalId, spaceId, username: "臨床醫生" });
    expect(portalId).toMatch(/^[a-f0-9]{48}$/);
    const { password } = await service.portalPassword(owner);
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(await service.portalPassword(otherOwner)).toEqual({ password });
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
    expect(saved.request).toMatchObject(data);
    expect(saved.withdrawalToken).toMatch(/^[0-9a-f]{64}$/);
    const row = await prisma.callRequest.findUniqueOrThrow({ where: { id: saved.request.id } });
    expect(row).toMatchObject({ portalId, doctorId: null });
    expect(row.withdrawalTokenHash).not.toEqual(saved.withdrawalToken);
    expect(await service.list(portalId, sessionToken)).toEqual({
      requests: [{ id: saved.request.id, name: data.name, submittedAt: saved.request.submittedAt }],
    });

    const other = await createPage(peer);
    await expect(service.list(other.portal.id, sessionToken)).rejects.toMatchObject({
      status: 401,
    });
    expect(await service.list(other.portal.id, other.sessionToken)).toEqual({ requests: [] });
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
    await expect(service.list(portalId, fresh.sessionToken)).resolves.toEqual({ requests: [] });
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

  it("enforces a single monthly quota for Unicode, case, and space variations under concurrent submissions", async () => {
    const names = [
      "Ada Chan",
      " ada  chan ",
      "ADA CHAN",
      "Ａｄａ　Ｃｈａｎ",
      "ada\u00a0chan",
      "ada CHAN",
    ];
    const results = await Promise.allSettled(
      names.map((name, i) => service.submit(portalId, sessionToken, input(i + 1, { name }))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ status: 409 });
    const { requests } = await service.manage(owner, "2026-12");
    expect(requests.map((r) => r.name)).toEqual(Array(5).fill(requests[0]?.name));
    await expect(
      service.submit(portalId, sessionToken, input(8, { name: "Pat Chan" })),
    ).resolves.toBeDefined();
    const other = await createPage({ ...peer, spaceId: otherSpaceId });
    await expect(
      service.submit(other.portal.id, other.sessionToken, input(8)),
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
    await expect(
      service.withdraw(portalId, sessionToken, requestId, correct),
    ).rejects.toMatchObject({ status: 404 });
    const replacement = await service.submit(portalId, sessionToken, input(6));
    const ids = (await service.list(portalId, sessionToken)).requests.map((entry) => entry.id);
    expect(ids).toContain(replacement.request.id);
    expect(ids).not.toContain(requestId);
  });

  it("keeps authorized manager review sorted by person and day and preserves exclusions", async () => {
    const zoe = await service.submit(
      portalId,
      sessionToken,
      input(1, { name: "Zoe Lee", kind: "no_duty" }),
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
    await expect(service.managerRemove(member, adaEarly.request.id)).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.managerRemove(otherOwner, adaEarly.request.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(await service.managerRemove(owner, adaEarly.request.id)).toEqual({ ok: true });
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

  it("keeps legacy and anonymous requests private and manageable, with their existing quota contribution", async () => {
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
    expect(await service.list(portalId, sessionToken)).toEqual({ requests: [] });
    expect((await service.manage(owner, "2026-12")).requests[0]).toMatchObject({
      id: old.id,
      name: "Ada Chan",
      date: "2026-12-03",
      kind: "other",
      legacy: { shift: "Night", text: "Prefer not to work late" },
    });
    for (const day of [1, 2, 4, 5]) await service.submit(portalId, sessionToken, input(day));
    await expect(service.submit(portalId, sessionToken, input(6))).rejects.toMatchObject({
      status: 409,
    });
    await service.managerRemove(owner, old.id);
    await expect(service.submit(portalId, sessionToken, input(6))).resolves.toBeDefined();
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
