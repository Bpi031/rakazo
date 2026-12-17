import { createHash, randomUUID } from "node:crypto";
import { ROSTER_RUN_NONCE_PREFIX } from "@rakazo/core";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { expect, it } from "vitest";
import {
  claimChatRerun,
  readRosterRerunDelegation,
  runHints,
  setRerunDefault,
  writeRosterRerunDelegation,
} from "./solve-memory.js";

const url = process.env.ROST_USAGE_SMOKE_DATABASE_URL;
it.skipIf(!url)(
  "persists the opt-in, serializes duplicate message claims and isolates restored chats",
  async () => {
    const address = new URL(url!);
    expect(address.hostname).toBe("127.0.0.1");
    expect(address.pathname).toBe("/rost_usage_smoke");
    const { prisma, pool } = createDb(url!);
    const id = randomUUID();
    const user = { spaceId: id, userId: id };
    const owner = { ...user, botId: id };
    const chat = { ...owner, threadId: id };
    const scope = { ...chat, computerId: id, branchId: null, checkpointGeneration: 0 };
    const candidate = { sourceSha256: "a".repeat(64), compilerSha256: "b".repeat(64) };
    try {
      const setup = asSystem(prisma);
      await setup.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
      await setup.space.create({ data: { id, organizationId: id, name: "Fixture" } });
      await setup.user.create({ data: { id, name: "Fixture", email: id + "@example.invalid" } });
      await setup.member.create({
        data: { id, organizationId: id, userId: id, role: "admin", createdAt: new Date() },
      });
      await setup.spaceMember.create({
        data: { id, spaceId: id, organizationId: id, userId: id, createdAt: new Date() },
      });
      await runAsTenant(user, async () => {
        await prisma.bot.create({ data: { id, ...user, name: "Roster", color: "blue" } });
        await prisma.thread.create({ data: { id, ...owner } });
        const task = await prisma.task.create({
          data: { ...chat, prompt: "Review", status: "completed" },
        });
        const author = await prisma.run.create({
          data: { ...chat, taskId: task.id, trigger: "user", status: "completed" },
        });
        const review = await prisma.agentWorkbenchRecord.create({
          data: {
            ...owner,
            id: createHash("sha256").update(id).digest("hex"),
            runId: author.id,
            kind: "policy_owner_review",
            status: "approved",
            digest: "c".repeat(64),
            payload: {},
          },
        });
        const priorTask = await prisma.task.create({
          data: { ...chat, prompt: "Run", status: "completed" },
        });
        await prisma.run.create({
          data: {
            ...chat,
            taskId: priorTask.id,
            trigger: "follow_up",
            status: "completed",
            clientNonce:
              ROSTER_RUN_NONCE_PREFIX + [review.id, review.digest, 15, randomUUID()].join(":"),
          },
        });
        await setRerunDefault(prisma, scope, review, 60);
        expect(await readRosterRerunDelegation(prisma, scope, review)).toBeUndefined();
        const settings = { preferredSeconds: 600, maximumSeconds: 3600 };
        const save = (expiresAt: Date) =>
          prisma.$transaction((tx) =>
            writeRosterRerunDelegation(tx, scope, review, {
              settings,
              expiresAt,
              caseMonth: "2027-01",
            }),
          );
        await expect(save(new Date(Date.now() - 10_000))).rejects.toThrow("expiry");
        const expiresAt = new Date(Date.now() + 60_000);
        const first = await save(expiresAt);
        const second = await save(expiresAt);
        expect(first?.version).toEqual(expect.any(String));
        expect(second).toEqual(first);
        expect(await readRosterRerunDelegation(prisma, scope, review)).toMatchObject(settings);
        expect(await readRosterRerunDelegation(prisma, scope, review, expiresAt)).toBeUndefined();
        for (const shift of [
          { computerId: "replaced" },
          { branchId: "another" },
          { checkpointGeneration: 1 },
          { userId: "another" },
          { botId: "another" },
        ])
          expect(
            await readRosterRerunDelegation(prisma, { ...scope, ...shift }, review),
          ).toBeUndefined();
        expect(
          await readRosterRerunDelegation(prisma, scope, { ...review, digest: "f".repeat(64) }),
        ).toBeUndefined();
        await prisma.$transaction((tx) => writeRosterRerunDelegation(tx, scope, review, null));
        expect(await readRosterRerunDelegation(prisma, scope, review)).toBeUndefined();
        expect(await runHints(prisma, review, id, candidate)).toMatchObject({ defaultMinutes: 60 });
        await save(expiresAt);
        await setup.member.update({ where: { id }, data: { role: "member" } });
        expect(await readRosterRerunDelegation(prisma, scope, review)).toBeUndefined();
        await expect(save(expiresAt)).rejects.toThrow("manager role required");
        await setup.member.update({ where: { id }, data: { role: "admin" } });
        const watch = await prisma.routine.create({
          data: {
            ...chat,
            name: "Finished watch",
            prompt: "Check job",
            crons: [],
            timezone: "UTC",
            active: false,
            checkpointGeneration: 0,
            jobWatch: {
              schema: "rost/job-watch/v1",
              computerId: id,
              binding: "d".repeat(64),
              lastStatus: "completed",
              outcome: "candidate_needs_validation",
              wakeReason: "completion",
              timing: {
                compiler: candidate.compilerSha256,
                source: candidate.sourceSha256,
                requestedSeconds: 900,
                elapsedSeconds: 41.5,
              },
            },
          },
        });
        expect(await runHints(prisma, review, id, candidate)).toMatchObject({
          lastMinutes: 15,
          defaultMinutes: 60,
          lastElapsedSeconds: 41.5,
          sampleCount: 1,
          activeRun: false,
        });
        await prisma.routine.update({ where: { id: watch.id }, data: { active: true } });
        expect((await runHints(prisma, review, id, candidate))?.activeRun).toBe(true);
        await prisma.routine.update({ where: { id: watch.id }, data: { active: false } });
        const held = await prisma.agentWorkbenchRecord.create({
          data: {
            id: randomUUID(),
            userId: id,
            spaceId: id,
            botId: id,
            kind: "roster_owned_launch",
            digest: "f".repeat(64),
            status: "outcome_unknown",
            payload: { threadId: id },
          },
        });
        expect((await runHints(prisma, review, id, candidate))?.activeRun).toBe(true);
        await prisma.agentWorkbenchRecord.update({
          where: { id: held.id },
          data: { status: "delivered" },
        });
        expect((await runHints(prisma, review, id, candidate))?.activeRun).toBe(false);
        const message = await prisma.message.create({
          data: {
            threadId: id,
            authorUserId: id,
            role: "user",
            seq: 1,
            blocks: [{ kind: "text", text: "rerun" }],
          },
        });
        const next = await prisma.task.create({
          data: { ...chat, prompt: "rerun", status: "running" },
        });
        const run = await prisma.run.create({
          data: {
            ...chat,
            taskId: next.id,
            sourceMessageId: message.id,
            status: "running",
            trigger: "user",
          },
        });
        await prisma.message.update({ where: { id: message.id }, data: { runId: run.id } });
        // Retry rebinding must not turn an older user message into fresh permission.
        expect(
          await claimChatRerun(prisma, { ...run, retryOfRunId: author.id }, id, async () => true),
        ).toBeUndefined();
        const intervening = await prisma.message.create({
          data: {
            threadId: id,
            authorUserId: id,
            role: "user",
            seq: 2,
            blocks: [{ kind: "text", text: "Wait" }],
          },
        });
        const request = () => claimChatRerun(prisma, run, id, async () => true);
        expect(await request()).toBeUndefined();
        await prisma.message.delete({ where: { id: intervening.id } });
        expect((await Promise.all([request(), request()])).filter(Boolean)).toEqual([
          { reviewId: review.id, minutes: 60 },
        ]);
        expect(
          await prisma.agentWorkbenchRecord.count({
            where: { ...owner, kind: "roster_run_claim" },
          }),
        ).toBe(1);
        expect(await runHints(prisma, review, id, candidate, run)).toMatchObject({
          lastMinutes: 60,
          lastElapsedSeconds: 41.5,
          defaultMinutes: undefined,
        });
        expect(
          (await runHints(prisma, { ...review, digest: "e".repeat(64) }, id, candidate))
            ?.lastMinutes,
        ).toBeUndefined();
        await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
        const later = await prisma.task.create({
          data: { ...chat, prompt: "Run again", status: "completed" },
        });
        await prisma.run.create({
          data: {
            ...chat,
            taskId: later.id,
            trigger: "follow_up",
            status: "completed",
            clientNonce:
              ROSTER_RUN_NONCE_PREFIX + [review.id, review.digest, 10, randomUUID()].join(":"),
          },
        });
        expect(await runHints(prisma, review, id, candidate)).toMatchObject({
          lastMinutes: 10,
          defaultMinutes: 60,
          lastElapsedSeconds: 41.5,
        });
        await prisma.thread.update({ where: { id }, data: { checkpointGeneration: 1 } });
        expect(await runHints(prisma, review, id, candidate)).toBeUndefined();
        expect(await readRosterRerunDelegation(prisma, scope, review)).toBeUndefined();
        await expect(save(expiresAt)).rejects.toThrow("branch changed");
        await expect(setRerunDefault(prisma, scope, review, 20)).rejects.toThrow("branch changed");
      });
    } finally {
      const cleanup = asSystem(prisma);
      await cleanup.agentWorkbenchRecord.deleteMany({ where: owner });
      await cleanup.organization.deleteMany({ where: { id } });
      await cleanup.user.deleteMany({ where: { id } });
      await prisma.$disconnect();
      await pool.end();
    }
  },
);
