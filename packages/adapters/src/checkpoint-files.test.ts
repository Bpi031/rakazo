import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CheckpointFiles } from "./checkpoints/checkpoint-files.js";

const actor = {
  userId: "owner",
  spaceId: "space",
  email: "test@example.invalid",
  isDeploymentOwner: false,
};
const computer = {
  id: "computer",
  botId: "bot",
  kind: "docker",
  providerRef: "container",
} as const;
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const temporary: string[] = [];
beforeEach(() => vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "0"));
afterEach(async () => {
  await Promise.all(temporary.map((directory) => rm(directory, { recursive: true, force: true })));
  temporary.length = 0;
  vi.unstubAllEnvs();
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "checkpoint-files-"));
  temporary.push(directory);
  const files = new Map<string, Buffer>([
    ["input.xlsx", Buffer.from([0, 1, 2, 255])],
    ["case/policy.rost", Buffer.from("rule A")],
  ]);
  const modes = new Map<string, number>([
    ["input.xlsx", 0o600],
    ["case", 0o750],
    ["case/policy.rost", 0o640],
    ["empty", 0o700],
  ]);
  const directories = new Set(["case", "empty"]);
  const caches = new Map<string, Buffer>();
  const pending = new Map<string, Buffer[]>();
  const stages = new Map<
    string,
    {
      files: Map<string, Buffer>;
      dirs: Set<string>;
      modes: Map<string, number>;
      manifest: Buffer[];
    }
  >();
  const inventory = () =>
    [...directories]
      .map<{ path: string; type: string; mode: number; size?: number; sha256?: string }>(
        (name) => ({ path: name, type: "directory", mode: modes.get(name) ?? 0o700 }),
      )
      .concat(
        [...files].map(([name, bytes]) => ({
          path: name,
          type: "file",
          mode: modes.get(name) ?? 0o600,
          size: bytes.length,
          sha256: hash(bytes),
        })),
      )
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const execute = vi.fn<SandboxProvider["execute"]>(async function* (_computer, request) {
    const input = JSON.parse(Buffer.from(request.argv.at(-1)!, "base64").toString());
    const managed = (name: string) =>
      !input.roots ||
      input.roots.some((root: string) => name === root || name.startsWith(`${root}/`));
    const selectedInventory = () => inventory().filter((item) => managed(item.path));
    const stage = stages.get(input.stage);
    if (input.path && !managed(input.path)) throw new Error("Unmanaged fixture path");
    let value: Record<string, unknown> = {};
    switch (input.operation) {
      case "inventory":
        value = { entries: selectedInventory() };
        break;
      case "read":
        value = {
          data: files
            .get(input.path)!
            .subarray(input.offset, input.offset + 512 * 1024)
            .toString("base64"),
        };
        break;
      case "stage_prepare":
        stages.set(input.stage, {
          files: new Map(),
          dirs: new Set(),
          modes: new Map(),
          manifest: [],
        });
        break;
      case "stage_manifest":
        stage!.manifest.push(Buffer.from(input.data, "base64"));
        break;
      case "stage_publish": {
        const expected = JSON.parse(Buffer.concat(stage!.manifest).toString());
        for (const item of expected) {
          if (
            (item.type === "directory" && !stage!.dirs.has(item.path)) ||
            (item.type === "file" &&
              (!stage!.files.has(item.path) || hash(stage!.files.get(item.path)!) !== item.sha256))
          )
            throw new Error("Restored workspace verification failed");
          stage!.modes.set(item.path, item.mode);
        }
        const preserved = [...directories].filter(
          (name) =>
            managed(name) && [...caches.keys()].some((cache) => cache.startsWith(`${name}/`)),
        );
        for (const name of files.keys()) if (managed(name)) files.delete(name);
        for (const name of directories) if (managed(name)) directories.delete(name);
        for (const name of modes.keys())
          if (managed(name) && !preserved.includes(name)) modes.delete(name);
        for (const name of preserved) directories.add(name);
        for (const name of stage!.dirs) directories.add(name);
        for (const [name, data] of stage!.files) files.set(name, data);
        for (const [name, mode] of stage!.modes) modes.set(name, mode);
        break;
      }
      case "stage_discard":
        stages.delete(input.stage);
        break;
      case "directory":
        stage!.dirs.add(input.path);
        stage!.modes.set(input.path, 0o700);
        break;
      case "begin":
        pending.set(input.path, []);
        break;
      case "write":
        pending.get(input.path)!.push(Buffer.from(input.data, "base64"));
        break;
      case "mode":
        if (pending.has(input.path)) {
          stage!.files.set(input.path, Buffer.concat(pending.get(input.path)!));
          pending.delete(input.path);
        }
        stage!.modes.set(input.path, input.mode);
        break;
      default:
        throw new Error("Unexpected operation");
    }
    yield { type: "stdout", data: JSON.stringify(value) };
    yield { type: "exit", code: 0 };
  });
  const service = new CheckpointFiles({ sandbox: { execute }, dataDir: directory });
  return { directory, service, execute, files, directories, modes, inventory, caches };
}

it("restores binary files, modes and empty directories and removes later files", async () => {
  const state = await fixture();
  const before = state.inventory();
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.files.set("input.xlsx", Buffer.from("wrong"));
  state.files.delete("case/policy.rost");
  state.files.set("wrong.xlsx", Buffer.from("wrong"));
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.inventory()).toEqual(before);
});

it("deduplicates unchanged bytes and keeps scope separate", async () => {
  const state = await fixture();
  const first = await state.service.capture(actor, "bot", computer);
  state.execute.mockClear();
  const second = await state.service.capture(actor, "bot", computer);
  expect(first).toEqual(second);
  const calls = state.execute.mock.calls.map(
    (call) => JSON.parse(Buffer.from(call[1].argv.at(-1)!, "base64").toString()).operation,
  );
  expect(calls).toEqual(["inventory", "inventory"]);
  await state.service.capture({ ...actor, userId: "other-owner" }, "bot", computer);
  await state.service.capture(actor, "other-bot", computer);
  expect(await readdir(path.join(state.directory, "checkpoint-blobs"))).toEqual([
    "other-owner",
    "owner",
  ]);
  expect(
    await readdir(path.join(state.directory, "checkpoint-blobs", "owner", "bot")),
  ).toHaveLength(2);
  expect(
    await readdir(path.join(state.directory, "checkpoint-blobs", "owner", "other-bot")),
  ).toHaveLength(2);
});

it("stores matching content independently for different Bots", async () => {
  const state = await fixture();
  await state.service.capture(actor, "first", computer);
  const second = await state.service.capture(actor, "second", computer);
  const digest = hash(state.files.get("input.xlsx")!);
  const pools = path.join(state.directory, "checkpoint-blobs", "owner");
  const firstBlob = await lstat(path.join(pools, "first", digest));
  const secondBlob = await lstat(path.join(pools, "second", digest));
  expect(secondBlob.ino).not.toBe(firstBlob.ino);
  expect(secondBlob.nlink).toBe(1);
  state.files.clear();
  await state.service.restore(actor, "second", computer, second);
  expect(state.inventory()).toEqual(second.entries);
});

it("rejects checkpoint blobs with hard links before restoring", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  const digest = hash(state.files.get("input.xlsx")!);
  const blob = path.join(state.directory, "checkpoint-blobs", "owner", "bot", digest);
  await link(blob, path.join(state.directory, "legacy-reference"));
  expect((await lstat(blob)).nlink).toBe(2);
  state.files.clear();
  await expect(state.service.restore(actor, "bot", computer, snapshot)).rejects.toThrow(
    "Invalid checkpoint blob",
  );
});

it("captures and restores only a Team bot's directory, preserving shared files", async () => {
  const state = await fixture();
  for (const name of ["bots", "bots/source", "bots/recipient", "shared"])
    state.directories.add(name);
  state.files.set("bots/source/private.json", Buffer.from("source secret"));
  state.files.set("bots/recipient/private.json", Buffer.from("recipient secret"));
  state.files.set("shared/stable.json", Buffer.from("stable shared model\n".repeat(1000)));
  state.files.set("shared/changed.json", Buffer.from("old"));
  state.files.set("shared/deleted.xlsx", Buffer.from("old spreadsheet"));
  const source = await state.service.capture(actor, "source", computer, "team");
  expect(source.version).toBe(2);
  expect(source).toMatchObject({ roots: ["bots/source"] });
  expect(source.entries.map((item) => item.path)).toEqual([
    "bots/source",
    "bots/source/private.json",
  ]);
  state.files.set("shared/changed.json", Buffer.from("current"));
  state.files.delete("shared/deleted.xlsx");
  state.files.set("shared/added.log", Buffer.from("diagnostic"));
  state.execute.mockClear();
  const current = await state.service.capture(actor, "recipient", computer, "team");
  const reads = state.execute.mock.calls
    .map((call) => JSON.parse(Buffer.from(call[1].argv.at(-1)!, "base64").toString()))
    .filter((input) => input.operation === "read")
    .map((input) => input.path)
    .sort();
  expect(reads).toEqual(["bots/recipient/private.json"]);
  const pools = path.join(state.directory, "checkpoint-blobs", "owner");
  expect(await readdir(path.join(pools, "recipient"))).toEqual([hash("recipient secret")]);
  for (const file of await readdir(path.join(pools, "source")))
    await unlink(path.join(pools, "source", file));
  state.files.set("bots/source/private.json", Buffer.from("peer stays current"));
  state.files.set("bots/recipient/failed.log", Buffer.from("failed"));
  state.files.set("shared/stable.json", Buffer.from("failed shared model"));
  await state.service.restore(actor, "recipient", computer, current, "team");
  expect(state.files.get("bots/source/private.json")?.toString()).toBe("peer stays current");
  expect(state.files.get("bots/recipient/private.json")?.toString()).toBe("recipient secret");
  expect(state.files.has("bots/recipient/failed.log")).toBe(false);
  expect(state.files.has("shared/deleted.xlsx")).toBe(false);
  expect(state.files.get("shared/changed.json")?.toString()).toBe("current");
  expect(state.files.get("shared/stable.json")?.toString()).toBe("failed shared model");
  expect(state.files.get("case/policy.rost")?.toString()).toBe("rule A");
});

it("keeps Team bot blob pools independent", async () => {
  const state = await fixture();
  for (const name of ["bots/source", "bots/recipient", "shared"]) state.directories.add(name);
  state.files.set("bots/source/private.json", Buffer.from("matching private bytes"));
  state.files.set("shared/known.json", Buffer.from("shared only"));
  await state.service.capture(actor, "source", computer, "team");
  state.files.set("bots/recipient/private.json", Buffer.from("matching private bytes"));
  state.files.delete("shared/known.json");
  state.files.set("shared/renamed.json", Buffer.from("matching private bytes"));
  state.execute.mockClear();
  await state.service.capture(actor, "recipient", computer, "team");
  const reads = state.execute.mock.calls
    .map((call) => JSON.parse(Buffer.from(call[1].argv.at(-1)!, "base64").toString()))
    .filter((input) => input.operation === "read")
    .map((input) => input.path);
  expect(reads).toContain("bots/recipient/private.json");
  expect(reads).not.toContain("shared/renamed.json");
  const pools = path.join(state.directory, "checkpoint-blobs", "owner");
  expect((await lstat(path.join(pools, "recipient", hash("matching private bytes")))).ino).not.toBe(
    (await lstat(path.join(pools, "source", hash("matching private bytes")))).ino,
  );
  await expect(lstat(path.join(pools, "recipient", hash("shared only")))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("rejects foreign Team roots, unmanaged entries and legacy scope mismatch before restore", async () => {
  const state = await fixture();
  state.directories.add("bots");
  state.directories.add("bots/source");
  const source = await state.service.capture(actor, "source", computer, "team");
  const legacy = await state.service.capture(actor, "source", computer);
  state.execute.mockClear();
  await expect(state.service.restore(actor, "recipient", computer, source, "team")).rejects.toThrow(
    "different workspace scope",
  );
  await expect(state.service.restore(actor, "source", computer, source)).rejects.toThrow(
    "different workspace scope",
  );
  await expect(state.service.restore(actor, "source", computer, legacy, "team")).rejects.toThrow(
    "different workspace scope",
  );
  if (source.version !== 2) throw new Error("Expected Team manifest");
  const roots = ["bots/source", "shared"];
  await expect(
    state.service.restore(
      actor,
      "source",
      computer,
      {
        ...source,
        roots,
        digest: hash(JSON.stringify({ roots, entries: source.entries })),
      },
      "team",
    ),
  ).rejects.toThrow();
  const entries = [{ path: "bots/recipient", type: "directory", mode: 0o700 }];
  await expect(
    state.service.restore(
      actor,
      "source",
      computer,
      { ...source, entries, digest: hash(JSON.stringify({ roots: source.roots, entries })) },
      "team",
    ),
  ).rejects.toThrow("outside the Team workspace");
  expect(state.execute).not.toHaveBeenCalled();
});

it("keeps a user-bot pool bound to its original Space", async () => {
  const state = await fixture();
  await state.service.capture(actor, "bot", computer);
  const binding = path.join(state.directory, "checkpoint-blobs", "owner", ".bot.scope");
  const before = await readFile(binding);
  state.execute.mockClear();
  await expect(
    state.service.capture({ ...actor, spaceId: "other" }, "bot", computer),
  ).rejects.toThrow("different Space");
  expect(await readFile(binding)).toEqual(before);
  expect(state.execute).not.toHaveBeenCalled();
});

it("relocates legacy pools without copying blobs and restores their saved manifest", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  const base = path.join(state.directory, "checkpoint-blobs");
  const pool = path.join(base, "owner", "bot");
  const legacy = path.join(base, hash(JSON.stringify([actor.spaceId, actor.userId, "bot"])));
  const first = snapshot.entries.find((item) => item.type === "file")!;
  if (first.type !== "file") throw new Error("Missing fixture file");
  const before = await lstat(path.join(pool, first.sha256));
  await rename(pool, legacy);
  await unlink(path.join(base, "owner", ".bot.scope"));
  state.files.clear();
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.inventory()).toEqual(snapshot.entries);
  await expect(lstat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  const after = await lstat(path.join(pool, first.sha256));
  expect(after.ino).toBe(before.ino);
  expect(after.size).toBe(before.size);
  expect(after.nlink).toBe(1);
  expect(await readdir(pool)).toHaveLength(2);
});

it("refuses coexisting legacy and new pools without changing either", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  const base = path.join(state.directory, "checkpoint-blobs");
  const pool = path.join(base, "owner", "bot");
  const legacy = path.join(base, hash(JSON.stringify([actor.spaceId, actor.userId, "bot"])));
  await mkdir(legacy);
  const sentinel = hash("legacy-only");
  await writeFile(path.join(legacy, sentinel), "legacy-only");
  const originals = await Promise.all(
    (await readdir(pool)).map((name) => readFile(path.join(pool, name))),
  );
  state.execute.mockClear();
  await expect(state.service.restore(actor, "bot", computer, snapshot)).rejects.toThrow(
    "both exist",
  );
  expect(await readFile(path.join(legacy, sentinel), "utf8")).toBe("legacy-only");
  expect(
    await Promise.all((await readdir(pool)).map((name) => readFile(path.join(pool, name)))),
  ).toEqual(originals);
  expect(state.execute).not.toHaveBeenCalled();
});

it("shares exclusive Space binding safely across concurrent first captures", async () => {
  const state = await fixture();
  const snapshots = await Promise.all([
    state.service.capture(actor, "bot", computer),
    state.service.capture(actor, "bot", computer),
  ]);
  expect(snapshots[0]).toEqual(snapshots[1]);
  expect(
    await readdir(path.join(state.directory, "checkpoint-blobs", "owner", "bot")),
  ).toHaveLength(2);
});

it("handles concurrent operations relocating the same legacy pool", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  const base = path.join(state.directory, "checkpoint-blobs");
  const pool = path.join(base, "owner", "bot");
  const legacy = path.join(base, hash(JSON.stringify([actor.spaceId, actor.userId, "bot"])));
  await rename(pool, legacy);
  await unlink(path.join(base, "owner", ".bot.scope"));
  const captures = await Promise.all([
    state.service.capture(actor, "bot", computer),
    state.service.capture(actor, "bot", computer),
  ]);
  expect(captures).toEqual([snapshot, snapshot]);
  await expect(lstat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(pool)).toHaveLength(2);
});

it.each([
  ["user", "../outside"],
  ["user", "owner/child"],
  ["user", "CON"],
  ["bot", "..\\outside"],
  ["bot", "/absolute"],
  ["bot", ""],
])("rejects an invalid %s storage identity: %s", async (field, value) => {
  const state = await fixture();
  await expect(
    state.service.capture(
      field === "user" ? { ...actor, userId: value } : actor,
      field === "bot" ? value : "bot",
      computer,
    ),
  ).rejects.toThrow("storage identity");
  expect(state.execute).not.toHaveBeenCalled();
});

it.each(["base", "user", "bot", "legacy"])(
  "rejects a symlink at the %s directory",
  async (component) => {
    const state = await fixture();
    const base = path.join(state.directory, "checkpoint-blobs");
    const user = path.join(base, "owner");
    const outside = path.join(state.directory, "outside");
    await mkdir(outside);
    const target =
      component === "base"
        ? base
        : component === "user"
          ? user
          : component === "bot"
            ? path.join(user, "bot")
            : path.join(base, hash(JSON.stringify([actor.spaceId, actor.userId, "bot"])));
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(outside, target, process.platform === "win32" ? "junction" : "dir");
    await expect(state.service.capture(actor, "bot", computer)).rejects.toThrow("blob storage");
    expect(await readdir(outside)).toEqual([]);
    expect(state.execute).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === "win32")("rejects a symlinked Space binding", async () => {
  const state = await fixture();
  const user = path.join(state.directory, "checkpoint-blobs", "owner");
  await mkdir(user, { recursive: true });
  const outside = path.join(state.directory, "outside");
  await writeFile(outside, `${hash(JSON.stringify([actor.spaceId, actor.userId, "bot"]))}\n`);
  await symlink(outside, path.join(user, ".bot.scope"));
  await expect(state.service.capture(actor, "bot", computer)).rejects.toThrow("storage binding");
  expect(state.execute).not.toHaveBeenCalled();
});

it("preserves newly created cache ancestors without treating them as restored business files", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.directories.add("project");
  state.directories.add("project/tooling");
  state.modes.set("project", 0o750);
  state.modes.set("project/tooling", 0o710);
  state.caches.set("project/tooling/node_modules/dependency", Buffer.from("keep cache"));
  state.files.set("project/failed-model.json", Buffer.from("discard failed model"));
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.files.has("project/failed-model.json")).toBe(false);
  expect(state.caches.get("project/tooling/node_modules/dependency")).toEqual(
    Buffer.from("keep cache"),
  );
  expect(state.modes.get("project")).toBe(0o750);
  expect(state.modes.get("project/tooling")).toBe(0o710);
  expect(state.inventory().filter((item) => !item.path.startsWith("project"))).toEqual(
    snapshot.entries,
  );
});

it("does not publish a streamed restore after writing only part of the staged tree", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.directories.add("project");
  state.caches.set("project/node_modules/dependency", Buffer.from("keep cache"));
  const original = state.execute.getMockImplementation()!;
  state.files.set("input.xlsx", Buffer.from("new workbook"));
  const current = state.inventory();
  state.execute.mockImplementation(async function* (computer, request, context) {
    const input = JSON.parse(Buffer.from(request.argv.at(-1)!, "base64").toString());
    if (input.operation === "write") throw new Error("Staged transfer interrupted");
    yield* original(computer, request, context);
  });
  await expect(state.service.restore(actor, "bot", computer, snapshot)).rejects.toThrow(
    "Staged transfer interrupted",
  );
  expect(state.inventory()).toEqual(current);
});

it.skipIf(process.platform === "win32")(
  "streams verified files through the real sandbox helper before publication",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-streaming-"));
    temporary.push(dataDir);
    const workspace = path.join(dataDir, "workspace");
    const workbook = path.join(workspace, "input.xlsx");
    await mkdir(workspace);
    const bytes = Buffer.alloc(120_000, 203);
    await writeFile(workbook, bytes);
    await mkdir(path.join(workspace, ".git"));
    await writeFile(path.join(workspace, ".git", "index"), "saved staging metadata");
    const lock = path.join(workspace, ".git", "index.lock");
    await writeFile(lock, "transient Git lock");
    const execute = vi.fn<SandboxProvider["execute"]>(async function* (_computer, request) {
      const helper = request.argv[3]!.replace(
        "ROOT = '/home/rakazo/workspace'",
        `ROOT = ${JSON.stringify(workspace)}`,
      );
      const process = spawnSync("python3", ["-I", "-c", helper, request.argv[4]!], {
        encoding: "utf8",
      });
      if (process.error) throw process.error;
      yield { type: "stdout", data: process.stdout };
      yield { type: "exit", code: process.status ?? 1 };
    });
    const service = new CheckpointFiles({ sandbox: { execute }, dataDir });
    const snapshot = await service.capture(actor, "bot", computer);
    expect(snapshot.entries.map((entry) => entry.path)).not.toContain(".git/index.lock");
    expect(await readFile(lock, "utf8")).toBe("transient Git lock");
    await writeFile(workbook, "changed");
    await service.restore(actor, "bot", computer, snapshot, "dedicated", 5);
    expect(await readFile(workbook)).toEqual(bytes);
    expect(await readFile(path.join(workspace, ".git", "index"), "utf8")).toBe(
      "saved staging metadata",
    );
    await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(path.join(workspace, "linked"));
    await writeFile(path.join(workspace, "linked", ".git"), "gitdir: ../separate-metadata\n");
    await expect(service.assertStandaloneGit(actor, "bot", computer, "dedicated")).rejects.toThrow(
      /standalone Git/i,
    );
    await expect(service.capture(actor, "bot", computer)).rejects.toThrow(/standalone Git/i);
  },
);

it.skipIf(process.platform === "win32")(
  "replaces a read-only live tree atomically and refuses an older publication",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-readonly-"));
    temporary.push(dataDir);
    const workspace = path.join(dataDir, "homes", "bot", "workspace");
    const folder = path.join(workspace, "z-reviewed");
    const workbook = path.join(workspace, "a-validated.xlsx");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "policy.rost"), "reviewed policy");
    await writeFile(workbook, "original workbook");
    await chmod(folder, 0o555);
    vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "1");
    const service = new CheckpointFiles({
      sandbox: { execute: vi.fn<SandboxProvider["execute"]>() },
      dataDir,
    });
    try {
      const original = await service.capture(actor, "bot", computer);
      await writeFile(workbook, "current workbook");
      const rescue = await service.capture(actor, "bot", computer);
      await service.restore(actor, "bot", computer, original, "dedicated", 3);
      expect(await readFile(workbook, "utf8")).toBe("original workbook");
      expect((await lstat(folder)).mode & 0o777).toBe(0o555);
      await expect(service.restore(actor, "bot", computer, rescue, "dedicated", 2)).rejects.toThrow(
        "newer checkpoint restore",
      );
      expect(await readFile(workbook, "utf8")).toBe("original workbook");
      await service.restore(actor, "bot", computer, rescue, "dedicated", 4);
      expect(await readFile(workbook, "utf8")).toBe("current workbook");
    } finally {
      await chmod(folder, 0o755);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "leaves the old tree untouched when excluded data conflicts with staged files",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-cache-conflict-"));
    temporary.push(dataDir);
    const workspace = path.join(dataDir, "homes", "bot", "workspace");
    const location = path.join(workspace, "node_modules");
    const workbook = path.join(workspace, "a-current.xlsx");
    await mkdir(workspace, { recursive: true });
    await writeFile(location, "previously a regular workspace file");
    vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "1");
    const service = new CheckpointFiles({
      sandbox: { execute: vi.fn<SandboxProvider["execute"]>() },
      dataDir,
    });
    const original = await service.capture(actor, "bot", computer);
    await unlink(location);
    await mkdir(location);
    await writeFile(path.join(location, "dependency"), "excluded data");
    await writeFile(workbook, "current workbook");
    await expect(service.restore(actor, "bot", computer, original)).rejects.toThrow(
      "conflicts with an excluded",
    );
    expect(await readFile(workbook, "utf8")).toBe("current workbook");
    expect(await readFile(path.join(location, "dependency"), "utf8")).toBe("excluded data");
  },
);

it("captures identical files once and restores every path", async () => {
  const state = await fixture();
  state.files.set("copy-a.txt", Buffer.from("same content"));
  state.files.set("copy-b.txt", Buffer.from("same content"));
  const snapshot = await state.service.capture(actor, "bot", computer);
  const reads = state.execute.mock.calls
    .map((call) => JSON.parse(Buffer.from(call[1].argv.at(-1)!, "base64").toString()))
    .filter((input) => input.operation === "read" && input.path.startsWith("copy-"));
  expect(reads).toHaveLength(1);
  state.files.clear();
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.files.get("copy-a.txt")).toEqual(Buffer.from("same content"));
  expect(state.files.get("copy-b.txt")).toEqual(Buffer.from("same content"));
});

it("verifies every blob before clearing the active workspace", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  const file = snapshot.entries.find((item) => item.type === "file")!;
  if (file.type !== "file") throw new Error("Missing fixture file");
  const blob = path.join(state.directory, "checkpoint-blobs", "owner", "bot", file.sha256);
  await writeFile(blob, Buffer.alloc((await readFile(blob)).length, 42));
  state.execute.mockClear();
  const before = state.inventory();
  await expect(state.service.restore(actor, "bot", computer, snapshot)).rejects.toThrow(
    "integrity",
  );
  expect(state.execute).not.toHaveBeenCalled();
  expect(state.inventory()).toEqual(before);
});

it("rejects traversal and missing parent manifests before executing the helper", async () => {
  const state = await fixture();
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.execute.mockClear();
  const entries = [{ path: "../outside", type: "directory", mode: 0o700 }];
  await expect(
    state.service.restore(actor, "bot", computer, {
      ...snapshot,
      entries,
      digest: hash(JSON.stringify(entries)),
    }),
  ).rejects.toThrow();
  const missing = [{ path: "missing/child", type: "directory", mode: 0o700 }];
  await expect(
    state.service.restore(actor, "bot", computer, {
      ...snapshot,
      entries: missing,
      digest: hash(JSON.stringify(missing)),
    }),
  ).rejects.toThrow("parent");
  expect(state.execute).not.toHaveBeenCalled();
});

it("rejects source changes between inventory and capture", async () => {
  const state = await fixture();
  const original = state.execute.getMockImplementation()!;
  let calls = 0;
  state.execute.mockImplementation(async function* (computer, request, context) {
    calls++;
    if (calls === 2) state.files.set("case/policy.rost", Buffer.from("changed"));
    yield* original(computer, request, context);
  });
  await expect(state.service.capture(actor, "bot", computer)).rejects.toThrow("changed");
});

it("transfers files beyond one argument-sized chunk without truncation", async () => {
  const state = await fixture();
  const bytes = Buffer.alloc(150000, 57);
  state.files.set("large.xlsx", bytes);
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.files.clear();
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.files.get("large.xlsx")).toEqual(bytes);
  expect(state.execute.mock.calls.every((call) => call[1].argv.at(-1)!.length < 110000)).toBe(true);
});

it("compresses text and preserves already-compressed formats", async () => {
  const state = await fixture();
  const text = Buffer.from("rost model rows and rules\n".repeat(20000));
  state.files.set("model.json", text);
  state.files.set("spreadsheet.xlsm", Buffer.from("spreadsheet archive"));
  const snapshot = await state.service.capture(actor, "bot", computer);
  const folder = path.join(state.directory, "checkpoint-blobs", "owner", "bot");
  const compressed = await readFile(path.join(folder, hash(text)));
  expect(compressed.subarray(0, 6).toString("binary")).toBe("RKCZ1\0");
  expect(compressed.length).toBeLessThan(text.length / 5);
  expect(await readFile(path.join(folder, hash("spreadsheet archive")))).toEqual(
    Buffer.from("spreadsheet archive"),
  );
  state.files.clear();
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.files.get("model.json")).toEqual(text);
});

it("reads legacy uncompressed blobs including raw magic prefix", async () => {
  const state = await fixture();
  const original = Buffer.from("RKCZ1\0legacy data");
  state.files.set("legacy.xlsx", original);
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.files.clear();
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(state.files.get("legacy.xlsx")).toEqual(original);
});

it("captures and restores a file above the previous 64 MiB limit", async () => {
  const state = await fixture();
  const bytes = Buffer.alloc(65 * 1024 * 1024, 97);
  state.files.set("model.json", bytes);
  const snapshot = await state.service.capture(actor, "bot", computer);
  state.files.clear();
  await state.service.restore(actor, "bot", computer, snapshot);
  expect(hash(state.files.get("model.json")!)).toBe(hash(bytes));
}, 60000);

it("accepts more than 2000 manifest entries", async () => {
  const state = await fixture();
  for (let i = 0; i < 2100; i++) state.directories.add(`folder-${i}`);
  const snapshot = await state.service.capture(actor, "bot", computer);
  expect(snapshot.entries.length).toBeGreaterThan(2000);
});

it("accepts a manifest above the previous 256 MiB total limit", async () => {
  const state = await fixture();
  const entries = Array.from({ length: 5 }, (_, i) => ({
    path: `file-${i}.json`,
    type: "file" as const,
    mode: 0o600,
    size: 65 * 1024 * 1024,
    sha256: "a".repeat(64),
  }));
  await expect(
    state.service.restore(actor, "bot", computer, {
      version: 1,
      entries,
      digest: hash(JSON.stringify(entries)),
    }),
  ).rejects.toThrow(/ENOENT/);
  expect(state.execute).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
  "uses direct Docker storage to capture and restore without sandbox processes",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-direct-"));
    temporary.push(dataDir);
    const workspace = path.join(dataDir, "homes", "bot", "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "model.json"), "rules\n".repeat(10000));
    const execute = vi.fn();
    const service = new CheckpointFiles({ sandbox: { execute }, dataDir });
    const prior = process.env.CHECKPOINT_DIRECT_DOCKER;
    process.env.CHECKPOINT_DIRECT_DOCKER = "1";
    try {
      const first = await service.capture(actor, "bot", computer);
      const cache = path.join(workspace, "project", "tooling", "node_modules", "dependency");
      await mkdir(path.dirname(cache), { recursive: true });
      await writeFile(cache, "keep cache");
      await writeFile(path.join(workspace, "model.json"), "changed");
      await service.restore(actor, "bot", computer, first);
      expect(await readFile(path.join(workspace, "model.json"), "utf8")).toBe(
        "rules\n".repeat(10000),
      );
      expect(await readFile(cache, "utf8")).toBe("keep cache");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.CHECKPOINT_DIRECT_DOCKER;
      else process.env.CHECKPOINT_DIRECT_DOCKER = prior;
    }
  },
);

it.skipIf(process.platform === "win32")(
  "captures only own Team root directly and preserves shared files, peers and caches on restore",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-team-direct-"));
    temporary.push(dataDir);
    const home = path.join(dataDir, "homes", "bot");
    for (const directory of ["bots/source", "bots/recipient", "shared", ".codex"])
      await mkdir(path.join(home, directory), { recursive: true, mode: 0o750 });
    await writeFile(path.join(home, "bots/source/private.json"), "source private");
    await writeFile(path.join(home, "bots/recipient/private.json"), "recipient private");
    await writeFile(path.join(home, "shared/model.json"), "stable shared model\n".repeat(10000));
    await writeFile(path.join(home, ".codex/auth.json"), "home credential");
    const service = new CheckpointFiles({
      sandbox: { execute: vi.fn<SandboxProvider["execute"]>() },
      dataDir,
    });
    vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "1");
    await service.capture(actor, "source", computer, "team");
    const recipient = await service.capture(actor, "recipient", computer, "team");
    expect(recipient.entries.map((item) => item.path)).toEqual([
      "bots/recipient",
      "bots/recipient/private.json",
    ]);
    const blob = hash("stable shared model\n".repeat(10000));
    const pools = path.join(dataDir, "checkpoint-blobs", "owner");
    await expect(lstat(path.join(pools, "recipient", blob))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(path.join(pools, "source", blob))).rejects.toMatchObject({ code: "ENOENT" });
    const peerMode = (await lstat(path.join(home, "bots/source"))).mode;
    const cache = path.join(home, "bots/recipient/new/node_modules/cache");
    await mkdir(path.dirname(cache), { recursive: true });
    await writeFile(cache, "preserved cache");
    await writeFile(path.join(home, "bots/recipient/failed.log"), "failed output");
    await writeFile(path.join(home, "shared/model.json"), "failed shared model");
    await writeFile(path.join(home, "bots/source/private.json"), "current peer");
    await service.restore(actor, "recipient", computer, recipient, "team");
    expect(await readFile(cache, "utf8")).toBe("preserved cache");
    expect(await readFile(path.join(home, "bots/source/private.json"), "utf8")).toBe(
      "current peer",
    );
    expect((await lstat(path.join(home, "bots/source"))).mode).toBe(peerMode);
    expect(await readFile(path.join(home, ".codex/auth.json"), "utf8")).toBe("home credential");
    expect(await readFile(path.join(home, "shared/model.json"), "utf8")).toBe(
      "failed shared model",
    );
    await expect(lstat(path.join(home, "bots/recipient/failed.log"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "restores missing Team roots accurately and refuses managed root or container symlinks",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-team-missing-"));
    temporary.push(dataDir);
    const home = path.join(dataDir, "homes", "bot");
    await mkdir(home, { recursive: true });
    const service = new CheckpointFiles({
      sandbox: { execute: vi.fn<SandboxProvider["execute"]>() },
      dataDir,
    });
    vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "1");
    const empty = await service.capture(actor, "recipient", computer, "team");
    expect(empty.entries).toEqual([]);
    await mkdir(path.join(home, "bots/recipient"), { recursive: true });
    await mkdir(path.join(home, "shared"));
    await writeFile(path.join(home, "bots/recipient/later.json"), "later");
    await service.restore(actor, "recipient", computer, empty, "team");
    await expect(lstat(path.join(home, "bots/recipient"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await lstat(path.join(home, "shared"))).isDirectory()).toBe(true);
    await rm(path.join(home, "shared"), { recursive: true });
    const outside = path.join(dataDir, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(home, "shared"));
    await expect(service.capture(actor, "recipient", computer, "team")).resolves.toMatchObject({
      entries: [],
    });
    await service.restore(actor, "recipient", computer, empty, "team");
    expect((await lstat(path.join(home, "shared"))).isSymbolicLink()).toBe(true);
    await unlink(path.join(home, "shared"));
    await rm(path.join(home, "bots"), { recursive: true });
    await symlink(outside, path.join(home, "bots"));
    await expect(service.capture(actor, "recipient", computer, "team")).rejects.toThrow();
    await expect(service.restore(actor, "recipient", computer, empty, "team")).rejects.toThrow();
  },
);

it.skipIf(process.platform === "win32")(
  "deduplicates direct saves within a Bot and keeps workspace hardlinks forbidden",
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "checkpoint-direct-dedup-"));
    temporary.push(dataDir);
    const workspace = path.join(dataDir, "homes", "bot", "workspace");
    const pool = path.join(dataDir, "checkpoint-blobs", "owner", "bot");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "stable.json"), "stable model rows\n".repeat(100000));
    await writeFile(path.join(workspace, "changed.json"), "old model");
    const execute = vi.fn();
    const service = new CheckpointFiles({ sandbox: { execute }, dataDir });
    vi.stubEnv("CHECKPOINT_DIRECT_DOCKER", "1");
    const initial = await service.capture(actor, "bot", computer);
    const stable = hash("stable model rows\n".repeat(100000));
    const original = await lstat(path.join(pool, stable));
    await writeFile(path.join(workspace, "changed.json"), "current model");
    const current = await service.capture(actor, "bot", computer);
    expect((await lstat(path.join(pool, stable))).ino).toBe(original.ino);
    expect(await readdir(pool)).toHaveLength(3);
    await service.restore(actor, "bot", computer, initial);
    expect(await readFile(path.join(workspace, "changed.json"), "utf8")).toBe("old model");
    await service.restore(actor, "bot", computer, current);
    expect(await readFile(path.join(workspace, "changed.json"), "utf8")).toBe("current model");
    expect(execute).not.toHaveBeenCalled();
    await link(path.join(workspace, "stable.json"), path.join(workspace, "workspace-alias.json"));
    await expect(service.capture(actor, "bot", computer)).rejects.toThrow("without hard links");
  },
);
