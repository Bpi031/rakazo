import { createHash, randomUUID } from "node:crypto";
import type {
  ContactChange,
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
import { HospitalStore } from "../hospital-store.js";
import { workerRegistry } from "./worker-registry.test-support.js";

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
      const proposal = await ok<ContactProposal>("prepareContacts", { ...batch, skippedCount: 0 });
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
      // The persisted directory separates Guest flags from doctor profiles.
      const marchView = await ok<DirectoryView>("directory", { month: "2030-03" });
      expect(marchView.repeatFrom).toBe(month);
      const repeatPreview = await ok<ContactProposal>("repeatContacts", {
        month: "2030-03",
        revision: first.revision,
      });
      expect(repeatPreview.monthly?.repeatFrom).toBe(month);
      expect(repeatPreview.rows).toEqual([]);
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
        const registry = (enabled: boolean) =>
          workerRegistry(prisma, secret, enabled, async (key) => {
            expect(key).toBe(artifact.storageKey);
            return bytes;
          });
        const context = {
          ...identity,
          botId,
          runId,
          operationId: randomUUID(),
          traceId: randomUUID(),
          signal: AbortSignal.timeout(15000),
        };
        const disabled = await registry(false).discoverTools(context);
        expect(disabled.filter((tool) => tool.route?.connectorId === "contact_list")).toEqual([]);
        const connector = registry(true);
        const tools = await connector.discoverTools(context);
        expect(tools.filter((tool) => tool.route?.connectorId === "contact_list")).toHaveLength(6);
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
        const ask = async (
          excel: boolean,
          unchangedMonth?: string,
          editMonth = month,
          edits: ContactChange[] = [
            { corpId: "D0", team: "C", resetPassword: true },
            { corpId: "D1", resetPassword: true },
          ],
        ) => {
          const messageId = randomUUID();
          const ready = deferred<string>();
          const answer = deferred<ToolQuestionAnswer>();
          const tool = tools.find((t) =>
            t.name.endsWith(
              unchangedMonth
                ? "__review_unchanged_contacts"
                : excel
                  ? "__review_doctor_excel"
                  : "__propose_contact_changes",
            ),
          );
          if (!tool) throw Error("Contact tool not available");
          const args = unchangedMonth
            ? { month: unchangedMonth }
            : excel
              ? { month, layout }
              : { month: editMonth, changes: edits };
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
            finish: async (input: ToolQuestionAnswer | Error) => {
              if (input instanceof Error) answer.reject(input);
              else answer.resolve(input);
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
        await prisma.thread.update({ where: { id: threadId }, data: { checkpointBlocked: true } });
        expect((await send("confirmContacts", confirmation)).status).toBe(409);
        await prisma.thread.update({
          where: { id: threadId },
          data: { checkpointBlocked: false, checkpointGeneration: { increment: 1 } },
        });
        expect((await send("chatContacts", chat)).status).toBe(409);
        await prisma.thread.update({
          where: { id: threadId },
          data: { checkpointGeneration: { decrement: 1 } },
        });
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
          data: {
            status: "applied",
            month,
            updated: 1,
            incompleteRows: 1,
            pending: 0,
            accountsCreated: 0,
            credentialsReissued: 1,
            deactivated: 0,
          },
        });

        // The same review works from the directory and the native chat question.
        const target = first.doctors.find((d) => d.corpId === "D2")!;
        const listed = changes
          .filter((row) => row.corpId !== "D1" && row.corpId !== "D2")
          .map(({ corpId }) => ({ corpId }));
        const full = async (month: string, skippedCount = 0) =>
          ok<ContactProposal>("prepareContacts", {
            ...batch,
            changes: listed,
            month,
            skippedCount,
            revision: (await read()).revision,
          });
        const approval = ({ draftId, reviewKey }: ContactProposal, deactivate: string[] = []) => ({
          draftId,
          reviewKey,
          selections: [],
          deactivate,
        });
        const repeat = async (month: string) =>
          ok<ContactProposal>("repeatContacts", { month, revision: (await read()).revision });
        const incomplete = await full("2030-10", 1);
        expect(incomplete.monthly?.status).toBe("incomplete");
        expect(incomplete.missing).toEqual([]);
        expect((await send("repeatContacts", { month: "2030-11", revision: 0 })).status).toBe(409);
        const september = await full("2030-09");
        await ok("confirmContacts", approval(september));
        const correction = await ok<ContactProposal>("prepareContacts", {
          ...batch,
          month: "2030-09",
          scope: "partial",
          skippedCount: 1,
          skippedCodes: ["D1"],
          changes: [{ corpId: "D2", name: target.name }],
          revision: (await read()).revision,
        });
        expect(correction.returned.map((d) => d.corpId)).toEqual(["D2"]);
        expect(await ok("confirmContacts", approval(correction))).toMatchObject({
          monthRecorded: false,
          pending: 1,
        });
        expect((await ok<DirectoryView>("directory", { month: "2030-09" })).missingDoctors).toEqual(
          [doctorId],
        );
        await ok("confirmContacts", approval(await full("2030-09")));
        // The directory profiles stay identical, but the manager corrects the source
        // month before the first preview of the bot's repeat request.
        const { finish: stopOctober, ...october } = await ask(false, "2030-10");
        const correctedSeptember = await ok<ContactProposal>("prepareContacts", {
          ...batch,
          changes: [...listed, { corpId: "D2" }],
          month: "2030-09",
          skippedCount: 0,
          revision: (await read()).revision,
        });
        await ok("confirmContacts", approval(correctedSeptember));
        expect((await send("chatContacts", october)).status).toBe(409);
        expect(await stopOctober({ action: "decline" })).toMatchObject({
          data: { status: "declined" },
        });
        expect((await repeat("2030-10")).missing.some((d) => d.corpId === "D2")).toBe(false);
        await ok("confirmContacts", approval(await full("2030-09")));
        const staleOctober = await repeat("2030-10");
        const partialReturn = await ok<ContactProposal>("prepareContacts", {
          ...batch,
          month: "2030-10",
          revision: (await read()).revision,
          scope: "partial",
          skippedCount: 0,
          changes: [{ corpId: "D2", participation: "Out1" }],
        });
        expect(
          await ok("confirmContacts", {
            ...approval(partialReturn),
            selections: [{ corpId: "D2", fields: ["participation"] }],
          }),
        ).toMatchObject({ monthRecorded: false, updated: 1, issued: [] });
        expect((await send("confirmContacts", approval(staleOctober))).status).toBe(409);
        for (const m of ["2030-11", "2030-11"]) {
          const draft = await full(m);
          expect(draft.missing.find((d) => d.corpId === "D2")?.consecutive).toBe(1);
          expect((await send("confirmContacts", approval(draft, [target.id]))).status).toBe(400);
          expect(await ok("confirmContacts", approval(draft))).toMatchObject({
            issued: [],
            monthRecorded: true,
          });
        }
        expect((await ok<DirectoryView>("directory", { month: "2030-12" })).repeatFrom).toBe(
          "2030-11",
        );
        expect(
          (await send("repeatContacts", { month: "2030-12", revision: 0 }, other)).status,
        ).toBe(403);
        const { finish: finishEdit, ...edit } = await ask(true);
        const editDraft = await ok<ContactProposal>("chatContacts", {
          ...edit,
          workbook: {
            ...batch,
            month: "2030-11",
            scope: "partial",
            revision: (await read()).revision,
            changes: [{ corpId: "D0", team: "F" }],
            skippedCount: 1,
          },
        });
        await ok("confirmContacts", {
          ...approval(editDraft),
          requestId: edit.requestId,
          selections: [{ corpId: "D0", fields: ["team"] }],
        });
        // The server committed the edit but the worker missed the notification.
        expect(await finishEdit(new Error("Question stream closed"))).toEqual({
          type: "result",
          data: {
            status: "applied",
            month: "2030-11",
            monthRecorded: false,
            updated: 1,
            skippedRows: 1,
            pending: 2,
            accountsCreated: 0,
            credentialsReissued: 0,
            deactivated: 0,
          },
        });
        const { finish: finishDirect, ...direct } = await ask(false, undefined, "2030-11");
        const directDraft = await ok<ContactProposal>("chatContacts", direct);
        await ok("confirmContacts", {
          ...approval(directDraft),
          requestId: direct.requestId,
          selections: [{ corpId: "D0", fields: ["team"] }],
        });
        expect(await finishDirect({ action: "accept", values: {} })).toEqual({
          type: "result",
          data: {
            status: "applied",
            month: "2030-11",
            updated: 1,
            incompleteRows: 2,
            pending: 2,
            accountsCreated: 0,
            credentialsReissued: 0,
            deactivated: 0,
          },
        });
        const december = await repeat("2030-12");
        expect(december.missing.find((d) => d.corpId === "D2")?.consecutive).toBe(2);
        await ok("confirmContacts", approval(december));
        const list = tools.find((t) => t.name.endsWith("__list_doctors"))!;
        const contact = async (month: string) =>
          (
            await connector
              .execute(
                {
                  tool: list.name,
                  route: list.route,
                  executionId: randomUUID(),
                  args: { month, corpId: "D2" },
                },
                context,
              )
              [Symbol.asyncIterator]()
              .next()
          ).value;
        const november = { month: "2030-11" };
        const firstPage = await connector
          .execute(
            { tool: list.name, route: list.route, executionId: randomUUID(), args: november },
            context,
          )
          [Symbol.asyncIterator]()
          .next();
        expect(firstPage.value).toMatchObject({
          type: "result",
          data: { pending: 2, nextOffset: expect.any(Number), pageVersion: expect.any(String) },
        });
        expect(await contact(november.month)).toMatchObject({
          data: { contacts: [{ missingReviewRequired: true, monthConfirmed: false }] },
        });
        expect((await send("supplement", november)).status).toBe(409);
        const held = await ok<DirectoryView>("directory", november);
        expect(held.missingDoctors).toEqual(expect.arrayContaining([doctorId, target.id]));
        for (const id of [target.id, doctorId]) {
          await ok("resolveAbsent", {
            ...november,
            doctorId: id,
            decision: "Out1",
            revision: (await read()).revision,
          });
        }
        expect(await contact(november.month)).toMatchObject({
          data: { contacts: [{ participation: "Out1", monthConfirmed: true }] },
        });
        expect((await send("supplement", november)).status).toBe(200);
        expect(await contact("2030-12")).toMatchObject({
          data: { contacts: [{ missingReviewRequired: true }] },
        });
        const staleJanuary = await repeat("2031-01");
        expect(
          staleJanuary.missing.filter((d) => d.deactivateId).map((d) => d.deactivateId),
        ).toEqual([target.id]);
        // A corrected December return invalidates an outstanding January confirmation.
        const corrected = await ok<ContactProposal>("prepareContacts", {
          ...batch,
          changes: [...listed, { corpId: "D2" }],
          month: "2030-12",
          skippedCount: 0,
          revision: (await read()).revision,
        });
        await ok("confirmContacts", approval(corrected));
        expect((await send("confirmContacts", approval(staleJanuary, [target.id]))).status).toBe(
          409,
        );
        const january = await full("2031-01");
        expect(january.missing.find((d) => d.corpId === "D2")?.consecutive).toBe(1);
        await ok("confirmContacts", approval(january));
        await ok("confirmContacts", approval(await repeat("2031-02")));
        const march = await repeat("2031-03");
        await ok("confirmContacts", approval(march));
        expect((await read()).doctors.find((d) => d.id === target.id)?.active).toBe(true);
        const { finish: finishRepeat, ...chatRepeat } = await ask(false, "2031-04");
        const april = await ok<ContactProposal>("chatContacts", chatRepeat);
        expect(april.monthly?.repeatFrom).toBe("2031-03");
        expect(april.missing.filter((d) => d.deactivateId)).toHaveLength(1);
        const submit = (ids: string[]) => ({
          ...approval(april, ids),
          requestId: chatRepeat.requestId,
        });
        expect((await send("confirmContacts", submit([doctorId]))).status).toBe(400);
        expect((await send("confirmContacts", submit([target.id, target.id]))).status).toBe(400);
        expect(await ok("confirmContacts", submit([target.id]))).toMatchObject({
          deactivated: 1,
          issued: [],
        });
        expect(await finishRepeat({ action: "accept", values: {} })).toEqual({
          type: "result",
          data: {
            status: "applied",
            month: "2031-04",
            credentialsReissued: 0,
            updated: 0,
            pending: 1,
            accountsCreated: 0,
            deactivated: 1,
            monthRecorded: true,
          },
        });
        expect((await read()).doctors.find((d) => d.id === target.id)?.active).toBe(false);
        expect((await send("confirmContacts", submit([target.id]))).status).toBe(404);

        // A resolved rotation review is not proof of absence. After rolling over,
        // an unchanged profile can still be positive evidence for an earlier month.
        const returning = first.doctors.find((d) => d.corpId === "D3")!;
        const withoutReturning = async (month: string) =>
          ok<ContactProposal>("prepareContacts", {
            ...batch,
            month,
            skippedCount: 0,
            changes: changes
              .filter((d) => !["D2", "D3"].includes(d.corpId))
              .map(({ corpId }) => ({ corpId })),
            revision: (await read()).revision,
          });
        const may = "2031-05";
        const june = "2031-06";
        const july = "2031-07";
        await ok("confirmContacts", approval(await withoutReturning(may)));
        await ok("resolveAbsent", {
          revision: (await read()).revision,
          month: may,
          doctorId: returning.id,
          decision: "keep",
        });
        await ok("confirmContacts", approval(await repeat(june)));
        const pendingJuly = await withoutReturning(july);
        expect(pendingJuly.missing).toMatchObject([{ consecutive: 3, deactivateId: returning.id }]);
        const { finish: finishReturn, ...chatReturn } = await ask(true);
        const sighting = {
          ...batch,
          month: may,
          revision: (await read()).revision,
          scope: "partial",
          changes: [{ corpId: returning.corpId, name: returning.name }],
          skippedCount: 0,
        };
        const correctedMay = await ok<ContactProposal>("chatContacts", {
          ...chatReturn,
          workbook: sighting,
        });
        expect(correctedMay.rows).toEqual([]);
        expect(correctedMay.returned).toEqual([{ corpId: returning.corpId, name: returning.name }]);
        await ok("confirmContacts", { ...approval(correctedMay), requestId: chatReturn.requestId });
        expect(await finishReturn({ action: "accept", values: {} })).toMatchObject({
          type: "result",
          data: {
            status: "applied",
            month: may,
            updated: 0,
            absencesCleared: 1,
            pending: 0,
            monthRecorded: false,
          },
        });
        expect((await send("confirmContacts", approval(pendingJuly, [returning.id]))).status).toBe(
          409,
        );
        expect((await ok<DirectoryView>("directory", { month: june })).missingDoctors).toEqual([
          returning.id,
        ]);
        const { finish: stopJuly, ...julyReview } = await ask(false, july);
        const revisedJuly = await ok<ContactProposal>("chatContacts", julyReview);
        expect(revisedJuly.missing).toMatchObject([{ consecutive: 2 }]);
        expect(revisedJuly.missing[0]?.deactivateId).toBeUndefined();
        expect(await stopJuly({ action: "decline" })).toEqual({
          type: "result",
          data: { status: "declined" },
        });
        expect((await ok<ContactProposal>("prepareContacts", sighting)).returned).toEqual([]);

        // A proposed new registration cannot turn into a rename of a different doctor.
        const { finish: stopNew, ...newDoctor } = await ask(false, undefined, july, [
          { corpId: "D98", name: "Proposed" },
        ]);
        const added = await ok<ContactProposal>("prepareContacts", {
          ...sighting,
          month: july,
          revision: (await read()).revision,
          changes: [{ corpId: "D98", name: "Registered" }],
        });
        await ok("confirmContacts", {
          ...approval(added),
          selections: [{ corpId: "D98", fields: ["name"] }],
        });
        expect((await send("chatContacts", newDoctor)).status).toBe(409);
        expect(await stopNew({ action: "decline" })).toMatchObject({
          data: { status: "declined" },
        });

        // The old Guest expired before the new Guest started. Neither registration
        // belongs to the intervening month, even though the Corp ID matches.
        const store = new HospitalStore(prisma, spaceId, secret);
        const state = await store.read();
        const currentGuest = state.doctors.find((d) => d.corpId === "D1")!;
        const former = { ...currentGuest, id: randomUUID(), name: "Previous guest" };
        state.doctors.push(former);
        state.history.push({
          actor: manager,
          action: "guestRegistration",
          detail: former.id,
          at: "2001-01-01T00:00:00Z",
        });
        await store.save(state, manager, "fixture", "");
        const gap = "2004-01";
        const directory = await ok<DirectoryView>("directory", { month: gap });
        expect(directory.doctors.some((d) => d.corpId === "D1")).toBe(false);
        const gapBook = {
          ...sighting,
          month: gap,
          revision: directory.revision,
          changes: [{ corpId: "D1", name: "Previous guest", team: "B" }],
        };
        const blocked = [{ corpId: "D1", name: "Previous guest", blocked: true, fields: [] }];
        const { finish: stopGap, ...gapChat } = await ask(true);
        const gapReview = await ok<ContactProposal>("chatContacts", {
          ...gapChat,
          workbook: gapBook,
        });
        expect(gapReview.rows).toMatchObject(blocked);
        await stopGap({ action: "decline" });
        const manual = await ok<ContactProposal>("prepareContacts", gapBook);
        expect(manual.rows).toMatchObject(blocked);
        const historical = await ok<ContactProposal>("prepareContacts", {
          ...gapBook,
          month: "2001-02",
          changes: [{ corpId: "D1", team: "B" }],
        });
        expect(historical.rows).toMatchObject(blocked);
        const currentReview = await ok<ContactProposal>("prepareContacts", { ...gapBook, month });
        expect(currentReview.rows[0]?.fields).toContainEqual(
          expect.objectContaining({ field: "team", after: "B" }),
        );
        expect(
          (
            await send("confirmContacts", {
              ...approval(manual),
              selections: [{ corpId: "D1", fields: ["team"] }],
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await send("saveMonth", {
              month: gap,
              revision: directory.revision,
              doctorId: currentGuest.id,
              fields: { team: "B", priority: "", eligibleCall: "", participation: "Out2" },
            })
          ).status,
        ).toBe(409);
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
        (await send("repeatContacts", { month: "2031-05", revision: (await read()).revision }))
          .status,
      ).toBe(409);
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
