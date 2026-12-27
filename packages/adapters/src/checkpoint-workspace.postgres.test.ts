import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AdapterContext,
  CommandRequest,
  ComputerRef,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  checkpointMessageWhere,
  checkpointRunFields,
  createDb,
  createThreadMessage,
  loadRunHistoryMessages,
  runAsTenant,
  withCheckpointWorkspaceWrite,
} from "@rakazo/db";
import { afterAll, aroundEach, beforeAll, describe, expect, it, vi } from "vitest";
import { destroyBot } from "./bots/child-bots.js";
import { CheckpointFiles, parseCheckpointFileManifest } from "./checkpoints/checkpoint-files.js";
import { CheckpointService } from "./checkpoints/checkpoint-service.js";
import { NativeControl } from "./native-control.js";
import { createRunExecutor } from "./runs/executor/executor.js";
import { createScheduleFromTool } from "./schedule-tools.js";
import { LocalArtifactStore } from "./storage/artifacts.js";
import { LocalAgentHomeStore } from "./storage/home.js";
import { attachWorkspaceFileToThread } from "./storage/thread-artifacts.js";

const connection = process.env.CHECKPOINT_TEST_DATABASE_URL;
const darwinFixture =
  process.platform === "darwin" && process.env.CHECKPOINT_TEST_DARWIN_FIXTURE === "1";
const enabled =
  (process.platform === "linux" || darwinFixture) &&
  connection &&
  /^rakazo_checkpoint_[a-z0-9_]+$/.test(new URL(connection).pathname.slice(1));
const execute = promisify(execFile);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const gate = deferred<void>;

async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function usage(directory: string) {
  let logical = 0,
    physical = 0,
    files = 0;
  const inodes = new Set<string>();
  async function walk(folder: string) {
    for (const name of await readdir(folder)) {
      const full = path.join(folder, name),
        info = await lstat(full);
      if (info.isDirectory()) await walk(full);
      else if (info.isFile()) {
        files++;
        logical += info.size;
        const key = `${info.dev}:${info.ino}`;
        if (!inodes.has(key)) {
          inodes.add(key);
          physical += info.blocks * 512;
        }
      }
    }
  }
  await walk(directory);
  return { logical, physical, files, uniqueFiles: inodes.size };
}

describe.skipIf(!enabled).each(["dedicated", "team"] as const)(
  `%s workspace checkpoints on ${process.platform}`,
  (mode) => {
    const scope = `workspace-${randomUUID()}`;
    const actor: Actor = {
      userId: `${scope}-user`,
      spaceId: `${scope}-space`,
      email: "test@example.invalid",
      isDeploymentOwner: false,
    };
    const db = enabled ? createDb(connection!, { poolMax: 4 }) : undefined;
    let prisma: PrismaClient;
    let root: string;
    let service: CheckpointService;
    let files: CheckpointFiles;
    let sandbox: SandboxProvider;
    const homeByRef = new Map<string, string>();
    const a = `${scope}-a`,
      b = `${scope}-b`;
    const threadId = (botId: string) => `${botId}-thread`;
    const context = (): AdapterContext => ({
      ...actor,
      operationId: "workspace-test",
      traceId: "workspace-test",
      signal: AbortSignal.timeout(120_000),
    });

    aroundEach((run) => runAsTenant(actor, run));
    beforeAll(async () => {
      prisma = db!.prisma;
      vi.stubEnv("TEAM_MANAGEMENT_ENABLED", "0");
      vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "1");
      root = await mkdtemp(path.join(tmpdir(), "checkpoint-workspace-"));
      await prisma.organization.create({
        data: { id: scope, slug: scope, name: "Synthetic workspace test", createdAt: new Date() },
      });
      await prisma.user.create({
        data: { id: actor.userId, email: `${scope}@example.invalid`, name: "Synthetic" },
      });
      await prisma.space.create({
        data: { id: actor.spaceId, organizationId: scope, name: "Synthetic" },
      });
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: scope,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await prisma.spaceMember.create({
        data: {
          id: randomUUID(),
          organizationId: scope,
          spaceId: actor.spaceId,
          userId: actor.userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      // Execute the actual Python process helpers against isolated mount equivalents.
      sandbox = {
        execute: async function* (computer: ComputerRef, request: CommandRequest) {
          if (darwinFixture) {
            const script = request.argv.at(-1);
            const result = ["checkpoint-writers-idle", "checkpoint-writers-stopped"].find(
              (marker) => script?.includes(`print('${marker}')`),
            );
            // Darwin has no Linux /proc. The fixture creates no external workspace writers.
            if (result) {
              yield { type: "stdout", data: `${result}\n` };
              yield { type: "exit", code: 0 };
              return;
            }
          }
          const home = homeByRef.get(computer.id)!;
          try {
            const result = await execute(
              "python3",
              request.argv.slice(1).map((value) => value.replaceAll("/home/rakazo", home)),
              { cwd: home, timeout: request.timeoutMs },
            );
            yield { type: "stdout", data: result.stdout };
            yield { type: "exit", code: 0 };
          } catch (error) {
            const failure = error as { stdout?: string; stderr?: string };
            if (failure.stdout) yield { type: "stdout", data: failure.stdout };
            yield { type: "stderr", data: failure.stderr ?? String(error) };
            yield { type: "exit", code: 1 };
          }
        },
        destroy: vi.fn(async () => undefined),
      } as unknown as SandboxProvider;
      service = new CheckpointService({ prisma, sandbox, dataDir: root });
      files = new CheckpointFiles({ sandbox, dataDir: root });
      Object.assign(service, { files });
    });

    afterAll(async () => {
      if (!db) return;
      try {
        await prisma.rollbackAuditLog.deleteMany({ where: { spaceId: actor.spaceId } });
        await prisma.checkpoint.deleteMany({ where: { spaceId: actor.spaceId } });
        await prisma.conversationBranch.deleteMany({ where: { threadId: { startsWith: scope } } });
        await prisma.organization.delete({ where: { id: scope } });
        await prisma.user.delete({ where: { id: actor.userId } });
      } finally {
        await prisma.$disconnect();
        await db.pool.end();
        if (root) await rm(root, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    });

    async function bot(
      botId: string,
      requestedMode: "dedicated" | "team" = mode,
      profile: "general" | "roster" = "general",
    ) {
      const sharedHome = `${scope}-team`;
      const homeKey = requestedMode === "team" ? sharedHome : botId;
      const computerId = `${homeKey}-computer`;
      const computer = await prisma.computer.upsert({
        where: { id: computerId },
        update: {},
        create: {
          id: computerId,
          scopeKey:
            requestedMode === "team" ? `team:${actor.spaceId}:${actor.userId}` : `bot:${botId}`,
          homeKey,
          scope: requestedMode,
          kind: "docker",
          providerRef: homeKey,
          state: "running",
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
      });
      const home = path.join(root, "homes", homeKey);
      const workspace =
        requestedMode === "team" ? path.join(home, "bots", botId) : path.join(home, "workspace");
      await mkdir(workspace, { recursive: true });
      if (requestedMode === "team") await mkdir(path.join(home, "shared"), { recursive: true });
      homeByRef.set(homeKey, home);
      await prisma.bot.create({
        data: {
          id: botId,
          computerId: computer.id,
          userId: actor.userId,
          spaceId: actor.spaceId,
          name: "Same name",
          profile,
          color: "blue",
          instructions: `INSTRUCTIONS:${botId}`,
        },
      });
      await prisma.thread.create({
        data: { id: threadId(botId), botId, userId: actor.userId, spaceId: actor.spaceId },
      });
      await createThreadMessage(prisma, {
        threadId: threadId(botId),
        role: "user",
        blocks: [{ kind: "text", text: `PROMPT:${botId}` }],
      });
      return { computer, workspace, home };
    }
    const save = async (botId: string) =>
      service.create(actor, {
        botId,
        expectedGeneration: (
          await prisma.thread.findUniqueOrThrow({ where: { id: threadId(botId) } })
        ).checkpointGeneration,
      });
    const restore = async (botId: string, checkpointId: string) => {
      const status = await service.status(actor, botId);
      return service.rollback(actor, {
        botId,
        checkpointId,
        expectedGeneration: status.generation,
        expectedRevision: status.revision,
      });
    };
    const blob = (botId: string, digest: string) =>
      path.join(root, "checkpoint-blobs", actor.userId, botId, digest);
    const visible = async (botId: string) =>
      prisma.message.findMany({
        where: await checkpointMessageWhere(prisma, threadId(botId)),
        orderBy: { seq: "asc" },
      });

    it("lists saved history when the computer is offline but rejects writes until it is back", async () => {
      const botId = `${scope}-offline`;
      const { computer, workspace } = await bot(botId);
      await writeFile(path.join(workspace, "draft.txt"), "draft");
      const saved = await save(botId);
      const online = await service.status(actor, botId);
      await prisma.computer.update({
        where: { id: computer.id },
        data: { state: "stopped", providerRef: null },
      });
      const offline = await service.status(actor, botId);
      expect(offline).toMatchObject({
        generation: online.generation,
        blocked: false,
        workspaceOffline: true,
      });
      expect(offline.revision).not.toBe(online.revision);
      const listing = await service.list(actor, botId);
      expect(listing.revision).toBe(offline.revision);
      expect(listing.checkpoints.map(({ id }) => id)).toContain(saved.id);
      await expect(save(botId)).rejects.toMatchObject({ reason: "offline" });
      await expect(restore(botId, saved.id)).rejects.toMatchObject({ reason: "offline" });
      await prisma.computer.update({
        where: { id: computer.id },
        data: { state: "running", providerRef: computer.providerRef },
      });
      expect(await service.status(actor, botId)).toEqual(online);
      expect((await service.list(actor, botId)).checkpoints.map(({ id }) => id)).toContain(
        saved.id,
      );
    });

    it("deduplicates incremental files across the same Bot's branches without sharing another Bot's pool", async () => {
      const ownId = `${scope}-incremental`;
      const otherId = `${scope}-independent`;
      const own = await bot(ownId);
      const other = await bot(otherId);
      const common = "unchanged input\n".repeat(10_000);
      await writeFile(path.join(own.workspace, "input.txt"), common);
      await writeFile(path.join(own.workspace, "change.txt"), "first version");
      await writeFile(path.join(own.workspace, "deleted.txt"), "removed later");
      await writeFile(path.join(other.workspace, "input.txt"), common);
      const initial = await save(ownId);
      const independent = await save(otherId);
      expect((await lstat(blob(ownId, hash(common)))).ino).not.toBe(
        (await lstat(blob(otherId, hash(common)))).ino,
      );
      await expect(restore(otherId, initial.id)).rejects.toThrow();
      expect((await service.list(actor, otherId)).checkpoints.map((node) => node.id)).toEqual([
        independent.id,
      ]);
      await writeFile(path.join(own.workspace, "change.txt"), "second version");
      await unlink(path.join(own.workspace, "deleted.txt"));
      await writeFile(path.join(own.workspace, "new.txt"), "new content");
      const later = await save(ownId);
      const version = await lstat(blob(ownId, hash("second version")));
      const poolAfterLater = await usage(path.join(root, "checkpoint-blobs", actor.userId, ownId));
      expect((await restore(ownId, initial.id)).ok).toBe(true);
      expect(await readFile(path.join(own.workspace, "change.txt"), "utf8")).toBe("first version");
      await writeFile(path.join(own.workspace, "change.txt"), "second version");
      await unlink(path.join(own.workspace, "deleted.txt"));
      await writeFile(path.join(own.workspace, "new.txt"), "new content");
      const branched = await save(ownId);
      expect(branched.branchId).not.toBe(later.branchId);
      expect((await lstat(blob(ownId, hash("second version")))).ino).toBe(version.ino);
      expect(await usage(path.join(root, "checkpoint-blobs", actor.userId, ownId))).toEqual(
        poolAfterLater,
      );
      expect(await readFile(path.join(other.workspace, "input.txt"), "utf8")).toBe(common);
    }, 30_000);

    it.skipIf(mode !== "team")(
      "restores only the owning Team Bot directory and leaves shared and peer files unchanged",
      async () => {
        const source = await bot(a);
        const peer = await bot(b);
        expect(peer.computer.id).toBe(source.computer.id);
        expect(peer.workspace).not.toBe(source.workspace);
        const shared = path.join(source.home, "shared");
        await writeFile(path.join(shared, "policy.txt"), "shared before any checkpoint");
        await writeFile(path.join(source.workspace, "input.txt"), "same private bytes");
        await writeFile(path.join(source.workspace, "change.txt"), "source first version");
        await writeFile(path.join(source.workspace, "deleted.txt"), "source deleted later");
        await writeFile(path.join(peer.workspace, "input.txt"), "same private bytes");
        await writeFile(path.join(peer.workspace, "change.txt"), "peer first version");
        const first = await save(a);
        await writeFile(path.join(source.workspace, "change.txt"), "source later branch");
        const later = await save(a);
        const recipient = await save(b);
        const manifest = recipient.fileManifest as {
          version: number;
          roots: string[];
          entries: Array<{ path: string; type: string }>;
        };
        expect(manifest).toMatchObject({ version: 2, roots: [`bots/${b}`] });
        expect(
          manifest.entries.every(
            (entry) => entry.path === `bots/${b}` || entry.path.startsWith(`bots/${b}/`),
          ),
        ).toBe(true);
        expect(manifest.entries.some((entry) => entry.path.startsWith("shared"))).toBe(false);
        expect((await lstat(blob(b, hash("same private bytes")))).ino).not.toBe(
          (await lstat(blob(a, hash("same private bytes")))).ino,
        );
        expect(recipient.businessState).toMatchObject({
          parentCheckpointId: null,
          binding: null,
          botInstructions: `INSTRUCTIONS:${b}`,
        });
        expect(JSON.stringify(recipient.businessState)).not.toContain(`PROMPT:${a}`);
        expect((await service.list(actor, b)).checkpoints.map((entry) => entry.id)).toEqual([
          recipient.id,
        ]);
        await expect(restore(b, first.id)).rejects.toThrow();
        await expect(
          service.create({ ...actor, userId: "wrong-user" }, { botId: b, expectedGeneration: 0 }),
        ).rejects.toThrow();

        await writeFile(path.join(shared, "policy.txt"), "shared changed after both checkpoints");
        await writeFile(path.join(shared, "new.txt"), "shared added after both checkpoints");
        await writeFile(path.join(source.workspace, "change.txt"), "source live draft");
        await unlink(path.join(source.workspace, "deleted.txt"));
        await writeFile(path.join(source.workspace, "new.txt"), "source new draft");
        await writeFile(path.join(peer.workspace, "change.txt"), "peer live draft");
        const peerGeneration = (
          await prisma.thread.findUniqueOrThrow({ where: { id: threadId(b) } })
        ).checkpointGeneration;
        const started = gate(),
          finish = gate();
        const restoreFiles = files.restore.bind(files);
        const interception = vi.spyOn(files, "restore").mockImplementationOnce(async (...args) => {
          started.resolve();
          await finish.promise;
          return restoreFiles(...args);
        });
        const restoring = restore(a, first.id);
        try {
          await within(
            Promise.race([
              started.promise,
              restoring.then(async (result) => {
                const failure = await prisma.rollbackAuditLog.findFirst({
                  where: { threadId: threadId(a), status: "failed" },
                  orderBy: { createdAt: "desc" },
                  select: { details: true },
                });
                throw new Error(
                  `Team restore settled before file restore: ${JSON.stringify(failure?.details ?? result)}`,
                );
              }),
            ]),
            20_000,
            "Team restore did not reach the file restore stage",
          );
          await within(
            expect(save(b)).rejects.toThrow(/workspace|maintenance/i),
            4_000,
            "Peer checkpoint waited on the restore instead of rejecting",
          );
          const write = vi.fn(async () => undefined);
          await within(
            expect(withCheckpointWorkspaceWrite(prisma, source.computer.id, write)).rejects.toThrow(
              /maintenance/i,
            ),
            4_000,
            "Workspace write waited on the restore instead of rejecting",
          );
          expect(write).not.toHaveBeenCalled();
        } finally {
          finish.resolve();
          await Promise.allSettled([restoring]);
          interception.mockRestore();
        }
        const rolled = await restoring;
        expect(rolled.ok).toBe(true);
        expect(await readFile(path.join(source.workspace, "change.txt"), "utf8")).toBe(
          "source first version",
        );
        expect(await readFile(path.join(source.workspace, "deleted.txt"), "utf8")).toBe(
          "source deleted later",
        );
        await expect(readFile(path.join(source.workspace, "new.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readFile(path.join(peer.workspace, "change.txt"), "utf8")).toBe(
          "peer live draft",
        );
        expect(await readFile(path.join(shared, "policy.txt"), "utf8")).toBe(
          "shared changed after both checkpoints",
        );
        expect(await readFile(path.join(shared, "new.txt"), "utf8")).toBe(
          "shared added after both checkpoints",
        );
        expect(
          (await prisma.thread.findUniqueOrThrow({ where: { id: threadId(b) } }))
            .checkpointGeneration,
        ).toBe(peerGeneration);
        expect((await visible(b)).map((message) => message.blocks)).toEqual([
          [{ kind: "text", text: `PROMPT:${b}` }],
        ]);

        if (!rolled.ok) throw new Error("Expected rollback success");
        expect((await restore(a, rolled.rescueCheckpointId)).ok).toBe(true);
        expect(await readFile(path.join(source.workspace, "change.txt"), "utf8")).toBe(
          "source live draft",
        );
        expect((await restore(b, recipient.id)).ok).toBe(true);
        expect(await readFile(path.join(peer.workspace, "change.txt"), "utf8")).toBe(
          "peer first version",
        );
        expect(await readFile(path.join(source.workspace, "change.txt"), "utf8")).toBe(
          "source live draft",
        );
        expect((await restore(a, later.id)).ok).toBe(true);
        expect(await readFile(path.join(source.workspace, "change.txt"), "utf8")).toBe(
          "source later branch",
        );
        expect(await readFile(path.join(shared, "policy.txt"), "utf8")).toBe(
          "shared changed after both checkpoints",
        );

        expect((await restore(a, first.id)).ok).toBe(true);
        expect(await readFile(path.join(source.workspace, "change.txt"), "utf8")).toBe(
          "source first version",
        );
        expect(await readFile(path.join(shared, "policy.txt"), "utf8")).toBe(
          "shared changed after both checkpoints",
        );
        expect(await readFile(path.join(peer.workspace, "change.txt"), "utf8")).toBe(
          "peer first version",
        );

        await prisma.checkpoint.deleteMany({ where: { botId: a } });
        await rm(path.join(root, "checkpoint-blobs", actor.userId, a), {
          recursive: true,
          force: true,
        });
        await destroyBot(
          {
            prisma,
            sandbox,
            dataDir: root,
            home: new LocalAgentHomeStore(root),
            jobs: { cancel: vi.fn(async () => undefined) } as unknown as JobPublisher,
          },
          await prisma.bot.findUniqueOrThrow({ where: { id: a } }),
          context(),
          { deleteMemories: true },
        );
        await writeFile(
          path.join(peer.workspace, "input.txt"),
          "peer modified after source deletion",
        );
        expect((await restore(b, recipient.id)).ok).toBe(true);
        expect(await readFile(path.join(peer.workspace, "input.txt"), "utf8")).toBe(
          "same private bytes",
        );
        expect(await readFile(path.join(shared, "policy.txt"), "utf8")).toBe(
          "shared changed after both checkpoints",
        );
        expect(
          await prisma.computer.findUnique({ where: { id: source.computer.id } }),
        ).not.toBeNull();
      },
      120_000,
    );

    it("captures four unrelated workspaces concurrently with the standard four-connection pool", async () => {
      const ids = [0, 1, 2, 3].map((index) => `${scope}-parallel-${index}`);
      for (const id of ids) {
        const created = await bot(id, "dedicated");
        await writeFile(path.join(created.workspace, "data.txt"), `data:${id}`);
      }
      const snapshots = await Promise.all(ids.map(save));
      expect(new Set(snapshots.map((snapshot) => snapshot.workspaceKey)).size).toBe(4);
    }, 30_000);

    const gitIn = async (cwd: string, ...args: string[]) =>
      (
        await execute("git", ["-c", "core.hooksPath=/dev/null", ...args], {
          cwd,
          timeout: 5_000,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            LC_ALL: "C",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "Synthetic Fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_NAME: "Synthetic Fixture",
            GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          },
        })
      ).stdout.trimEnd();

    it("restores Git history, staged edits and workbook bytes without checkpointing Git locks", async () => {
      const id = `${scope}-git`;
      const { workspace } = await bot(id);
      const git = (...args: string[]) => gitIn(workspace, ...args);
      const policy = path.join(workspace, "policy.rost");
      const workbook = path.join(workspace, "Draft roster.xlsx");
      const verified = process.env.CHECKPOINT_GIT_WORKBOOK
        ? await readFile(process.env.CHECKPOINT_GIT_WORKBOOK)
        : Buffer.from([0, 17, 128, 254, 255]);
      await writeFile(policy, "baseline policy\n");
      await writeFile(workbook, verified);
      const lockContents = "uncommitted Git index";
      await writeFile(path.join(workspace, "dependency.lock"), lockContents);
      await git("init", "--quiet", "--initial-branch=main", "--template=");
      await git("add", "--", "policy.rost", "Draft roster.xlsx", "dependency.lock");
      await git("commit", "-qm", "Synthetic baseline");
      const mainHead = await git("rev-parse", "HEAD");
      await writeFile(policy, "main staged policy\n");
      await git("add", "--", "policy.rost");

      const lock = path.join(workspace, ".git", "index.lock");
      const prefix = mode === "team" ? `bots/${id}/` : "";
      await writeFile(lock, lockContents);
      let initial: Awaited<ReturnType<typeof save>>;
      try {
        await expect(git("add", "--", "policy.rost")).rejects.toThrow("index.lock");
        initial = await save(id);
        const saved = parseCheckpointFileManifest(initial.fileManifest);
        expect(saved.entries.map((item) => item.path)).not.toContain(`${prefix}.git/index.lock`);
        expect(saved.entries.map((item) => item.path)).toContain(`${prefix}dependency.lock`);
        expect(await readFile(lock, "utf8")).toBe(lockContents);
      } finally {
        await unlink(lock);
      }

      // Reconstruct an older manifest that still carried the lock. It references the same
      // verified blob already saved for the ordinary project lockfile.
      const original = parseCheckpointFileManifest(initial.fileManifest);
      const projectLock = original.entries.find((item) => item.path === `${prefix}dependency.lock`);
      if (projectLock?.type !== "file") throw new Error("Missing project lockfile fixture");
      const legacyEntries = original.entries.flatMap((item) =>
        item.path === `${prefix}.git/index`
          ? [item, { ...projectLock, path: `${prefix}.git/index.lock` }]
          : [item],
      );
      const digest = hash(
        JSON.stringify(
          original.version === 2
            ? { roots: original.roots, entries: legacyEntries }
            : legacyEntries,
        ),
      );
      await prisma.checkpoint.update({
        where: { id: initial.id },
        data: {
          fileManifest: parseCheckpointFileManifest({
            ...original,
            entries: legacyEntries,
            digest,
          }),
        },
      });

      await git("switch", "-qc", "review/follow-up");
      await writeFile(workbook, Buffer.from("changed workbook draft"));
      await git("add", "--", "Draft roster.xlsx");
      await git("commit", "-qm", "Synthetic follow-up");
      const laterHead = await git("rev-parse", "HEAD");
      await writeFile(policy, "follow-up staged policy\n");
      await git("add", "--", "policy.rost");
      await writeFile(path.join(workspace, "private-draft.txt"), "untracked draft");
      const laterStatus = await git("status", "--porcelain=v1");
      await writeFile(lock, lockContents);
      const restored = await restore(id, initial.id);
      if (!restored.ok) {
        const audit = await prisma.rollbackAuditLog.findFirst({
          where: { threadId: threadId(id), status: "failed" },
          orderBy: { createdAt: "desc" },
          select: { details: true },
        });
        throw new Error(`Git checkpoint restore failed: ${JSON.stringify(audit?.details)}`);
      }
      expect(await git("branch", "--show-current")).toBe("main");
      expect(await git("rev-parse", "HEAD")).toBe(mainHead);
      expect(await git("show", ":policy.rost")).toBe("main staged policy");
      expect(await readFile(workbook)).toEqual(verified);
      expect(await readFile(path.join(workspace, "dependency.lock"), "utf8")).toBe(lockContents);
      await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
      await git("add", "--", "policy.rost");
      await git("fsck", "--connectivity-only");

      expect((await restore(id, restored.rescueCheckpointId)).ok).toBe(true);
      expect(await git("branch", "--show-current")).toBe("review/follow-up");
      expect(await git("rev-parse", "HEAD")).toBe(laterHead);
      expect(await git("show", ":policy.rost")).toBe("follow-up staged policy");
      expect(await git("status", "--porcelain=v1")).toBe(laterStatus);
      expect(await readFile(workbook, "utf8")).toBe("changed workbook draft");
      await git("fsck", "--connectivity-only");
    }, 45_000);

    it("refuses a linked Git worktree without changing its history or opening a restore journal", async () => {
      const id = `${scope}-linked-git`;
      const { workspace, computer } = await bot(id);
      await writeFile(path.join(workspace, "draft.txt"), "before Git");
      const initial = await save(id);
      await unlink(path.join(workspace, "draft.txt"));

      const standalone = path.join(root, "standalone-git");
      await mkdir(standalone);
      await gitIn(standalone, "init", "--quiet", "--initial-branch=main", "--template=");
      await writeFile(path.join(standalone, "policy.rost"), "shared original policy\n");
      await gitIn(standalone, "add", "--", "policy.rost");
      await gitIn(standalone, "commit", "-qm", "Synthetic base");
      await gitIn(standalone, "worktree", "add", "--quiet", "-b", "review", workspace);
      const gitFile = path.join(workspace, ".git");
      const pointer = await readFile(gitFile, "utf8");
      expect(pointer).toMatch(/^gitdir: /);
      await writeFile(path.join(workspace, "policy.rost"), "staged linked edit\n");
      await gitIn(workspace, "add", "--", "policy.rost");
      const head = await gitIn(workspace, "rev-parse", "HEAD");
      const status = await service.status(actor, id);
      const audits = await prisma.rollbackAuditLog.count({ where: { threadId: threadId(id) } });

      await expect(save(id)).rejects.toThrow(/standalone Git/i);
      await expect(restore(id, initial.id)).rejects.toThrow(/standalone Git/i);
      expect(await service.status(actor, id)).toEqual(status);
      expect(await prisma.rollbackAuditLog.count({ where: { threadId: threadId(id) } })).toBe(
        audits,
      );
      expect(
        (await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })).maintenanceId,
      ).toBeNull();
      expect(await readFile(gitFile, "utf8")).toBe(pointer);
      expect(await gitIn(workspace, "rev-parse", "HEAD")).toBe(head);
      expect(await gitIn(workspace, "show", ":policy.rost")).toBe("staged linked edit");
      expect(await gitIn(standalone, "status", "--porcelain=v1")).toBe("");

      const original = parseCheckpointFileManifest(initial.fileManifest);
      const entries = original.entries.map((item) =>
        item.path.endsWith("draft.txt")
          ? { ...item, path: item.path.replace(/draft\.txt$/, ".git") }
          : item,
      );
      const digest = hash(
        JSON.stringify(original.version === 2 ? { roots: original.roots, entries } : entries),
      );
      await prisma.checkpoint.update({
        where: { id: initial.id },
        data: { fileManifest: parseCheckpointFileManifest({ ...original, entries, digest }) },
      });
      const discovered = vi.spyOn(files, "assertStandaloneGit");
      try {
        await expect(restore(id, initial.id)).rejects.toThrow(/standalone Git/i);
        expect(discovered).not.toHaveBeenCalled();
        expect(await service.status(actor, id)).toEqual(status);
        expect(await prisma.rollbackAuditLog.count({ where: { threadId: threadId(id) } })).toBe(
          audits,
        );
      } finally {
        discovered.mockRestore();
      }
    }, 30_000);

    it("rebuilds the native conversation after rollback and an intervening Claude turn", async () => {
      const id = `${scope}-native-history`;
      const { workspace } = await bot(id);
      const room = threadId(id);
      const model = path.join(workspace, "solve-smoke");
      const fixture = process.env.CHECKPOINT_NATIVE_ROST_FIXTURE;
      const uploadPath = "inputs/uploads/claude-roster.xlsx";
      const upload = path.join(workspace, uploadPath);
      const originalUpload = fixture ? await readFile(path.join(fixture, "..", uploadPath)) : null;
      if (fixture && originalUpload) {
        await cp(fixture, model, { recursive: true, errorOnExist: true });
        await mkdir(path.dirname(upload), { recursive: true });
        await writeFile(upload, originalUpload);
      } else {
        await mkdir(model);
        await writeFile(path.join(model, "policy.rost"), "synthetic archived input");
      }
      const source = path.join(model, "policy.rost");
      const original = await readFile(source);
      const git = (...args: string[]) => gitIn(workspace, ...args);
      await git("init", "--quiet", "--initial-branch=main", "--template=");
      await git("add", "--", "solve-smoke", ...(fixture ? ["inputs"] : []));
      await git("commit", "-qm", "Verified synthetic roster");
      const gitHead = await git("rev-parse", "HEAD");
      await createThreadMessage(prisma, {
        threadId: room,
        role: "user",
        blocks: [{ kind: "text", text: "BASELINE_ROSTER_RETAINED" }],
      });
      const saved = await save(id);
      const native = new NativeControl(prisma, sandbox);
      const fingerprint = "same-codex-model-and-tools";
      const open = async (modelProvider: string, text: string) => {
        const run = await prisma.$transaction(async (tx) => {
          const fields = await checkpointRunFields(tx, room);
          const task = await tx.task.create({
            data: {
              userId: actor.userId,
              spaceId: actor.spaceId,
              botId: id,
              threadId: room,
              prompt: text,
              status: "running",
            },
          });
          return tx.run.create({
            data: {
              ...fields,
              userId: actor.userId,
              spaceId: actor.spaceId,
              botId: id,
              threadId: room,
              taskId: task.id,
              status: "running",
              trigger: "user",
              modelProvider,
              leaseOwner: "synthetic-native-worker",
              leaseFence: 1,
            },
          });
        });
        await createThreadMessage(prisma, {
          threadId: room,
          role: "user",
          runId: run.id,
          authorUserId: actor.userId,
          blocks: [{ kind: "text", text }],
        });
        return {
          run,
          attempt: { runId: run.id, leaseOwner: "synthetic-native-worker", leaseFence: 1 },
        };
      };
      const finish = async (
        turn: Awaited<ReturnType<typeof open>>,
        label: string,
        nativeReply: boolean,
      ) => {
        if (nativeReply)
          await native.finish(turn.attempt, { completed: true, threadId: label, turnId: label });
        await createThreadMessage(prisma, {
          threadId: room,
          role: "bot",
          runId: turn.run.id,
          botId: id,
          blocks: [{ kind: "text", text: label }],
        });
        await prisma.run.update({ where: { id: turn.run.id }, data: { status: "completed" } });
      };
      const archived = await open("codex-foundry", "ARCHIVED_CHAT_ONLY");
      expect((await native.prepare(archived.attempt, fingerprint)).previous).toBeNull();
      await finish(archived, "archived-codex-thread", true);
      await git("switch", "-qc", "discarded-draft");
      await writeFile(source, "unreviewed draft");
      if (fixture) {
        await writeFile(
          path.join(model, "Synthetic December Draft Roster.xlsx"),
          "unverified bytes",
        );
        await writeFile(upload, "unreviewed upload");
      }
      expect((await restore(id, saved.id)).ok).toBe(true);
      expect(await git("rev-parse", "HEAD")).toBe(gitHead);
      expect(await git("status", "--porcelain=v1")).toBe("");
      expect(await readFile(source)).toEqual(original);
      if (originalUpload) expect(await readFile(upload)).toEqual(originalUpload);
      await expect(
        native.finish(archived.attempt, {
          completed: true,
          threadId: "late-archived-native-thread",
          turnId: "late",
        }),
      ).rejects.toThrow(/checkpoint recovery/i);

      const fresh = await open("codex-foundry", "First turn after restore");
      expect((await native.prepare(fresh.attempt, fingerprint)).previous).toBeNull();
      await finish(fresh, "fresh-codex-thread", true);
      const adjacent = await open("codex-foundry", "Adjacent native turn");
      expect((await native.prepare(adjacent.attempt, fingerprint)).previous?.threadId).toBe(
        "fresh-codex-thread",
      );
      await finish(adjacent, "adjacent-codex-thread", true);
      const claude = await open("claude-code", "INTERVENING_CLAUDE_QUESTION");
      await finish(claude, "INTERVENING_CLAUDE_REPLY", false);
      const back = await open("codex-foundry", "Continue with the restored roster evidence");
      const history = (await loadRunHistoryMessages(prisma, back.run, 100))
        .reverse()
        .map((message) => ({
          role: message.role === "bot" ? "assistant" : "user",
          content: (message.blocks as Array<{ text: string }>)
            .map((block) => block.text)
            .join("\n"),
        }));
      expect(JSON.stringify(history)).toContain("BASELINE_ROSTER_RETAINED");
      expect(JSON.stringify(history)).toContain("INTERVENING_CLAUDE_REPLY");
      expect(JSON.stringify(history)).not.toContain("ARCHIVED_CHAT_ONLY");
      expect((await native.prepare(back.attempt, fingerprint)).previous).toBeNull();
      await finish(back, "rebuilt-codex-thread", true);
      const destination = process.env.CHECKPOINT_NATIVE_REPLAY_DEST;
      if (fixture && destination && mode === "dedicated") {
        await mkdir(path.join(destination, "workspace"), { recursive: true });
        await cp(model, path.join(destination, "workspace", "solve-smoke"), { recursive: true });
        const restoredUpload = path.join(destination, "workspace", uploadPath);
        await mkdir(path.dirname(restoredUpload), { recursive: true });
        await cp(upload, restoredUpload);
        await writeFile(path.join(destination, "history.json"), JSON.stringify(history), {
          mode: 0o600,
        });
      }
    }, 45_000);

    it("fences an in-flight completion and workbook across an interrupted file restore", async () => {
      const id = `${scope}-completion-race`;
      const { workspace, computer } = await bot(id, mode, "roster");
      const report = path.join(workspace, "Roster.xlsx");
      await writeFile(report, "checkpoint workbook");
      const checkpoint = await save(id);
      const outdated = "abandoned workbook bytes";
      await writeFile(report, outdated);

      const observed = gate();
      const release = gate();
      const artifactStored = deferred<string>();
      const pending: Promise<unknown>[] = [];
      const cleanStatus = new Map<string, "running" | "completed">();
      const deadlineUtc = Math.floor(Date.now() / 1000) + 300;
      const calls = { reads: 0 };
      const executeCommand = sandbox.execute.bind(sandbox);
      const sandboxSpy = vi
        .spyOn(sandbox, "execute")
        .mockImplementation(async function* (ref, request, adapterContext) {
          if (adapterContext.traceId !== "rost-job-observe") {
            yield* executeCommand(ref, request, adapterContext);
            return;
          }
          calls.reads++;
          const out = request.argv.at(-2)!;
          const status = cleanStatus.get(out);
          if (out === "pending/job" && status === "completed") {
            observed.resolve();
            await release.promise;
          }
          yield {
            type: "stdout",
            data: JSON.stringify({ status, deadlineUtc, binding: hash(out) }),
          };
          yield { type: "exit", code: 0 };
        });
      const enqueue = vi.fn(async () => undefined);
      const deps = {
        prisma,
        sandbox,
        jobs: { enqueue, cancel: vi.fn(async () => undefined) },
        events: { append: vi.fn(async () => undefined), notify: vi.fn(async () => undefined) },
      } as unknown as Parameters<typeof createRunExecutor>[0];
      const executor = createRunExecutor(deps);
      const due = new Date(Date.now() - 1000);
      const schedule = async (out: string) => {
        cleanStatus.set(out, "running");
        const created = await createScheduleFromTool(deps, {
          ...actor,
          botId: id,
          threadId: threadId(id),
          name: "Synthetic delivery",
          prompt: "Validate the existing synthetic roster",
          rostJobOut: out,
          schedule: { every: 1, unit: "minutes" },
        });
        if (!("routineId" in created) || typeof created.routineId !== "string")
          throw new Error(JSON.stringify(created));
        await prisma.routine.update({
          where: { id: created.routineId },
          data: { nextRunAt: due },
        });
        cleanStatus.set(out, "completed");
        return created.routineId;
      };
      const wake = (routine: string) => executor.wakeRoutine(routine, due.toISOString());
      const artifacts = new LocalArtifactStore(root);
      const put = artifacts.put.bind(artifacts);
      const store = vi.spyOn(artifacts, "put").mockImplementationOnce(async (input, ctx) => {
        const saved = await put(input, ctx);
        artifactStored.resolve(saved.id);
        await release.promise;
        return saved;
      });
      const restoreFiles = files.restore.bind(files);
      const interruption = vi.spyOn(files, "restore").mockImplementationOnce(async (...args) => {
        await restoreFiles(...args);
        throw new Error("Synthetic interruption after file restore");
      });
      const attachment = (runId: string, bytes: string) =>
        attachWorkspaceFileToThread(
          { prisma, artifacts },
          {
            ...actor,
            botId: id,
            runId,
            filePath: "workspace/Roster.xlsx",
            operationId: randomUUID(),
            bytes: Buffer.from(bytes),
            expectedSha256: hash(bytes),
          },
        );
      try {
        const consumed = await schedule("consumed/job");
        await wake(consumed);
        const oldRun = await prisma.run.findFirstOrThrow({ where: { routineId: consumed } });
        await prisma.run.update({ where: { id: oldRun.id }, data: { status: "running" } });
        const inFlight = await schedule("pending/job");
        const oldAttachment = attachment(oldRun.id, outdated);
        const rejectedAttachment = expect(oldAttachment).rejects.toThrow("Run cannot write");
        const oldWake = wake(inFlight);
        pending.push(rejectedAttachment, oldWake);
        const [storageId] = await within(
          Promise.all([artifactStored.promise, observed.promise]),
          10_000,
          "Completion and attachment did not reach their in-flight boundaries",
        );
        expect((await restore(id, checkpoint.id)).ok).toBe(false);
        expect(await readFile(report, "utf8")).toBe("checkpoint workbook");
        expect(await service.status(actor, id)).toMatchObject({ blocked: true });
        expect(
          await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } }),
        ).toMatchObject({ maintenanceId: expect.any(String) });
        const oldQueueCount = enqueue.mock.calls.length;
        release.resolve();
        await Promise.all(pending);
        expect(enqueue.mock.calls).toHaveLength(oldQueueCount);
        await expect(artifacts.get(storageId, { ...context(), botId: id })).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await prisma.artifact.count({ where: { botId: id } })).toBe(0);
        expect(await prisma.run.count({ where: { routineId: inFlight } })).toBe(0);
        expect(await prisma.run.findUniqueOrThrow({ where: { id: oldRun.id } })).toMatchObject({
          status: "cancelled",
        });

        expect((await restore(id, checkpoint.id)).ok).toBe(true);
        expect(await service.status(actor, id)).toMatchObject({ blocked: false });
        const reads = calls.reads;
        await Promise.all([wake(consumed), wake(inFlight)]);
        expect(calls.reads).toBe(reads);
        const current = await schedule("current/job");
        const queueBeforeWake = enqueue.mock.calls.length;
        await Promise.all(Array.from({ length: 4 }, () => wake(current)));
        expect(enqueue.mock.calls).toHaveLength(queueBeforeWake + 1);
        const runs = await prisma.run.findMany({ where: { routineId: current } });
        expect(runs).toHaveLength(1);
        await prisma.run.update({ where: { id: runs[0]!.id }, data: { status: "running" } });
        const published = await attachment(runs[0]!.id, "validated new workbook");
        const row = await prisma.artifact.findUniqueOrThrow({
          where: { id: published.artifactId },
        });
        expect(row.branchId).toBe(runs[0]!.branchId);
        expect(row.hash).toBe(hash("validated new workbook"));
        expect(row.checkpointHidden).toBe(false);
        expect(
          Buffer.from(await artifacts.get(row.storageKey, { ...context(), botId: id })),
        ).toEqual(Buffer.from("validated new workbook"));
        expect(await prisma.usageRecord.count({ where: { botId: id } })).toBe(0);
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
        interruption.mockRestore();
        store.mockRestore();
        sandboxSpy.mockRestore();
      }
    }, 45_000);

    it.skipIf(!process.env.CHECKPOINT_BENCHMARK_SOURCE)(
      "measures a real isolated workspace copy without changing the source",
      async () => {
        const left = `${scope}-bench`;
        const source = await bot(left);
        await cp(process.env.CHECKPOINT_BENCHMARK_SOURCE!, source.workspace, {
          recursive: true,
          dereference: false,
        });
        await writeFile(path.join(source.workspace, ".benchmark-change.txt"), "before");
        await writeFile(path.join(source.workspace, ".benchmark-delete.txt"), "remove");
        const workspace = await usage(source.workspace);
        const beforeFirst = await usage(path.join(root, "checkpoint-blobs"));
        let started = performance.now();
        const first = await save(left);
        const firstMs = performance.now() - started;
        const afterFirst = await usage(path.join(root, "checkpoint-blobs"));
        const firstPool = await usage(path.join(root, "checkpoint-blobs", actor.userId, left));
        await writeFile(path.join(source.workspace, ".benchmark-change.txt"), "after");
        await unlink(path.join(source.workspace, ".benchmark-delete.txt"));
        await writeFile(path.join(source.workspace, ".benchmark-added.txt"), "new");
        started = performance.now();
        await save(left);
        const incrementalMs = performance.now() - started;
        const afterIncremental = await usage(path.join(root, "checkpoint-blobs"));
        const currentPool = await usage(path.join(root, "checkpoint-blobs", actor.userId, left));
        started = performance.now();
        const restored = await restore(left, first.id);
        const restoreMs = performance.now() - started;
        const afterRestore = await usage(path.join(root, "checkpoint-blobs"));
        expect(restored.ok).toBe(true);
        process.stdout.write(
          `CHECKPOINT_WORKSPACE_BENCHMARK ${JSON.stringify({
            mode,
            comparison: "same-bot incremental save",
            workspace,
            firstMs,
            incrementalMs,
            restoreMs,
            beforeFirst,
            firstPool,
            afterFirst,
            afterIncremental,
            afterRestore,
            currentPool,
            addedPhysicalBytes: afterIncremental.physical - afterFirst.physical,
          })}\n`,
        );
      },
      240_000,
    );
  },
);
