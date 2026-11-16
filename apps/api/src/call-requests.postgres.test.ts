import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CallRequestService } from "./call-requests.js";

const describePostgres = describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL);

describePostgres("call requests (PostgreSQL)", () => {
  const suffix = randomUUID();
  const organizationId = `call-org-${suffix}`;
  const spaceId = `call-space-${suffix}`;
  const otherSpaceId = `call-other-${suffix}`;
  const ownerId = `call-owner-${suffix}`;
  const memberId = `call-member-${suffix}`;
  const owner: Actor = {
    userId: ownerId,
    spaceId,
    email: "manager@example.test",
    isDeploymentOwner: false,
  };
  const member: Actor = { ...owner, userId: memberId };
  const otherOwner: Actor = { ...owner, spaceId: otherSpaceId };
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let service: CallRequestService;

  const input = (day: number, extra = {}) => ({
    name: "Ada Chan",
    date: `2026-12-${String(day).padStart(2, "0")}`,
    kind: "no_call",
    ...extra,
  });

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!, { poolMax: 10 });
    prisma = db.prisma;
    service = new CallRequestService(prisma);
    const createdAt = new Date();
    for (const id of [ownerId, memberId])
      await prisma.user.create({ data: { id, name: id, email: `${id}@example.test` } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Call requests test", slug: organizationId, createdAt },
    });
    for (const id of [spaceId, otherSpaceId])
      await prisma.space.create({ data: { id, organizationId, name: "Clinic" } });
    for (const id of [ownerId, memberId]) {
      await prisma.member.create({
        data: {
          id: `member-${id}`,
          userId: id,
          organizationId,
          role: id === ownerId ? "owner" : "member",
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
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("allows public submission and returns private details only in the creation result", async () => {
    const count = await prisma.user.count();
    const data = input(12, { kind: "prefer_round" });
    const saved = await service.submit(spaceId, data);
    expect(saved.request).toMatchObject(data);
    expect(saved.withdrawalToken).toMatch(/^[0-9a-f]{64}$/);
    const row = await prisma.callRequest.findUniqueOrThrow({ where: { id: saved.request.id } });
    expect(row.withdrawalTokenHash).not.toEqual(saved.withdrawalToken);
    expect(row.doctorId).toBeNull();
    expect(await service.list(spaceId)).toEqual({
      requests: [{ id: saved.request.id, name: data.name, submittedAt: saved.request.submittedAt }],
    });
    expect(await service.list(otherSpaceId)).toEqual({ requests: [] });
    expect(await prisma.user.count()).toBe(count);
  });

  it("enforces one monthly quota for Unicode, case, and space variations under concurrent submissions", async () => {
    const names = [
      "Ada Chan",
      " ada  chan ",
      "ADA CHAN",
      "Ａｄａ　Ｃｈａｎ",
      "ada\u00a0chan",
      "ada CHAN",
    ];
    const results = await Promise.allSettled(
      names.map((name, i) => service.submit(spaceId, input(i + 1, { name }))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ status: 409 });
    expect((await service.manage(owner, "2026-12")).requests.map((r) => r.name)).toEqual(
      Array(5).fill((await service.manage(owner, "2026-12")).requests[0]?.name),
    );
    await expect(service.submit(spaceId, input(8, { name: "Pat Chan" }))).resolves.toBeDefined();
    await expect(service.submit(otherSpaceId, input(8))).resolves.toBeDefined();
    await expect(service.submit(spaceId, input(8, { date: "2027-01-08" }))).resolves.toBeDefined();
  });

  it("requires the exact request and Space capability and releases quota after withdrawal", async () => {
    const entries = [];
    for (const day of [1, 2, 3, 4, 5]) entries.push(await service.submit(spaceId, input(day)));
    const [first, second] = entries;
    const requestId = first!.request.id;
    const correct = { withdrawalToken: first!.withdrawalToken };
    const incorrect = { withdrawalToken: second!.withdrawalToken };
    await expect(service.submit(spaceId, input(6))).rejects.toMatchObject({ status: 409 });
    await expect(service.withdraw(spaceId, requestId, {})).rejects.toMatchObject({
      name: "ZodError",
    });
    await expect(service.withdraw(spaceId, requestId, incorrect)).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.withdraw(otherSpaceId, requestId, correct)).rejects.toMatchObject({
      status: 404,
    });
    expect(await service.withdraw(spaceId, requestId, correct)).toEqual({ ok: true });
    await expect(service.withdraw(spaceId, requestId, correct)).rejects.toMatchObject({
      status: 404,
    });
    const replacement = await service.submit(spaceId, input(6));
    expect((await service.list(spaceId)).requests.map((entry) => entry.id)).toContain(
      replacement.request.id,
    );
    expect((await service.list(spaceId)).requests.map((entry) => entry.id)).not.toContain(
      requestId,
    );
  });

  it("keeps manager review in an authorized Space, sorted by person and target date", async () => {
    const zoe = await service.submit(spaceId, input(1, { name: "Zoe Lee", kind: "no_duty" }));
    const adaLate = await service.submit(spaceId, input(25, { kind: "no_round" }));
    const adaEarly = await service.submit(spaceId, input(10, { kind: "prefer_call" }));
    await service.submit(spaceId, input(1, { date: "2027-01-01" }));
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
    await prisma.teamMemberControl.create({
      data: { organizationId, userId: ownerId, state: "suspended" },
    });
    expect(await service.canManage(owner)).toBe(false);
    await expect(service.manage(owner, "2026-12")).rejects.toMatchObject({ status: 403 });
  });

  it("keeps legacy requests, including old request types and notes, private and manageable", async () => {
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
    expect(await service.list(spaceId)).toEqual({ requests: [] });
    expect((await service.manage(owner, "2026-12")).requests[0]).toMatchObject({
      id: old.id,
      name: "Ada Chan",
      date: "2026-12-03",
      kind: "other",
      legacy: { shift: "Night", text: "Prefer not to work late" },
    });
    for (const day of [1, 2, 4, 5]) await service.submit(spaceId, input(day));
    await expect(service.submit(spaceId, input(6))).rejects.toMatchObject({ status: 409 });
    await service.managerRemove(owner, old.id);
    await expect(service.submit(spaceId, input(6))).resolves.toBeDefined();
  });

  it("does not accept submissions to nonexistent or deleting Spaces", async () => {
    await expect(service.submit("missing-space", input(8))).rejects.toMatchObject({ status: 404 });
    await prisma.space.update({ where: { id: otherSpaceId }, data: { deletingAt: new Date() } });
    try {
      await expect(service.submit(otherSpaceId, input(8))).rejects.toMatchObject({ status: 404 });
      await expect(service.list(otherSpaceId)).rejects.toMatchObject({ status: 404 });
    } finally {
      await prisma.space.update({ where: { id: otherSpaceId }, data: { deletingAt: null } });
    }
  });
});
