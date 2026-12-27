import { createHash, randomUUID } from "node:crypto";
import { ContactListConnector } from "@rakazo/adapters";
import type {
  ContactProposal,
  DirectoryView,
  HospitalResult,
  ToolQuestionAnswer,
} from "@rakazo/contracts";
import { createSealedBoxKey } from "@rakazo/core/node/sealed-box";
import { deferred } from "@rakazo/core/test-async";
import { answerToolQuestion, createDb, runAsTenant } from "@rakazo/db";
import { strToU8, zipSync } from "fflate";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { mountHospital } from "../hospital-http.js";

it.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)(
  "binds contact confirmations to the manager, installation and reviewed data across concurrent writes",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const { prisma } = db;
    const [owner, manager, other] = [randomUUID(), randomUUID(), randomUUID()] as const;
    const org = randomUUID(),
      spaceId = randomUUID(),
      month = "2030-02";
    const app = new Hono();
    const origin = "https://test.example.test";
    const headers = { origin, "content-type": "application/json" };
    const send = (action: string, input: unknown, user: string = manager) =>
      app.request(`/api/hospital/${action}`, {
        method: "POST",
        headers: { ...headers, "x-fixture-user": user },
        body: JSON.stringify(input),
      });
    async function ok<T = unknown>(action: string, input: unknown, user: string = manager) {
      const response = await send(action, input, user);
      expect(response.status, action).toBe(200);
      return response.json() as Promise<T>;
    }
    const read = () => ok<DirectoryView>("directory", { month });
    try {
      const createdAt = new Date();
      await prisma.organization.create({
        data: { id: org, name: "Example", slug: org, createdAt },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId: org, name: "Example" } });
      for (const userId of [manager, other, owner]) {
        await prisma.user.create({
          data: { id: userId, name: userId, email: `${userId}@example.test` },
        });
        await prisma.member.create({
          data: {
            id: randomUUID(),
            organizationId: org,
            userId,
            role: userId === owner ? "owner" : "member",
            createdAt,
          },
        });
        await prisma.spaceMember.create({
          data: { id: randomUUID(), spaceId, organizationId: org, userId, createdAt },
        });
      }
      const secret = randomUUID();
      mountHospital(
        app,
        {
          prisma,
          secret,
          actor: async (req) => {
            const userId = req.headers.get("x-fixture-user");
            return userId
              ? { userId, spaceId, isDeploymentOwner: false, email: `${userId}@example.test` }
              : null;
          },
        },
        { webOrigin: origin },
      );
      await ok("installApp", {}, owner);
      await ok("access", { revision: 0, role: "manager", userId: manager }, owner);
      const initial = await read();
      expect(initial).toMatchObject({ canManageDirectory: true, canEdit: true, canSchedule: true });
      const changes = Array.from({ length: 97 }, (_, i) => ({
        corpId: `D${i}`,
        name: `Example ${i}`,
        team: "A",
        specialty: "Medicine",
        position: "RS",
        priority: "0",
        eligibleCall: "A/B",
      }));
      const batch = { revision: initial.revision, month, changes, skippedCodes: [], scope: "full" };
      expect((await send("prepareContacts", batch, other)).status).toBe(403);
      const proposal = await ok<ContactProposal>("prepareContacts", batch);
      expect((await read()).doctors).toHaveLength(0);
      const selections = proposal.rows.map(({ corpId, fields }) => ({
        corpId,
        fields: fields.map((f) => f.field),
        rotating: corpId === "D1",
      }));
      const input = { draftId: proposal.draftId, reviewKey: proposal.reviewKey, selections };
      expect((await send("confirmContacts", input, owner)).status).toBe(404);
      expect(
        (
          await send("confirmContacts", {
            ...input,
            selections: [{ corpId: "D0", fields: ["name", "email"] }],
          })
        ).status,
      ).toBe(400);
      const result = await ok<HospitalResult<"confirmContacts">>("confirmContacts", input);
      expect(result.issued.length).toBe(96);
      expect(result.issued.some((d) => d.corpId === "D1")).toBe(false);
      expect((await send("confirmContacts", input)).status).toBe(404);
      const first = await read();
      const imported = first.doctors.find((d) => d.corpId === "D0")!;
      expect(imported.specialty).toBe("Medicine");
      expect(first.monthly[imported.id]?.eligibleCall).toBe("A/B");
      expect(first.doctors.find((d) => d.corpId === "D1")?.rotating).toBe(true);
      expect(JSON.stringify(first)).not.toContain(result.issued[0]!.password);
      const repeated = await ok<ContactProposal>("prepareContacts", {
        ...batch,
        revision: first.revision,
      });
      expect(repeated.rows).toEqual([]);
      const revised = {
        ...batch,
        revision: first.revision,
        changes: [{ corpId: "D0", team: "B", name: "Changed", participation: "Out1" }],
        skippedCodes: changes.slice(2).map((c) => c.corpId),
      };
      const partial = await ok<ContactProposal>("prepareContacts", {
        ...revised,
        scope: "partial",
        changes: [{ corpId: "D0", specialty: "Surgery" }],
      });
      expect(partial).toMatchObject({
        missing: [],
        returned: [],
        rows: [
          {
            account: "personal",
            fields: [{ field: "specialty", before: "Medicine", after: "Surgery" }],
          },
        ],
      });
      expect(
        await ok("confirmContacts", {
          draftId: partial.draftId,
          reviewKey: partial.reviewKey,
          selections: [{ corpId: "D0", fields: ["specialty"] }],
        }),
      ).toEqual({ updated: 1, pending: 0, issued: [] });
      const patched = await read();
      expect(patched.missingDoctors).toEqual([]);
      expect(patched.doctors.find((d) => d.corpId === "D0")?.specialty).toBe("Surgery");
      const p = await ok<ContactProposal>("prepareContacts", {
        ...revised,
        revision: patched.revision,
      });
      expect(
        (
          await send("confirmContacts", {
            draftId: p.draftId,
            reviewKey: p.reviewKey,
            selections: [{ corpId: "D0", fields: ["team"], resetPassword: true }],
          })
        ).status,
      ).toBe(400);
      expect(p.missing.map((d) => d.corpId)).toEqual(["D1"]);
      expect(p.rows[0]?.fields).toContainEqual({ field: "team", before: "A", after: "B" });
      await ok("proxy", {
        corpId: "D0",
        operationId: randomUUID(),
        entry: {
          type: "L6",
          start: "2030-02-06",
          end: "2030-02-06",
          startHalf: "FULL",
          endHalf: "FULL",
          notes: "",
        },
      });
      expect(
        await ok("confirmContacts", {
          draftId: p.draftId,
          reviewKey: p.reviewKey,
          selections: [{ corpId: "D0", fields: ["team"] }],
        }),
      ).toEqual({ updated: 1, pending: 1, issued: [] });
      const next = await read();
      const d0 = next.doctors.find((d) => d.corpId === "D0")!;
      expect(d0.name).toBe("Example 0");
      expect(next.monthly[d0.id]).toMatchObject({ team: "B", priority: "0", participation: "" });
      const doctorId = next.missingDoctors![0]!;
      await ok("resolveAbsent", { month, revision: next.revision, doctorId, decision: "Out2" });
      const resolved = await read();
      expect(resolved.missingDoctors).toEqual([]);
      expect(resolved.monthly[doctorId]?.participation).toBe("Out2");
      const same = await ok<ContactProposal>("prepareContacts", {
        ...revised,
        revision: resolved.revision,
      });
      expect(same.missing).toEqual([]);
      const nextMonth = await ok<ContactProposal>("prepareContacts", {
        ...revised,
        month: "2030-03",
        revision: resolved.revision,
      });
      expect(nextMonth.missing.map((d) => d.corpId)).toEqual(["D1"]);
      const partReturn = await ok<ContactProposal>("prepareContacts", {
        ...batch,
        revision: resolved.revision,
        scope: "partial",
      });
      expect(partReturn.returned).toEqual([]);
      const again = await ok<ContactProposal>("prepareContacts", {
        ...batch,
        revision: resolved.revision,
      });
      expect(again.returned.map((d) => d.corpId)).toEqual(["D1"]);
      await ok("confirmContacts", {
        draftId: again.draftId,
        reviewKey: again.reviewKey,
        selections: [],
      });
      const missingAgain = await ok<ContactProposal>("prepareContacts", {
        ...revised,
        revision: (await read()).revision,
      });
      expect(missingAgain.missing.map((d) => d.corpId)).toEqual(["D1"]);
      const botId = randomUUID(),
        threadId = randomUUID(),
        runId = randomUUID();
      const identity = { userId: manager, spaceId };
      await runAsTenant(identity, async () => {
        await prisma.bot.create({
          data: { ...identity, id: botId, name: "Example", color: "blue" },
        });
        await prisma.thread.create({ data: { ...identity, id: threadId, botId } });
        const task = await prisma.task.create({
          data: {
            ...identity,
            botId,
            threadId,
            prompt: "Please update the contact list",
            status: "running",
          },
        });
        const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
        const bytes = zipSync({
          "xl/workbook.xml": strToU8(
            `<workbook xmlns:r="${rel}"><sheets><sheet name="Staff" r:id="s"/></sheets></workbook>`,
          ),
          "xl/_rels/workbook.xml.rels": strToU8(
            `<Relationships><Relationship Id="s" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
          ),
          "xl/worksheets/sheet1.xml": strToU8(
            `<worksheet><sheetData>
              <row r="2"><c r="A2" t="inlineStr"><is><t>Doctor name</t></is></c>
              <c r="B2" t="inlineStr"><is><t>Local number</t></is></c>
              <c r="C2" t="inlineStr"><is><t>Team</t></is></c></row>
              <row r="3"><c r="A3" t="inlineStr"><is><t>Private example</t></is></c>
              <c r="B3" t="inlineStr"><is><t>D0</t></is></c></row>
            </sheetData></worksheet>`,
          ),
        });
        const attachment = {
          name: "Doctors.xlsx",
          size: bytes.byteLength,
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        };
        const artifact = await prisma.artifact.create({
          data: {
            ...identity,
            ...attachment,
            botId,
            hash: createHash("sha256").update(bytes).digest("hex"),
            storageKey: randomUUID(),
          },
        });
        const source = await prisma.message.create({
          data: {
            threadId,
            seq: 0,
            role: "user",
            authorUserId: manager,
            blocks: [
              { kind: "text", text: "Update the Doctor Contact List using the attached Excel." },
              { kind: "file", artifactId: artifact.id, ...attachment },
            ],
          },
        });
        await prisma.run.create({
          data: {
            ...identity,
            botId,
            threadId,
            id: runId,
            taskId: task.id,
            status: "running",
            trigger: "user",
            sourceMessageId: source.id,
          },
        });
        let seq = 1;
        const connector = new ContactListConnector(prisma, secret, {
          get: async (key) => {
            expect(key).toBe(artifact.storageKey);
            return bytes;
          },
        });
        const context = {
          ...identity,
          botId,
          runId,
          operationId: randomUUID(),
          traceId: randomUUID(),
          signal: AbortSignal.timeout(15000),
        };
        const tools = await connector.discoverTools(context);
        const inspect = tools.find((t) => t.name.endsWith("__inspect_doctor_excel_headers"))!;
        const inspected = await connector
          .execute(
            { tool: inspect.name, route: inspect.route, executionId: randomUUID(), args: {} },
            { ...context, askPerson: async () => ({ action: "accept", values: {} }) },
          )
          [Symbol.asyncIterator]()
          .next();
        expect(inspected.value).toEqual({
          type: "result",
          data: {
            headerRow: 2,
            columns: ["A", "B", "C"],
            mapping: { name: "A", team: "C" },
          },
        });
        const layout = { sheet: "Staff", headerRow: 2, columns: { corpId: "B" } };
        const ask = async (excel: boolean) => {
          const messageId = randomUUID();
          const ready = deferred<string>();
          const answer = deferred<ToolQuestionAnswer>();
          const tool = tools.find((t) =>
            t.name.endsWith(excel ? "__review_doctor_excel" : "__propose_contact_changes"),
          );
          if (!tool) throw Error("Contact tool not available");
          const args = excel
            ? { month, layout }
            : {
                month,
                changes: [
                  { corpId: "D0", team: "C", resetPassword: true },
                  { corpId: "D1", resetPassword: true },
                ],
              };
          const result = connector
            .execute(
              { tool: tool.name, route: tool.route, executionId: randomUUID(), args },
              {
                ...context,
                askPerson: async (question) => {
                  if (excel) expect(question.contactReview?.layout).toEqual(layout);
                  await prisma.message.create({
                    data: {
                      id: messageId,
                      threadId,
                      botId,
                      runId,
                      seq: seq++,
                      role: "bot",
                      blocks: [
                        {
                          kind: "tool_question",
                          status: "pending",
                          expiresAt: new Date(Date.now() + 60000).toISOString(),
                          publicKey: createSealedBoxKey().publicKey,
                          question,
                        },
                      ],
                    },
                  });
                  ready.resolve(question.contactReview!.requestId);
                  return answer.promise;
                },
              },
            )
            [Symbol.asyncIterator]()
            .next();
          const requestId = await Promise.race([
            ready.promise,
            result.then(() => {
              throw Error("No chat review created");
            }),
          ]);
          return {
            requestId,
            messageId,
            finish: async (input: ToolQuestionAnswer) => {
              answer.resolve(input);
              return (await result).value;
            },
          };
        };
        const { finish: decline, ...file } = await ask(true);
        const chatFile = { ...file, workbook: { ...revised, revision: (await read()).revision } };
        expect((await send("chatContacts", file)).status).toBe(400);
        const fileDraft = await ok<ContactProposal>("chatContacts", chatFile);
        expect(fileDraft.missing.map((d) => d.corpId)).toEqual(["D1"]);
        const ref = { ...identity, threadId, messageId: file.messageId };
        await expect(answerToolQuestion(prisma, { ...ref, action: "accept" })).rejects.toThrow(
          /review/i,
        );
        await answerToolQuestion(prisma, { ...ref, action: "decline" });
        expect(
          (
            await send("confirmContacts", {
              requestId: file.requestId,
              draftId: fileDraft.draftId,
              reviewKey: fileDraft.reviewKey,
              selections: [],
            })
          ).status,
        ).toBe(409);
        expect(await decline({ action: "decline" })).toEqual({
          type: "result",
          data: { status: "declined" },
        });
        const { finish, ...chat } = await ask(false);
        expect((await send("chatContacts", chat, owner)).status).toBe(404);
        expect((await send("chatContacts", { ...chat, messageId: file.messageId })).status).toBe(
          409,
        );
        const draft = await ok<ContactProposal>("chatContacts", chat);
        const { draftId } = draft;
        expect(
          (
            await send("confirmContacts", {
              draftId,
              reviewKey: randomUUID(),
              requestId: chat.requestId,
              selections: [],
            })
          ).status,
        ).toBe(403);
        expect((await read()).monthly[d0.id]?.team).toBe("B");
        expect(draft.rows[0]?.resetPassword).toBe(true);
        expect(draft.rows[1]?.blocked).toBe(true);
        expect(draft.rows[0]?.fields).toEqual([{ field: "team", before: "B", after: "C" }]);
        const original = {
          requestId: chat.requestId,
          draftId,
          reviewKey: draft.reviewKey,
          selections: [{ corpId: "D0", fields: ["team"], resetPassword: true }],
        };
        const current = await read();
        await ok("saveMonth", {
          revision: current.revision,
          month,
          doctorId: d0.id,
          fields: { ...current.monthly[d0.id], team: "D" },
        });
        expect((await send("confirmContacts", original)).status).toBe(409);
        const updated = await ok<ContactProposal>("chatContacts", chat);
        expect(updated.rows[0]?.fields).toEqual([{ field: "team", before: "D", after: "C" }]);
        const confirmation = {
          ...original,
          draftId: updated.draftId,
          reviewKey: updated.reviewKey,
        };
        const leave = await ok<HospitalResult<"leave">>("leave", { month });
        const { id } = leave.requests[0]!;
        await ok("review", {
          id,
          decision: "approved",
          reason: "Reviewed",
          version: 1,
          reviewToken: leave.reviewTokens[id],
        });
        const invalid = { ...confirmation, selections: [{ corpId: "D1", fields: ["name"] }] };
        expect((await send("confirmContacts", invalid)).status).toBe(400);
        expect((await send("chatContacts", chat)).status).toBe(200);
        const attempts = await Promise.all([
          send("confirmContacts", confirmation),
          send("confirmContacts", confirmation),
        ]);
        expect(attempts.map((r) => r.status).sort()).toEqual([200, 404]);
        expect(
          (await prisma.message.findUniqueOrThrow({ where: { id: chat.messageId } })).blocks,
        ).toMatchObject([{ status: "accepted" }]);
        expect((await send("chatContacts", chat)).status).toBe(404);
        const confirmed = await attempts.find((r) => r.ok)!.json();
        expect(confirmed.issued).toEqual([
          { corpId: "D0", doctorId: d0.id, password: expect.any(String) },
        ]);
        expect(confirmed.issued[0].password).not.toBe(
          result.issued.find((d) => d.corpId === "D0")!.password,
        );
        expect((await read()).monthly[d0.id]?.team).toBe("C");
        expect(await finish({ action: "accept", values: {} })).toEqual({
          type: "result",
          data: { status: "applied", updated: 1, pending: 0 },
        });
      });
      expect(
        (
          await send("confirmContacts", {
            draftId: same.draftId,
            reviewKey: same.reviewKey,
            selections: [],
          })
        ).status,
      ).toBe(409);
      const stale = await ok<ContactProposal>("prepareContacts", {
        ...revised,
        revision: (await read()).revision,
      });
      await ok("uninstallApp", {}, owner);
      await ok("installApp", {}, owner);
      expect(
        (
          await send("confirmContacts", {
            draftId: stale.draftId,
            reviewKey: stale.reviewKey,
            selections: [],
          })
        ).status,
      ).toBe(404);
    } finally {
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.user.deleteMany({ where: { id: { in: [manager, other, owner] } } });
      await prisma.$disconnect();
      await db.pool.end();
    }
  },
  30000,
);
