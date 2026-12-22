import { createHash, randomUUID } from "node:crypto";
import type {
  Actor,
  DirectoryView,
  HospitalDoctor,
  HospitalResult,
  HospitalWardView,
} from "@rakazo/contracts";
import { createDb } from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedHospitalDoctors } from "./hospital-fixture.js";
import { mountHospital } from "./hospital-http.js";
import { findHospitalDoctor } from "./hospital-store.js";

const suite = describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL);
suite("hospital workflow with distinct accounts", () => {
  const spaceId = randomUUID(),
    other = randomUUID(),
    org = randomUUID(),
    secret = randomUUID();
  const manager = randomUUID(),
    secretary = randomUUID(),
    roster = randomUUID(),
    viewer = randomUUID();
  const users = [manager, secretary, roster, viewer];
  const app = new Hono();
  const origin = "https://web.example.test";
  const month = "2027-02";
  const email = "doctor@clinic.test";
  const entry = {
    type: "L6",
    start: "2027-02-09",
    end: "2027-02-11",
    startHalf: "FULL",
    endHalf: "FULL",
    notes: "Annual",
  };
  const headers = { "content-type": "application/json", origin };
  let db: ReturnType<typeof createDb>;
  let code = "";
  function call(action: string, input: unknown = {}, user: string = manager, cookie = "") {
    return app.request(`/api/hospital/${action}`, {
      method: "POST",
      headers: { ...headers, "x-fixture-user": user, authorization: `Bearer ${cookie}` },
      body: JSON.stringify(input),
    });
  }
  async function ok<T = unknown>(
    action: string,
    input: unknown,
    user: string = manager,
    cookie = "",
  ): Promise<T> {
    const response = await call(action, input, user, cookie);
    const value = await response.json();
    expect(response.status, `${action}: ${JSON.stringify(value)}`).toBe(200);
    return value as T;
  }
  const directory = () => ok<DirectoryView>("directory", { month });
  const ward = () => ok<HospitalWardView>("ward", { month }, secretary);
  const planned = () => ok<HospitalResult<"plannedLeave">>("plannedLeave", { month }, roster);
  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    const { prisma } = db;
    const createdAt = new Date();
    for (const id of users)
      await prisma.user.create({ data: { id, name: id, email: `${id}@example.test` } });
    await prisma.organization.create({ data: { id: org, name: "Clinic", slug: org, createdAt } });
    for (const id of [spaceId, other])
      await prisma.space.create({ data: { id, organizationId: org, name: "Staff" } });
    for (const userId of users) {
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: org,
          userId,
          role: userId === manager ? "owner" : "member",
          createdAt,
        },
      });
      await prisma.spaceMember.create({
        data: { id: randomUUID(), spaceId, organizationId: org, userId, createdAt },
      });
    }
    mountHospital(
      app,
      {
        prisma,
        secret,
        actor: async (req) => {
          const userId = req.headers.get("x-fixture-user");
          return userId
            ? ({
                spaceId,
                userId,
                email: "admin@example.test",
                isDeploymentOwner: false,
              } satisfies Actor)
            : null;
        },
        domain: "clinic.test",
        email: {
          describe: () => {
            throw new Error("unused");
          },
          send: async (message) => {
            code = message.text.match(/\d{6}/u)?.[0] ?? "";
          },
        },
      },
      { webOrigin: origin },
    );
    expect((await call("directory", { month })).status).toBe(404);
    expect((await call("installApp", {}, viewer)).status).toBe(403);
    expect(await ok("appStatus", {})).toMatchObject({ installed: false, canManage: true });
    expect(await ok("installApp", {})).toMatchObject({ installed: true });
    await seedHospitalDoctors(
      prisma,
      spaceId,
      [
        { corpId: "D1", name: "Alex Lee" },
        { corpId: "D2", name: "Alex Lee" },
      ],
      secret,
    );
  });
  afterAll(async () => {
    if (!db) return;
    await db.prisma.organization.deleteMany({ where: { id: org } });
    await db.prisma.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  it("isolates an unverified claim, remembers distinct people, merges applications, retains approvals and hands off workbooks", async () => {
    expect((await call("directory", { month }, viewer)).status).toBe(403);
    expect((await call("sendCode", { spaceId, email: "other@example.test" })).status).toBe(400);
    expect((await call("sendCode", { spaceId, email, corpId: "d1" })).status).toBe(200);
    expect((await call("sendCode", { spaceId, email })).status).toBe(429);
    expect(code).toMatch(/^\d{6}$/);
    const verified = await call("verifyCode", { spaceId, email, code });
    expect(await verified.json()).toMatchObject({ needsRegistration: true });
    const cookie = verified.headers.get("x-leave-session") ?? "";
    expect(cookie).toHaveLength(64);
    expect((await call("verifyCode", { spaceId, email, code })).status).toBe(401);
    expect((await call("mine", { spaceId: other }, "", cookie)).status).toBe(404);
    await ok("register", { spaceId, alias: "A Lee", employee: true }, "", cookie);
    const additionalReasons = ["AIM interim", "Training"];
    const submission = {
      spaceId,
      entry: { ...entry, additionalReasons },
      operationId: randomUUID(),
    };
    await ok("apply", submission, "", cookie);
    await ok("apply", submission, "", cookie);
    const pending = await ok<{ doctor: HospitalDoctor; requests: { id: string }[] }>(
      "mine",
      { spaceId },
      "",
      cookie,
    );
    expect(pending.doctor.verified).toBe(false);
    expect(pending.requests).toHaveLength(1);
    expect(pending.requests[0]).toMatchObject({ versions: [{ type: "L6", additionalReasons }] });
    const id = pending.requests[0]!.id;
    const token = async () =>
      (await ok<{ reviewTokens: Record<string, string> }>("leave", { month })).reviewTokens[id];
    const review = {
      id,
      version: 1,
      decision: "approved",
      reason: "Reviewed",
      reviewToken: await token(),
    };
    expect((await call("review", review)).status).toBe(409);
    await ok("access", {
      revision: (await directory()).revision,
      role: "maintainer",
      userId: viewer,
    });
    expect(await ok("permissions", {}, viewer)).toEqual({
      directory: true,
      ward: false,
      leave: false,
      plannedLeave: false,
      canProxy: false,
      canReview: false,
    });
    expect((await call("review", review, viewer)).status).toBe(403);
    await ok("access", {
      revision: (await directory()).revision,
      role: "approver",
      userId: viewer,
    });
    expect((await call("directory", { month }, viewer)).status).toBe(403);
    expect(await ok("leave", { month }, viewer)).toMatchObject({
      canEdit: false,
      duplicateCount: 2,
    });
    const initial = await directory();
    expect(initial.duplicates).toHaveLength(2);
    const [a, b] = initial.doctors;
    await ok("resolve", { revision: initial.revision, keep: a!.id, other: b!.id, merge: false });
    expect((await directory()).duplicates).toHaveLength(1);
    await ok("resolve", {
      revision: (await directory()).revision,
      keep: a!.id,
      other: pending.doctor.id,
      merge: true,
    });
    expect((await directory()).duplicates).toHaveLength(0);
    expect((await call("mine", { spaceId }, "", cookie)).status).toBe(401);
    expect((await directory()).doctors.find((d) => d.id === a!.id)?.email).toBe(email);
    for (const [corpId, status] of [
      [undefined, 403],
      ["D1", 200],
      [undefined, 200],
    ] as const) {
      await ok("sendCode", { spaceId, email, corpId });
      const login = await call("verifyCode", { spaceId, email, code });
      expect(login.status).toBe(status);
      if (status === 200) {
        const token = login.headers.get("x-leave-session")!;
        expect(await ok("mine", { spaceId }, "", token)).toMatchObject({ requests: [{ id }] });
        await ok("logout", { spaceId }, "", token);
        expect((await call("mine", { spaceId }, "", token)).status).toBe(401);
      }
    }
    for (const [role, userId] of [
      ["secretary", secretary],
      ["roster", roster],
    ]) {
      await ok("access", { revision: (await directory()).revision, role, userId });
    }
    expect((await call("review", review, secretary)).status).toBe(403);
    expect((await call("leave", { month }, secretary)).status).toBe(403);
    expect((await call("proxyDoctors", {}, roster)).status).toBe(403);
    expect(await ok("proxyDoctors", {}, secretary)).toEqual({
      doctors: [a, b].map((d) => ({ id: d!.id, name: d!.name, corpId: d!.corpId })),
    });
    expect(
      (
        await call(
          "proxy",
          { operationId: randomUUID(), entry, corpId: "D1", requestId: id, expectedVersion: 1 },
          secretary,
        )
      ).status,
    ).toBe(403);
    const otherEntry = { ...entry, start: "2027-07-08", end: "2027-07-08" };
    const proxy = { operationId: randomUUID(), entry: otherEntry, corpId: "D2" };
    await Promise.all([ok("proxy", proxy, secretary), ok("proxy", proxy, secretary)]);
    const july = await ok<{ requests: { doctorId: string }[] }>(
      "leave",
      { month: "2027-07" },
      viewer,
    );
    expect(july.requests.map((r) => r.doctorId)).toEqual([b!.id]);
    expect((await call("leave", { month }, roster)).status).toBe(403);
    expect((await call("plannedLeave", { month }, secretary)).status).toBe(403);
    expect((await call("plannedLeave", { month }, viewer)).status).toBe(403);
    expect((await call("plannedLeave", { month }, "", cookie)).status).toBe(401);
    expect((await call("plannedLeave", { month, spaceId: other }, roster)).status).toBe(400);
    expect((await call("review", { ...review, reviewToken: "a".repeat(64) }, roster)).status).toBe(
      403,
    );
    expect((await call("proxy", proxy, roster)).status).toBe(403);
    const settings = await ok<HospitalResult<"leave">>("leave", { month }, viewer);
    expect(
      (
        await call(
          "settings",
          { settings: settings.settings, rulesVersion: settings.rulesVersion },
          roster,
        )
      ).status,
    ).toBe(403);
    await ok(
      "settings",
      { settings: settings.settings, rulesVersion: settings.rulesVersion },
      viewer,
    );
    expect(await planned()).toEqual({ spaceId, doctors: [], entries: [] });
    const fields = { participation: "Out2", team: "A", priority: "RS1", eligibleCall: "A/B" };
    await ok(
      "saveMonth",
      { month, fields, doctorId: a!.id, revision: (await directory()).revision },
      roster,
    );
    expect((await ok<DirectoryView>("directory", { month: "2027-01" })).monthly).toEqual({});
    expect((await ward()).doctors[0]).toMatchObject(fields);
    expect((await ward()).doctors[0]).not.toHaveProperty("leave");
    expect((await directory()).plannedLeave[a!.id]).toEqual([]);
    expect((await call("review", review)).status).toBe(409);
    review.reviewToken = await token();
    await ok("review", review, viewer);
    expect((await call("review", review)).status).toBe(409);
    const original = await ward();
    const originalLeave = (await directory()).plannedLeave[a!.id];
    expect(originalLeave).toHaveLength(3);
    expect((await ok<HospitalResult<"leave">>("leave", { month }, viewer)).requests).toMatchObject([
      { id, versions: [{ type: "L6", status: "approved", additionalReasons }] },
    ]);
    const approved = await planned();
    expect(approved).toEqual({
      spaceId,
      doctors: [
        {
          id: a!.id,
          corpId: a!.corpId,
          name: a!.name,
          position: a!.position,
          active: true,
          senior: a!.senior,
        },
      ],
      entries: [
        {
          id,
          doctorId: a!.id,
          period: {
            type: entry.type,
            start: entry.start,
            end: entry.end,
            startHalf: entry.startHalf,
            endHalf: entry.endHalf,
          },
        },
      ],
    });
    const workbook = Buffer.from("PK\u0003\u0004xl/workbook.xml").toString("base64");
    const fileHash = (file: string) =>
      createHash("sha256").update(Buffer.from(file, "base64")).digest("hex");
    const payload = {
      month,
      revision: original.revision,
      publicationToken: original.publicationToken,
      reviewedFiles: { workbookHash: fileHash(workbook), contactsHash: fileHash(workbook) },
      filename: "ward.xlsx",
      workbook,
      contacts: workbook,
      acknowledgedUnconfirmed: ["D2"],
    };
    expect((await call("publish", payload, roster)).status).toBe(403);
    await ok(
      "saveMonth",
      {
        month: "2027-01",
        fields,
        doctorId: a!.id,
        revision: original.revision,
      },
      roster,
    );
    const unrelated = await ward();
    expect(unrelated.revision).toBeGreaterThan(original.revision);
    expect(unrelated.publicationToken).toBe(original.publicationToken);
    await ok("publish", payload, secretary);
    const published = await ward();
    const batchId = published.handoff!.batchId;
    expect(await ok("download", { month, batchId }, roster)).toMatchObject({ workbook });
    expect((await call("download", { month, batchId }, viewer)).status).toBe(403);
    const secondFile = Buffer.from("PK\u0003\u0004xl/workbook.xml revised").toString("base64");
    expect(
      (await call("publish", { ...payload, revision: published.revision }, secretary)).status,
    ).toBe(409);
    const replacement = {
      ...payload,
      revision: published.revision,
      publicationToken: published.publicationToken,
      contacts: secondFile,
    };
    expect((await call("publish", replacement, secretary)).status).toBe(409);
    await ok(
      "publish",
      {
        ...replacement,
        reviewedFiles: { ...payload.reviewedFiles, contactsHash: fileHash(secondFile) },
      },
      secretary,
    );
    expect((await call("download", { month, batchId }, roster)).status).toBe(409);
    expect(await ok("download", { month, batchId, archive: true }, roster)).toMatchObject({
      archived: true,
      contacts: workbook,
    });
    const newBatch = (await ward()).handoff!.batchId;
    expect(await ok("download", { month, batchId: newBatch }, roster)).toMatchObject({
      archived: false,
      contacts: secondFile,
    });
    await ok("proxy", {
      operationId: randomUUID(),
      requestId: id,
      expectedVersion: 1,
      corpId: "D1",
      entry: { ...entry, endHalf: "AM" },
    });
    expect(
      (
        await call("proxy", {
          operationId: randomUUID(),
          requestId: id,
          expectedVersion: 1,
          corpId: "D1",
          entry,
        })
      ).status,
    ).toBe(409);
    expect((await directory()).plannedLeave[a!.id]).toEqual(originalLeave);
    expect(await planned()).toEqual(approved);
    await ok("review", {
      ...review,
      reviewToken: await token(),
      decision: "declined",
      reason: "Retain original",
      version: 2,
    });
    expect((await directory()).plannedLeave[a!.id]).toEqual(originalLeave);
    await ok("proxy", {
      operationId: randomUUID(),
      requestId: id,
      expectedVersion: 2,
      corpId: "D1",
      entry: { ...entry, endHalf: "AM" },
    });
    await ok("review", { ...review, reviewToken: await token(), version: 3 });
    const current = await ward();
    expect((await directory()).plannedLeave[a!.id]?.at(-1)?.part).toBe("AM");
    expect((await planned()).entries[0]?.period.endHalf).toBe("AM");
    expect(current.handoff?.stale).toBe(false);
    expect((await call("download", { month, batchId: newBatch }, roster)).status).toBe(200);
    expect((await call("publish", payload, secretary)).status).toBe(409);
    expect(
      (await db.prisma.$transaction((tx) => findHospitalDoctor(tx, spaceId, "d1", secret)))?.name,
    ).toBe("Alex Lee");
    expect(
      await db.prisma.$transaction((tx) => findHospitalDoctor(tx, other, "d1", secret)),
    ).toBeNull();
    for (const [version, excludedDates, days] of [
      [4, ["2027-02-10"], 2],
      [5, ["2027-02-09", "2027-02-10", "2027-02-11"], 0],
    ] as const) {
      const prior = (await directory()).plannedLeave[a!.id];
      await ok("proxy", {
        operationId: randomUUID(),
        requestId: id,
        expectedVersion: version - 1,
        corpId: "D1",
        entry: { ...entry, excludedDates },
      });
      expect((await directory()).plannedLeave[a!.id]).toEqual(prior);
      await ok("review", { ...review, reviewToken: await token(), version });
      const plan = (await directory()).plannedLeave[a!.id];
      expect(plan).toHaveLength(days);
      expect((await planned()).entries.map(({ period }) => period.excludedDates)).toEqual(
        days ? [excludedDates] : [],
      );
      expect((await ward()).publicationToken).toBe(current.publicationToken);
    }
    const row = await db.prisma.hospitalRecord.findFirstOrThrow({
      where: { spaceId, key: "directory" },
    });
    expect(Buffer.from(row.value).toString()).not.toContain(email);
  }, 30000);
  it("saves unrelated monthly edits independently and refuses two writes from one stale version", async () => {
    const { doctors, revision } = await directory();
    const fields = { team: "A", priority: "", eligibleCall: "", participation: "In" };
    const baseline = { revision, doctorId: doctors[0]!.id, month: "2032-04", fields, base: null };
    await Promise.all([
      ok("saveMonth", baseline),
      ok("saveMonth", { ...baseline, month: "2032-05" }),
    ]);
    const responses = await Promise.all(
      ["B", "C"].map((team) =>
        call("saveMonth", { ...baseline, base: fields, fields: { ...fields, team } }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const otherMonth = await ok<DirectoryView>("directory", { month: "2032-05" });
    expect(otherMonth.monthly[baseline.doctorId]?.team).toBe("A");
  });
  it("remembers a name match until new identity evidence arrives", async () => {
    const { doctors, revision } = await directory();
    const first = doctors[0]!;
    const newDoctor = {
      ...first,
      id: "",
      corpId: "TEMP",
      email: "",
      verified: false,
      position: "CON",
      senior: false,
    };
    await ok("saveDoctor", { doctor: newDoctor, revision });
    const pending = await directory();
    const second = pending.doctors.find((d) => d.corpId === "TEMP")!;
    expect(second.senior).toBe(true);
    await ok("resolve", {
      keep: first.id,
      other: second.id,
      revision: pending.revision,
      merge: false,
    });
    const paired = async () =>
      (await directory()).duplicates.some(
        (ids) => ids.includes(first.id) && ids.includes(second.id),
      );
    expect(await paired()).toBe(false);
    const updated = { ...second, specialty: "Surgery" };
    await ok("saveDoctor", { doctor: updated, base: second, revision });
    expect(await paired()).toBe(false);
    expect(
      (
        await call("saveDoctor", {
          doctor: { ...second, name: "Lost edit" },
          base: second,
          revision,
        })
      ).status,
    ).toBe(409);
    await ok("saveDoctor", {
      doctor: { ...updated, corpId: first.corpId },
      base: updated,
      revision,
    });
    expect(await paired()).toBe(true);
  });
  it("does not allow unlimited challenge retries", async () => {
    const mail = "staff@clinic.test";
    await ok("sendCode", { spaceId, email: mail });
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++)
      expect((await call("verifyCode", { spaceId, email: mail, code: wrong })).status).toBe(401);
    expect((await call("verifyCode", { spaceId, email: mail, code })).status).toBe(401);
  });
});
