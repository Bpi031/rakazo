import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { entryBefore, forgetSessionFiles } from "./sessions.js";

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "rakazo-claude-session-fixture-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
});

async function transcript(project: string, id = randomUUID()) {
  const folder = join(configDir, "projects", project);
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${id}.jsonl`);
  await writeFile(
    path,
    [
      JSON.stringify({ type: "user", uuid: "prompt", sessionId: id }),
      JSON.stringify({ type: "assistant", uuid: "reply", parentUuid: "prompt", sessionId: id }),
      "",
    ].join("\n"),
  );
  return { folder, path, session: { configDir, cwd: configDir, id } };
}

it("retains unrelated files but removes the exact retired session", async () => {
  const { folder, path, session } = await transcript("working-project");
  const oldArchive = join(folder, "manual-archive");
  const oldSession = join(folder, `${randomUUID()}.jsonl`);
  await mkdir(oldArchive);
  await writeFile(join(oldArchive, "keep.txt"), "archive");
  await writeFile(oldSession, "unrelated transcript");
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  await utimes(oldArchive, old, old);
  await utimes(oldSession, old, old);
  const ownedDirectory = join(folder, session.id);
  await mkdir(ownedDirectory);
  await writeFile(join(ownedDirectory, "tool.log"), "owned");

  expect(await entryBefore(session, "reply", "prompt")).toBe("prompt");
  await expect(readFile(join(oldArchive, "keep.txt"), "utf8")).resolves.toBe("archive");
  await expect(readFile(oldSession, "utf8")).resolves.toBe("unrelated transcript");
  await forgetSessionFiles(session);
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(ownedDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("resolves the exact live session when the previous project location is stale", async () => {
  const old = await transcript("old-project");
  expect(await entryBefore(old.session, "reply", "prompt")).toBe("prompt");
  const current = await transcript("current-project");

  expect(await entryBefore(current.session, "reply", "prompt")).toBe("prompt");
});

it("does not read or delete either transcript when the session id is ambiguous", async () => {
  const original = await transcript("working-project");
  const other = await transcript("another-project", original.session.id);

  expect(await entryBefore(original.session, "reply", "prompt")).toBeUndefined();
  await forgetSessionFiles(original.session);
  await expect(readFile(original.path, "utf8")).resolves.toContain('"uuid":"reply"');
  await expect(readFile(other.path, "utf8")).resolves.toContain('"uuid":"reply"');
});

it.skipIf(process.platform === "win32")(
  "does not follow a symlink as a session transcript",
  async () => {
    const { path, session } = await transcript("working-project");
    const copied = join(configDir, "saved-copy.jsonl");
    const content = await readFile(path);
    await writeFile(copied, content);
    await rm(path);
    await symlink(copied, path);

    expect(await entryBefore(session, "reply", "prompt")).toBeUndefined();
    await forgetSessionFiles(session);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readFile(copied)).toEqual(content);
  },
);
