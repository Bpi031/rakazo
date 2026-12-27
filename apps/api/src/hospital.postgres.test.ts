import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import { leaveAction } from "./hospital-leave.js";
import { findHospitalDoctor, HospitalStore, hashKey } from "./hospital-store.js";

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
  const reset = async (id: string) => {
    const { doctors, revision, passwordReviewKeys } = await directory();
    const doctorId = doctors.find((d) => d.corpId === id)!.id;
    const args = { doctorId, revision, reviewKey: passwordReviewKeys![doctorId] };
    expect((await call("resetDoctorPassword", args, viewer)).status).toBe(403);
    const credential = await ok<HospitalResult<"resetDoctorPassword">>("resetDoctorPassword", args);
    expect(credential).toMatchObject({ corpId: id, doctorId });
    expect((await call("resetDoctorPassword", args)).status).toBe(409);
    return credential;
  };
  const password = randomUUID();
  const login = async (id: string, pw: string, mustChange: boolean) => {
    const response = await call("doctorLogin", { spaceId, corpId: id, password: pw }, "");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mustChange });
    return response.headers.get("x-leave-session")!;
  };
  const activate = async (id: string) => {
    const credential = await reset(id);
    const temp = await login(id, credential.password, true);
    expect((await call("mine", { spaceId }, "", temp)).status).toBe(403);
    expect((await call("doctorDuties", { spaceId }, "", temp)).status).toBe(403);
    expect(
      (await call("doctorPassword", { spaceId, password: credential.password }, "", temp)).status,
    ).toBe(400);
    const before = await directory();
    const changed = await call("doctorPassword", { spaceId, password }, "", temp);
    expect(changed.status).toBe(200);
    const stale = { doctorId: credential.doctorId, revision: before.revision };
    expect((await call("resetDoctorPassword", stale)).status).toBe(409);
    expect(
      (
        await call("resetDoctorPassword", {
          ...stale,
          reviewKey: before.passwordReviewKeys![credential.doctorId],
        })
      ).status,
    ).toBe(409);
    expect((await call("mine", { spaceId }, "", temp)).status).toBe(401);
    expect(
      (await call("doctorLogin", { spaceId, corpId: id, password: credential.password }, ""))
        .status,
    ).toBe(401);
    return changed.headers.get("x-leave-session")!;
  };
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
    // A pre-upgrade, self-registered profile may have a legitimate pending
    // application. Neither its email session nor its claimed ID grants access.
    const cookie = randomBytes(32).toString("hex");
    const claim: HospitalDoctor = {
      id: randomUUID(),
      corpId: "D1",
      email,
      name: "A Lee",
      aliases: ["A Lee"],
      employee: true,
      active: true,
      verified: false,
      senior: false,
      position: "",
      specialty: "",
    };
    const additionalReasons = ["AIM interim", "Training"];
    const submission = {
      spaceId,
      entry: { ...entry, additionalReasons },
      operationId: randomUUID(),
    };
    const id = await db.prisma.$transaction(async (tx) => {
      const store = new HospitalStore(tx, spaceId, secret);
      await store.lock();
      const state = await store.read();
      state.doctors.push(claim);
      state.bindings[claim.id] = email;
      await store.save(state, claim.id, "legacy registration", claim.id);
      await store.put(
        `session:${hashKey(secret, cookie)}`,
        { email, corpId: claim.corpId, doctorId: claim.id },
        new Date(Date.now() + 3600000),
      );
      await leaveAction(store, state, claim.id, "apply", submission, claim);
      return state.requests.find((request) => request.doctorId === claim.id)!.id;
    });
    expect((await call("mine", { spaceId }, "", cookie)).status).toBe(401);
    expect((await call("apply", submission, "", cookie)).status).toBe(401);
    expect(
      (
        await call("resetDoctorPassword", {
          doctorId: claim.id,
          revision: (await directory()).revision,
        })
      ).status,
    ).toBe(409);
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
      other: claim.id,
      merge: true,
    });
    expect((await directory()).duplicates).toHaveLength(0);
    expect((await call("mine", { spaceId }, "", cookie)).status).toBe(401);
    expect((await directory()).doctors.find((d) => d.id === a!.id)?.email).toBe(email);
    const session = await activate("D1");
    expect((await call("mine", { spaceId: other }, "", session)).status).toBe(404);
    expect(await ok("mine", { spaceId }, "", session)).toMatchObject({
      doctor: { id: a!.id, verified: true },
      requests: [{ id, versions: [{ type: "L6", additionalReasons }] }],
    });
    await ok("logout", { spaceId }, "", session);
    expect((await call("mine", { spaceId }, "", session)).status).toBe(401);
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
    expect((await call("supplement", { month }, viewer)).status).toBe(403);
    expect((await call("supplement", { month }, secretary)).status).toBe(403);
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
    const snapshot = await ok<HospitalResult<"supplement">>("supplement", { month }, roster);
    expect(await ok("directory", { month }, roster)).not.toHaveProperty("passwordReviewKeys");
    expect(snapshot.directory.monthly[a!.id]).toEqual({
      team: "A",
      priority: "RS1",
      participation: "Out2",
    });
    expect(snapshot.directory.doctors[0]).not.toHaveProperty("email");
    expect(snapshot.leave.entries).toEqual((await planned()).entries);
    expect(snapshot.duty).toEqual({ month, spaceId, requests: [] });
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
    expect((await call("saveMonth", baseline)).status).toBe(409);
    await Promise.all([
      ok("saveMonth", { ...baseline, explicitParticipation: true }),
      ok("saveMonth", { ...baseline, month: "2032-05", explicitParticipation: true }),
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
    const inactive = { ...updated, corpId: first.corpId, active: false };
    await ok("saveDoctor", { doctor: inactive, revision: (await directory()).revision });
    expect(await paired()).toBe(true);
    const resolve = { keep: first.id, other: inactive.id, revision: (await directory()).revision };
    expect((await call("resolve", { ...resolve, merge: false })).status).toBe(409);
    await ok("resolve", { ...resolve, merge: true });
    expect(await paired()).toBe(false);
  });
  it("does not expose the old email verification or self-registration routes", async () => {
    for (const action of ["sendCode", "verifyCode", "register"]) {
      expect((await call(action, { spaceId, email }, "")).status).toBe(404);
    }
  });
  it("accepts an unrelated edit but rejects stale password reviews even with the latest revision", async () => {
    const corpId = "REISSUE";
    await seedHospitalDoctors(db.prisma, spaceId, [{ corpId, name: "First Doctor" }], secret);
    const view = await directory();
    const doctorId = view.doctors.find((doctor) => doctor.corpId === corpId)!.id;
    const reviewKey = view.passwordReviewKeys![doctorId];
    expect(reviewKey).toMatch(/^[a-f0-9]{64}$/);
    await seedHospitalDoctors(
      db.prisma,
      spaceId,
      [{ corpId: "OTHER", name: "Another Doctor" }],
      secret,
    );
    expect((await directory()).revision).toBeGreaterThan(view.revision);
    const input = { doctorId, revision: view.revision, reviewKey };
    expect((await call("resetDoctorPassword", input)).status).toBe(200);
    expect((await call("resetDoctorPassword", input)).status).toBe(409);
    const next = await directory();
    expect(next.passwordReviewKeys![doctorId]).not.toBe(reviewKey);
    expect((await call("resetDoctorPassword", { ...input, revision: next.revision })).status).toBe(
      409,
    );
  });
  it("ends personal access when a doctor switches to the shared Guest portal", async () => {
    const corpId = "ROTATE-01";
    await seedHospitalDoctors(db.prisma, spaceId, [{ corpId, name: "Rotating Doctor" }], secret);
    const session = await activate(corpId);
    const { doctors, revision } = await directory();
    const base = doctors.find((doctor) => doctor.corpId === corpId)!;
    await ok("saveDoctor", { doctor: { ...base, rotating: true }, revision, base });
    expect((await call("mine", { spaceId }, "", session)).status).toBe(401);
    expect((await call("doctorDuties", { spaceId }, "", session)).status).toBe(401);
    expect(
      (
        await call("resetDoctorPassword", {
          doctorId: base.id,
          revision: (await directory()).revision,
        })
      ).status,
    ).toBe(409);
  });
  it("limits browser failures across doctors and accepts a valid login after expiry", async () => {
    const corpId = "BROWSER-01";
    await seedHospitalDoctors(db.prisma, spaceId, [{ corpId, name: "Example Doctor" }], secret);
    const credential = await reset(corpId);
    const first = await call("doctorLogin", { spaceId, corpId: "UNASSIGNED", password }, "");
    expect(first.status).toBe(401);
    expect(first.headers.get("x-leave-session")).toBeNull();
    const header = first.headers.get("set-cookie")!;
    expect(header).toMatch(/^rakazo-doctor-browser=[a-f0-9]{32};/);
    for (const part of [
      "HttpOnly",
      "Secure",
      "SameSite=Strict",
      "Max-Age=1800",
      "Path=/api/hospital/doctorLogin",
    ])
      expect(header).toContain(part);
    const cookie = header.split(";")[0]!;
    const marker = cookie.split("=")[1]!;
    const key = `doctor-failures:${hashKey(secret, `browser:${spaceId}:${marker}`)}`;
    const where = { spaceId_key: { spaceId, key } };
    const saved = await db.prisma.hospitalRecord.findUniqueOrThrow({ where });
    expect(saved.expiresAt).not.toBeNull();
    const start = saved.expiresAt!.getTime() - 600_000;
    // Set up the last allowed failure without exercising a series of password attempts.
    await db.prisma.$transaction(async (tx) => {
      const store = new HospitalStore(tx, spaceId, secret);
      await store.lock();
      await store.put(key, { count: 9, start }, saved.expiresAt);
    });
    const submit = (id: string, value: string) =>
      app.request("/api/hospital/doctorLogin", {
        method: "POST",
        headers: { ...headers, cookie },
        body: JSON.stringify({ spaceId, corpId: id, password: value }),
      });
    const last = await submit("UNASSIGNED-2", password);
    expect(last.status).toBe(401);
    expect(last.headers.get("set-cookie")).toContain(cookie);
    const blocked = await submit(corpId, credential.password);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(blocked.headers.get("retry-after"))).toBeLessThanOrEqual(600);
    expect(blocked.headers.get("x-leave-session")).toBeNull();
    expect(blocked.headers.get("set-cookie")).toBeNull();
    expect((await db.prisma.hospitalRecord.findUniqueOrThrow({ where })).expiresAt).toEqual(
      saved.expiresAt,
    );
    await db.prisma.hospitalRecord.update({ where, data: { expiresAt: new Date(0) } });
    const recovered = await submit(corpId, credential.password);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("x-leave-session")).toBeTruthy();
    expect(await recovered.json()).toMatchObject({
      doctorId: credential.doctorId,
      mustChange: true,
    });
  });
  it("binds Leave and Duty to a verified account, changes temporary passwords and revokes old sessions", async () => {
    const corpId = "FORMAL-01",
      name = "Example Doctor";
    await seedHospitalDoctors(
      db.prisma,
      spaceId,
      [
        { corpId, name },
        { corpId: "FORMAL-02", name },
      ],
      secret,
    );
    const first = await activate(corpId);
    await ok("apply", { spaceId, operationId: randomUUID(), entry }, "", first);
    const duty = {
      spaceId,
      corpId,
      confirmedName: name,
      date: "2030-07-03",
      kind: "no_call",
      operationId: randomUUID(),
    };
    const saved = await ok<HospitalResult<"submitDuty">>("submitDuty", duty, "", first);
    const supplement = () => ok<HospitalResult<"supplement">>("supplement", { month: "2030-07" });
    expect((await supplement()).duty.requests).toEqual([
      { corpId, date: duty.date, kind: duty.kind },
    ]);
    expect(saved).not.toHaveProperty("withdrawalToken");
    await ok("logout", { spaceId }, "", first);
    expect((await call("doctorDuties", { spaceId }, "", first)).status).toBe(401);
    const fresh = await login(corpId, password, false);
    expect(await ok("submitDuty", duty, "", fresh)).toEqual(saved);
    expect(await ok("mine", { spaceId }, "", fresh)).toMatchObject({
      doctor: { corpId },
      requests: [{ versions: [{ notes: entry.notes }] }],
    });
    expect(await ok("doctorDuties", { spaceId }, "", fresh)).toEqual({ requests: [saved.request] });
    const second = await activate("FORMAL-02");
    expect(await ok("doctorDuties", { spaceId }, "", second)).toEqual({ requests: [] });
    expect(await ok("mine", { spaceId }, "", second)).toMatchObject({ requests: [] });
    expect((await call("submitDuty", duty, "", second)).status).toBe(403);
    const withdraw = { spaceId, id: saved.request.id };
    expect((await call("withdrawDuty", withdraw, "", second)).status).toBe(404);
    await ok("withdrawDuty", withdraw, "", fresh);
    expect((await supplement()).duty.requests).toEqual([]);
    expect(await ok("doctorDuties", { spaceId }, "", fresh)).toEqual({ requests: [] });
    expect(await ok("submitDuty", duty, "", fresh)).toMatchObject({ withdrawn: true });
    await reset(corpId);
    expect((await call("mine", { spaceId }, "", fresh)).status).toBe(401);
    expect((await call("doctorDuties", { spaceId }, "", fresh)).status).toBe(401);
    const attempt = () => call("doctorLogin", { spaceId, corpId, password }, "");
    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
  }, 30000);
});
