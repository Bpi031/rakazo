import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CallRequestService } from "./call-requests.js";
import type { RosterMailMessage } from "./roster-request-mail.js";
import { RosterRequests } from "./roster-requests.js";

describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)(
  "Roster requests with PostgreSQL",
  () => {
    const org = randomUUID();
    const spaceId = randomUUID();
    const otherSpace = randomUUID();
    const userId = randomUUID();
    const memberId = randomUUID();
    const actor = { spaceId, userId };
    const member = { spaceId, userId: memberId };
    const month = "2026-12";
    const now = Date.parse("2026-11-30T09:00Z");
    let clock = now;
    let db: ReturnType<typeof createDb>;
    let service: RosterRequests;
    const send = vi.fn<(batchId: string, messages: RosterMailMessage[]) => Promise<void>>();

    beforeAll(async () => {
      db = createDb(process.env.DATABASE_URL!, { poolMax: 12 });
      const { prisma } = db;
      await prisma.organization.create({
        data: { id: org, slug: org, name: "Demo clinic", createdAt: new Date() },
      });
      for (const id of [spaceId, otherSpace]) {
        await prisma.space.create({ data: { id, organizationId: org, name: "Demo space" } });
      }
      for (const [id, role] of [
        [userId, "owner"],
        [memberId, "member"],
      ] as const) {
        await prisma.user.create({ data: { id, name: id, email: `${id}@example.test` } });
        await prisma.member.create({
          data: { id, userId: id, organizationId: org, role, createdAt: new Date() },
        });
        for (const space of [spaceId, otherSpace]) {
          await prisma.spaceMember.create({
            data: {
              id: `${space}-${id}`,
              spaceId: space,
              userId: id,
              organizationId: org,
              createdAt: new Date(),
            },
          });
        }
      }
      service = new RosterRequests(
        prisma,
        new CallRequestService(prisma),
        {
          secret: "test-secret",
          webOrigin: "https://roster.example.test",
          mail: { sender: "rost@example.test", send },
        },
        () => clock,
      );
    });

    afterAll(async () => {
      if (!db) return;
      await db.prisma.rateLimit.deleteMany({
        where: { key: { startsWith: `roster-auth:${spaceId}:` } },
      });
      await db.prisma.organization.deleteMany({ where: { id: org } });
      await db.prisma.user.deleteMany({ where: { id: { in: [userId, memberId] } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    });

    it("requires exact approval, retries the same delivery, isolates accounts, and releases approved rows only", async () => {
      const docs = [
        { code: "D1", name: "Doctor One", email: "one@example.test" },
        { code: "D2", name: "Doctor Two", email: "two@example.test" },
      ];
      await expect(service.doctors(member, { doctors: docs })).rejects.toMatchObject({
        status: 403,
      });
      await service.doctors(actor, { doctors: docs });
      await service.window(actor, { month, closesAt: "2026-12-22T00:00:00.000Z" });
      const { token: key } = await service.connector(actor, true);
      const select = { month, kind: "invite" };
      const draft = await service.integration(key!, "prepare", select);
      expect(draft).toMatchObject({ sent: false, recipientCount: 2 });
      expect(send).not.toHaveBeenCalled();
      const preview = await service.preview(actor, select);
      await expect(
        service.confirm({ ...actor, spaceId: otherSpace }, { ...select, receipt: preview.receipt }),
      ).rejects.toMatchObject({ status: 409 });
      const d2 = (await service.manage(actor, month)).doctors[1]!;
      await service.doctorAccess(actor, d2.id, { active: false });
      await expect(
        service.confirm(actor, { ...select, receipt: preview.receipt }),
      ).rejects.toMatchObject({ status: 409 });
      expect(send).not.toHaveBeenCalled();
      await service.doctorAccess(actor, d2.id, { active: true });
      send.mockRejectedValueOnce(new Error("Fixture provider timeout"));
      const attempted = await service.confirm(actor, { ...select, receipt: preview.receipt });
      expect(attempted).toMatchObject({ accepted: false, count: 2 });
      await expect(
        service.confirm(actor, { ...select, receipt: preview.receipt }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await service.send(actor, attempted.batchId)).toMatchObject({
        accepted: true,
        count: 2,
      });
      expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
      const messages = send.mock.calls[1]![1];
      const codeAt = (email: string) => {
        const message = messages.find(({ to }) => to[0] === email)!;
        expect(message.to).toEqual([email]);
        return new URLSearchParams(
          new URL(message.text.match(/https:\/\/\S+/u)![0]).hash.slice(1),
        ).get("token")!;
      };
      const invite = codeAt("one@example.test");
      expect(await service.link(spaceId, invite)).toEqual({
        month,
        register: true,
        remembered: false,
      });
      await expect(service.link(otherSpace, invite)).rejects.toMatchObject({ status: 404 });
      await expect(service.doctorView(spaceId)).rejects.toMatchObject({ status: 401 });
      const password = "fixture only long password";
      const attempts = await Promise.allSettled([
        service.register(spaceId, { token: invite, username: "one", password }),
        service.register(spaceId, { token: invite, username: "one", password }),
      ]);
      const registered = attempts.find((item) => item.status === "fulfilled");
      expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      expect(
        (await db.prisma.callDoctor.findFirstOrThrow({ where: { spaceId, code: "D1" } }))
          .passwordHash,
      ).not.toContain(password);
      const cookie = registered?.status === "fulfilled" ? registered.value.cookie : undefined;
      const other = await service.register(spaceId, {
        token: codeAt("two@example.test"),
        username: "two",
        password,
      });
      expect(await service.link(spaceId, invite, cookie)).toMatchObject({
        register: false,
        remembered: true,
      });
      expect(await service.link(spaceId, invite, other.cookie)).toMatchObject({
        register: false,
        remembered: false,
      });
      const leave = await service.submit(spaceId, cookie, {
        month,
        date: "2026-12-03",
        endDate: "2026-12-04",
        kind: "leave",
      });
      await expect(
        service.submit(spaceId, cookie, {
          month,
          date: "2026-12-03",
          endDate: "2026-12-04",
          kind: "leave",
        }),
      ).rejects.toMatchObject({ status: 409 });
      const call = await service.submit(spaceId, cookie, {
        month,
        date: "2026-12-04",
        kind: "prefer_call",
      });
      const anonymous = await service.doctorView(spaceId, other.cookie);
      expect(anonymous).toEqual({
        name: "Doctor Two",
        windows: [{ month, closesAt: "2026-12-22T00:00:00.000Z" }],
        requests: [],
        onCallCounts: [{ date: "2026-12-04", count: 1 }],
      });
      await expect(service.withdraw(spaceId, other.cookie, leave.id)).rejects.toMatchObject({
        status: 404,
      });
      expect(await service.integration(key!, "review", month)).toMatchObject({
        conflicts: [{ doctorCode: "D1", requestIds: [leave.id, call.id] }],
      });
      expect(await service.integration(key!, "approved", month)).toMatchObject({ rows: [] });
      await expect(service.review(member, leave.id, { status: "approved" })).rejects.toMatchObject({
        status: 403,
      });
      await service.review(actor, leave.id, { status: "approved" });
      await expect(service.review(actor, call.id, { status: "approved" })).rejects.toMatchObject({
        status: 409,
      });
      expect(await service.integration(key!, "approved", month)).toMatchObject({
        rows: [{ id: leave.id, status: "approved", endDate: "2026-12-04" }],
      });
      await expect(service.withdraw(spaceId, cookie, leave.id)).rejects.toMatchObject({
        status: 404,
      });
      const sameDay = await service.submit(spaceId, other.cookie, {
        month,
        date: "2026-12-04",
        kind: "prefer_call",
      });
      await service.review(actor, sameDay.id, { status: "approved" });
      const withdrawn = await service.submit(spaceId, other.cookie, {
        month,
        date: "2026-12-05",
        kind: "prefer_call",
      });
      await service.withdraw(spaceId, other.cookie, withdrawn.id);
      const declined = await service.submit(spaceId, other.cookie, {
        month,
        date: "2026-12-06",
        kind: "prefer_call",
        comment: "  Test private comment\r\nFor the manager only.  ",
      });
      const privateText = "Test private comment\nFor the manager only.";
      expect(declined.comment).toBe(privateText);
      expect(
        (await service.manage(actor, month)).requests.find(({ id }) => id === declined.id)?.comment,
      ).toBe(privateText);
      expect(
        (await service.doctorView(spaceId, other.cookie)).requests.find(
          ({ id }) => id === declined.id,
        )?.comment,
      ).toBe(privateText);
      expect(JSON.stringify(await service.doctorView(spaceId, cookie))).not.toContain(
        "Test private comment",
      );
      expect(JSON.stringify(await service.integration(key!, "review", month))).not.toContain(
        "Test private comment",
      );
      const mailStart = send.mock.calls.length;
      send.mockRejectedValueOnce(new Error("Simulated decline provider interruption"));
      await expect(
        service.review(actor, declined.id, { status: "declined" }),
      ).resolves.toMatchObject({ rejectionEmail: "pending" });
      expect(
        (await service.manage(actor, month)).requests.find(({ id }) => id === declined.id),
      ).toMatchObject({
        status: "declined",
        rejectionEmail: "pending",
      });
      await expect(service.retryDeclineEmail(member, declined.id)).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        service.retryDeclineEmail({ ...actor, spaceId: otherSpace }, declined.id),
      ).rejects.toMatchObject({ status: 404 });
      await expect(service.retryDeclineEmail(actor, declined.id)).resolves.toEqual({
        rejectionEmail: "accepted",
      });
      const [firstAttempt, retry] = send.mock.calls.slice(mailStart);
      expect(firstAttempt).toEqual(retry);
      expect(firstAttempt?.[0]).toMatch(/^decline\//u);
      expect(firstAttempt?.[1]).toEqual([
        expect.objectContaining({ to: ["two@example.test"], subject: "Roster request declined" }),
      ]);
      expect(firstAttempt?.[1][0]?.text).toContain(
        `https://roster.example.test/call-requests/${spaceId}`,
      );
      expect(firstAttempt?.[1][0]?.text).not.toMatch(/private comment|2026-12-06|Doctor Two/u);
      await expect(
        service.review(actor, declined.id, { status: "declined" }),
      ).resolves.toMatchObject({ rejectionEmail: "accepted" });
      expect(send.mock.calls).toHaveLength(mailStart + 2);
      await service.submit(spaceId, other.cookie, {
        month,
        date: "2026-12-07",
        kind: "no_call",
      });
      const [external, nextMonthDoctor] = await Promise.all([
        db.prisma.callDoctor.create({
          data: {
            spaceId: otherSpace,
            code: "D3",
            name: "Outside Workspace",
            email: "elsewhere@example.test",
          },
        }),
        db.prisma.callDoctor.findFirstOrThrow({ where: { spaceId, code: "D2" } }),
      ]);
      await db.prisma.callRequest.createMany({
        data: [
          {
            spaceId: otherSpace,
            doctorId: external.id,
            date: "2026-12-04",
            name: external.name,
            nameKey: external.code,
            type: "prefer_call",
            reviewStatus: "pending",
          },
          {
            spaceId,
            doctorId: nextMonthDoctor.id,
            date: "2027-01-04",
            name: nextMonthDoctor.name,
            nameKey: nextMonthDoctor.code,
            type: "prefer_call",
            reviewStatus: "pending",
          },
          { spaceId, date: "2026-12-04", name: "Legacy", nameKey: "legacy", type: "prefer_call" },
        ],
      });
      const calendar = await service.doctorView(spaceId, cookie);
      expect(calendar.onCallCounts).toEqual([{ date: "2026-12-04", count: 2 }]);
      expect(calendar.requests.map(({ id }) => id).sort()).toEqual([call.id, leave.id].sort());
      const batch = {
        month,
        requests: [
          { date: "2026-12-10", kind: "no_duty", comment: "Optional batch context" },
          { date: "2026-12-11", endDate: "2026-12-13", kind: "leave" },
        ],
      };
      const snapshot = await service.doctorView(spaceId, other.cookie);
      await expect(service.submitBatch(spaceId, undefined, batch)).rejects.toMatchObject({
        status: 401,
      });
      await expect(
        service.submitBatch(spaceId, other.cookie, {
          month,
          requests: [batch.requests[0], { date: "2026-12-07", kind: "no_call" }],
        }),
      ).rejects.toMatchObject({ status: 409, message: "Request 2 duplicates another request" });
      await expect(
        service.submitBatch(spaceId, other.cookie, {
          month,
          requests: [batch.requests[0], { date: "2027-01-01", kind: "no_call" }],
        }),
      ).rejects.toMatchObject({ name: "ZodError" });
      await expect(
        service.submitBatch(spaceId, other.cookie, {
          month,
          requests: [batch.requests[0], batch.requests[0]],
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await service.doctorView(spaceId, other.cookie)).requests).toEqual(snapshot.requests);
      const createdBatch = await service.submitBatch(spaceId, other.cookie, batch);
      expect(createdBatch.requests[0]?.comment).toBe("Optional batch context");
      expect(
        createdBatch.requests.map(({ doctorCode, date, status }) => [doctorCode, date, status]),
      ).toEqual([
        ["D2", "2026-12-10", "pending"],
        ["D2", "2026-12-11", "pending"],
      ]);
      const overLimit = {
        month,
        requests: [
          { date: "2026-12-14", kind: "no_duty" },
          { date: "2026-12-15", kind: "no_call" },
        ],
      };
      await expect(service.submitBatch(spaceId, other.cookie, overLimit)).rejects.toMatchObject({
        status: 409,
      });
      expect(
        (await service.doctorView(spaceId, other.cookie)).requests.some(
          ({ date }) => date === "2026-12-14" || date === "2026-12-15",
        ),
      ).toBe(false);
      const lastSlots = await Promise.allSettled(
        overLimit.requests.map((request) =>
          service.submitBatch(spaceId, other.cookie, { month, requests: [request] }),
        ),
      );
      expect(lastSlots.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      clock = Date.parse("2026-12-08T09:00Z");
      expect(await service.doctorView(spaceId, cookie)).toMatchObject({
        windows: [],
        onCallCounts: [],
      });
      const monthly = { month, kind: "monthly", code: "D1" };
      const monthPreview = await service.preview(actor, monthly);
      await service.confirm(actor, { ...monthly, receipt: monthPreview.receipt });
      expect((await service.doctorView(spaceId, cookie)).windows).toHaveLength(1);
      const remembered = await service.signIn(spaceId, { username: "ONE", password }, cookie);
      await expect(service.doctorView(spaceId, cookie)).rejects.toMatchObject({ status: 401 });
      expect((await service.doctorView(spaceId, remembered.cookie)).name).toBe("Doctor One");
      clock = Date.parse("2026-12-22T00:00Z");
      expect((await service.doctorView(spaceId, remembered.cookie)).onCallCounts).toEqual([]);
      await expect(
        service.submit(spaceId, remembered.cookie, { month, date: "2026-12-09", kind: "no_call" }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(service.submitBatch(spaceId, remembered.cookie, batch)).rejects.toMatchObject({
        status: 409,
      });
      await service.doctorAccess(actor, (await service.manage(actor, month)).doctors[0]!.id, {
        active: false,
      });
      await expect(service.doctorView(spaceId, remembered.cookie)).rejects.toMatchObject({
        status: 401,
      });
      await service.connector(actor, false);
      await expect(service.integration(key!, "review", month)).rejects.toMatchObject({
        status: 403,
      });
    }, 30_000);
  },
);
