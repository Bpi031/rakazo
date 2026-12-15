// Mounted under apps/api/src in a disposable Rakazo checkout by the local smoke runner.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactStore, createRostJobWatch } from "@rakazo/adapters";
import { messageBlockForArtifact } from "@rakazo/core";
import {
  asSystem, checkpointRunFields, createRepos, createThreadMessageInTransaction, provisionRuntimeRole,
  requireMembership,
} from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { CheckpointService } from "../../../packages/adapters/src/checkpoints/checkpoint-service.js";
import { wakeRoutine } from "../../../packages/adapters/src/runs/assembly/run-routines.js";
import { attachWorkspaceFileToThread } from "../../../packages/adapters/src/storage/thread-artifacts.js";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { createApp } from "./app.js";

it("downloads only the verified recovered workbook through the owning session", async () => {
  const dbUrl = new URL(process.env.ROST_DELIVERY_FIXTURE_DB ?? "http://missing.invalid");
  const socket = dbUrl.searchParams.get("host");
  expect(dbUrl.protocol).toBe("postgresql:");
  expect(dbUrl.pathname).toMatch(/^\/rakazo_checkpoint_[a-f0-9]{32}$/);
  const packaged = process.env.ROST_DELIVERY_FIXTURE_PACKAGED === "1";
  if (packaged) {
    // The builder joins only the disposable database container's private network namespace.
    expect(process.platform).toBe("linux");
    expect(process.arch).toBe("x64");
    expect([dbUrl.host, dbUrl.username, dbUrl.password, dbUrl.search]).toEqual([
      "127.0.0.1:5432", "postgres", "disposable-test-only", "",
    ]);
  } else {
    expect(dbUrl.hostname).toBe("localhost");
    expect(dbUrl.username).toMatch(/^fixture_[a-f0-9]{32}$/);
    expect(socket).toMatch(/^\/(?:private\/)?tmp\/rost-pg-[a-z0-9_]+\/socket$/);
  }
  const appUrl = new URL(process.env.DATABASE_URL!);
  expect(appUrl.username).toBe(dbUrl.pathname.replace("/rakazo_checkpoint_", "app_"));
  expect(appUrl.password).toMatch(/^[a-f0-9]{32}$/);
  const route = (url: URL) => [url.protocol, url.host, url.pathname, url.search];
  expect(route(appUrl)).toEqual(route(dbUrl));
  expect(await provisionRuntimeRole(dbUrl.href, appUrl.href)).toEqual({});
  const { report, workbookSha256, rollbackRehearsal } = JSON.parse(
    await readFile(process.env.ROST_DELIVERY_FIXTURE_RECEIPT!, "utf8"),
  );
  expect(report).toMatchObject({
    schema: "rost/gateway-owned-recovery-smoke/v1", synthetic: true, newSolverJobs: 0,
    gatewayDispatches: 1, validationCalls: 1, verifiedWorkbooks: 1,
    editedWorkbookRejected: true, duplicateRecoveryBlocked: true, deliveryPublished: false,
    approvalGranted: false, providerCalled: false,
    gatewayTimeout: { outcome: "failed", error: { code: "INFERENCE_MODEL_WAIT_EXPIRED" } },
  });
  expect(report.job.afterTimeout).toEqual(report.job.completed);
  expect(report.job.afterTimeout).toMatchObject({ status: "completed", outcome: "candidate_needs_validation" });
  const bytes = await readFile(process.env.ROST_DELIVERY_FIXTURE_WORKBOOK!);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(workbookSha256);

  const dataDir = await mkdtemp(join(tmpdir(), "owned-delivery-"));
  const origin = "http://127.0.0.1:5173";
  const handles = await createApp({
    databaseUrl: appUrl.href, dataDir, sandboxProvider: "fake", agentRuntime: "scripted",
    wakeupDriver: "memory", signupsEnabled: "true", webOrigin: origin, authUrl: origin,
  });
  const prisma = asSystem(handles.prisma, "synthetic owned delivery fixture and worker");
  try {
    expect(await prisma.$queryRaw`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`)
      .toEqual([{ rolsuper: false, rolbypassrls: false }]);
    const post = (path: string, body: unknown, cookie?: string) => handles.app.request(path, {
      method: "POST", headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    async function signup(name: string) {
      const email = `${name}@recovery.example.invalid`;
      const response = await post("/api/auth/sign-up/email", { name, email, password: "Fixture-only-2397!" });
      expect(response.status).toBe(200);
      const cookie = sessionCookieHeader(response);
      expect((await post("/rpc/me", { json: {} }, cookie)).status).toBe(200);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      return { cookie, actor: await requireMembership(prisma, user) };
    }
    const owner = await signup("workbook-owner");
    const foreign = await signup("outside-account");
    expect(foreign.actor.spaceId).not.toBe(owner.actor.spaceId);
    const { userId, spaceId } = owner.actor;
    const bot = await createRepos(prisma).createBot(owner.actor, {
      name: "Offline roster delivery", description: "", instructions: "", notifyOnFinish: false,
      computerMode: "dedicated",
    });
    const botId = bot.id;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const threadId = thread.id;
    const computer = await prisma.computer.create({ data: {
      userId, spaceId, scope: "dedicated", scopeKey: "offline-delivery", homeKey: "offline-delivery",
      kind: "docker", providerRef: "synthetic-no-computer", state: "running",
    } });
    await prisma.bot.update({ where: { id: botId }, data: { computerId: computer.id } });

    if (process.env.ROST_GW05_REHEARSAL === "1") {
      expect(rollbackRehearsal).toMatchObject({
        phase: "verify", legacyChat: "Legacy staging chat: deliver the existing synthetic roster.",
        signingKeyUnchanged: true, privateReplayPassed: true, knownOutputTokens: 2,
        conservativeCharge: 22, terminalUnknownPreserved: true,
      });
      let workspace = "Original synthetic workspace";
      const snapshots = new Map<string, string>();
      const checkpoints = new CheckpointService({
        prisma, dataDir,
        sandbox: { async *execute(_computer: unknown, request: { argv: string[] }) {
          const stopping = request.argv.at(-1)?.includes("checkpoint-writers-stopped");
          yield { type: "stdout", data: stopping ? "checkpoint-writers-stopped\n" : "checkpoint-writers-idle\n" };
          yield { type: "exit", code: 0 };
        } } as unknown as ConstructorParameters<typeof CheckpointService>[0]["sandbox"],
      });
      Object.assign(checkpoints, {
        files: {
          capture: async () => {
            const hash = createHash("sha256").update(workspace).digest("hex");
            const entries = [{ type: "file", path: "roster-note.txt", size: Buffer.byteLength(workspace),
              sha256: hash, mode: 0o600 }];
            const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
            snapshots.set(digest, workspace);
            return { version: 1, entries, digest };
          },
          assertStandaloneGit: async () => undefined,
          restore: async (_actor: unknown, _bot: unknown, _computer: unknown, target: { digest: string }) => {
            expect(snapshots.has(target.digest)).toBe(true);
            workspace = snapshots.get(target.digest)!;
          },
        },
        priorities: {
          captureCheckpointBinding: async () => null,
          restoreCheckpointBinding: async () => undefined,
        },
      });
      async function say(text: string) {
        await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
          threadId, role: "user", authorUserId: userId, blocks: [{ kind: "text", text }],
        }));
      }
      async function reopen() {
        const response = await post("/rpc/threads/messages", { json: { botId } }, owner.cookie);
        expect(response.status).toBe(200);
        const payload = await response.json() as { json: { messages: { blocks: unknown }[] } };
        return JSON.stringify(payload.json.messages.map((message) => message.blocks));
      }
      await say(rollbackRehearsal.legacyChat);
      expect(await reopen()).toContain(rollbackRehearsal.legacyChat);
      const initial = await checkpoints.status(owner.actor, botId);
      const target = await checkpoints.create(owner.actor, { botId, expectedGeneration: initial.generation });
      workspace = "Unsaved synthetic workspace";
      await say("RESTORED_AWAY_FIXTURE");
      expect(await reopen()).toContain("RESTORED_AWAY_FIXTURE");
      const last = await checkpoints.status(owner.actor, botId);
      expect(await checkpoints.rollback(owner.actor, { botId, checkpointId: target.id,
        expectedGeneration: last.generation, expectedRevision: last.revision })).toMatchObject({ ok: true });
      expect(workspace).toBe("Original synthetic workspace");
      const reopened = await reopen();
      expect(reopened).toContain(rollbackRehearsal.legacyChat);
      expect(reopened).not.toContain("RESTORED_AWAY_FIXTURE");
    }

    let observation = report.job.before;
    let reads = 0;
    const enqueue = vi.fn(async () => {});
    const deps = {
      prisma, jobs: { enqueue }, events: { append: async () => {}, notify: async () => {} },
      sandbox: { async *execute(_computer: unknown, request: { argv: string[] }) {
        expect(request.argv.slice(0, 3)).toEqual(["/opt/office-python/bin/python3", "-I", "-c"]);
        expect(request.argv[3]).toContain("Read one private Rost job");
        expect(request.argv[4]).toBe(report.job.out);
        reads++;
        yield { type: "stdout", data: JSON.stringify(observation) };
        yield { type: "exit", code: 0 };
      } },
    } as unknown as Parameters<typeof wakeRoutine>[0];
    const watch = await createRostJobWatch(deps, { userId, spaceId, botId }, report.job.out, threadId, true);
    const due = new Date(Date.now() - 1_000);
    const routine = await prisma.routine.create({ data: {
      userId, spaceId, botId, threadId, checkpointGeneration: watch.checkpointGeneration,
      name: "Offline completion", prompt: "Validate and export only this existing result",
      crons: ["* * * * *"], timezone: "UTC", active: true, nextRunAt: due, jobWatch: watch,
    } });
    await wakeRoutine(deps, routine.id, due.toISOString());
    expect(await prisma.run.count({ where: { botId } })).toBe(0);
    const terminalAt = new Date(Date.now() - 500);
    await prisma.routine.update({ where: { id: routine.id }, data: { nextRunAt: terminalAt } });
    observation = report.job.completed;
    enqueue.mockClear();
    await Promise.all(Array.from({ length: 3 }, () => wakeRoutine(deps, routine.id, terminalAt.toISOString())));
    expect(await prisma.run.count({ where: { botId, routineId: routine.id } })).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const attempt = await prisma.run.findFirstOrThrow({ where: { botId, routineId: routine.id } });
    expect(attempt.status).toBe("queued");
    expect(await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject({
      active: false, jobWatch: { binding: observation.binding, wakeReason: "completion" },
    });

    // Substitute only the failed model execution. The consumed watcher must not start a new run.
    await prisma.run.update({ where: { id: attempt.id }, data: { status: "failed" } });
    observation = report.job.afterTimeout;
    const readsBefore = reads;
    await wakeRoutine(deps, routine.id, terminalAt.toISOString());
    expect(reads).toBe(readsBefore);
    expect(await prisma.run.count({ where: { botId } })).toBe(1);
    expect(await prisma.artifact.count({ where: { botId } })).toBe(0);

    // A synthetic explicit recovery turn, not an automated retry or a new numerical job.
    const recovered = await prisma.$transaction(async (tx) => {
      const branch = await checkpointRunFields(tx, threadId);
      expect(branch.checkpointGeneration).toBe(watch.checkpointGeneration);
      const task = await tx.task.create({ data: {
        userId, spaceId, botId, threadId, status: "running", prompt: "Deliver the verified existing workbook",
      } });
      return tx.run.create({ data: {
        ...branch, userId, spaceId, botId, threadId, taskId: task.id, status: "running", trigger: "user",
      } });
    });
    const artifacts = createArtifactStore(dataDir, prisma);
    const attach = { userId, spaceId, botId, runId: recovered.id, operationId: observation.binding,
      filePath: "draft.xlsx", bytes, expectedSha256: workbookSha256 };
    await expect(attachWorkspaceFileToThread({ prisma, artifacts }, {
      ...attach, bytes: Buffer.concat([bytes, Buffer.from("changed")]),
    })).rejects.toThrow(/changed after readback/);
    expect(await prisma.artifact.count({ where: { botId } })).toBe(0);
    const { artifactId } = await attachWorkspaceFileToThread({ prisma, artifacts }, {
      ...attach,
      onAttached: async (tx, artifact) => {
        await createThreadMessageInTransaction(tx, {
          threadId, botId, runId: recovered.id, role: "bot", blocks: [messageBlockForArtifact(artifact)],
        });
      },
    });
    expect(await prisma.artifact.count({ where: { botId } })).toBe(1);
    const replies = await prisma.message.findMany({ where: { runId: recovered.id, role: "bot" } });
    expect(replies).toHaveLength(1);
    expect(replies[0]!.blocks).toEqual([expect.objectContaining({ kind: "file", artifactId })]);
    const get = (cookie?: string) => post("/rpc/artifacts/getById", { json: { artifactId } }, cookie);
    expect((await get()).status).toBe(401);
    expect((await get(foreign.cookie)).status).toBe(404);
    const delivered = await get(owner.cookie);
    expect(delivered.status).toBe(200);
    const response = await delivered.json() as { json: { contentBase64: string } };
    expect(Buffer.from(response.json.contentBase64, "base64")).toEqual(bytes);
    await Promise.all(Array.from({ length: 3 }, () => wakeRoutine(deps, routine.id, terminalAt.toISOString())));
    expect(await prisma.run.count({ where: { botId, routineId: routine.id } })).toBe(1);
    expect(await prisma.artifact.count({ where: { botId } })).toBe(1);
    expect(await prisma.message.count({ where: { runId: recovered.id, role: "bot" } })).toBe(1);
    expect(await prisma.usageRecord.count({ where: { botId } })).toBe(0);
  } finally {
    await handles.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 60_000);
