import { createHash } from "node:crypto";
import { constants, mkdirSync, symlinkSync } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { bestEffort } from "@rakazo/logging";
import { privateFolder } from "../../../cli-models/cli-process.js";

/**
 * The CLI adds its own reminders (the date, its token budget) to the newest message of each
 * request and keeps them only in its saved session. Replaying Rakazo's transcript drops them, so
 * every step's prompt would differ from the step before and nothing past the system prompt would
 * be read from the prompt cache. Each step therefore continues the CLI's own session from where
 * the previous step left it, and sends only the reply and what came after it. The session is
 * continued from just before the reply: after a tool call the CLI saves its own refusal to run
 * it (one per call, between the calls), and none of that may stay in the conversation.
 *
 * A session lives on this machine and in this process's memory: a step that finds none here (a
 * restart, another process, an edited transcript) replays the whole transcript as a new session.
 */
export interface SavedSession {
  id: string;
  /** The CLI's id for its last entry before the reply; the reply and the rest are sent again. */
  resumeAt: string;
  replyId: string;
  promptId: string;
  /** The CLI's config dir and working folder, which decide where its session files live. */
  configDir: string;
  cwd: string;
  savedAt: number;
}

/** Kept a little past the prompt cache's longest lifetime, after which a resume saves nothing. */
const SESSION_IDLE_MS = 70 * 60_000;
const MAX_SESSIONS = 100;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/** Keyed by a hash of the host conversation, CLI project, prompt and transcript. */
const sessions = new Map<string, SavedSession>();

/** A running hash of the frames a session holds, starting from what the prompt is built from. */
export function transcriptHashes(seed: unknown, messages: unknown[]): string[] {
  let hash = createHash("sha256").update(JSON.stringify(seed)).digest("hex");
  return messages.map((message) => {
    hash = createHash("sha256").update(hash).update(JSON.stringify(message)).digest("hex");
    return hash;
  });
}

/**
 * The session whose reply is latest in this transcript, removed so only one step uses it. `held`
 * is the number of frames before that reply, which the session already holds.
 */
export function takeSession(
  hashes: string[],
  isReply: (index: number) => boolean,
): { session: SavedSession; held: number; key: string } | undefined {
  // The last frame is the one to answer, so a session's reply comes before it.
  for (let index = hashes.length - 2; index >= 0; index -= 1) {
    if (!isReply(index)) continue;
    const key = hashes[index]!;
    const session = sessions.get(key);
    if (!session) continue;
    sessions.delete(key);
    if (Date.now() - session.savedAt > SESSION_IDLE_MS) {
      void forgetSessionFiles(session);
      continue;
    }
    return { session, held: index, key };
  }
  return undefined;
}

export function saveSession(hash: string, session: SavedSession): void {
  const replaced = sessions.get(hash);
  if (replaced && replaced.id !== session.id) void forgetSessionFiles(replaced);
  sessions.delete(hash);
  sessions.set(hash, session);
  const now = Date.now();
  for (const [key, entry] of sessions) {
    if (sessions.size <= MAX_SESSIONS && now - entry.savedAt <= SESSION_IDLE_MS) break;
    sessions.delete(key);
    void forgetSessionFiles(entry);
  }
}

/** The CLI keeps a session's transcript in `<config dir>/projects/<folder named for its cwd>/`. */
async function findProjectFolder(session: { id: string; configDir: string }) {
  const projects = join(session.configDir, "projects");
  const entries = await readdir(projects, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  let found: string | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = join(projects, entry.name);
    const info = await lstat(join(folder, `${session.id}.jsonl`)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) continue;
    // A project can move or contain a local copy. Do not pick one of two matches.
    if (found || !info.isFile()) return undefined;
    found = folder;
  }
  return found;
}

type SessionPlace = Pick<SavedSession, "id" | "configDir">;

/** The saved resume point, only if the root reply descends from the live prompt. */
export async function entryBefore(session: SessionPlace, entry: string, prompt: string) {
  const folder = await findProjectFolder(session);
  if (!folder) return undefined;
  const file = await open(
    join(folder, `${session.id}.jsonl`),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) return undefined;
    bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length; ) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return undefined;
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  // A trailing record may still be in flight. Only inspect complete JSONL rows.
  const end = bytes.lastIndexOf(10);
  if (end < 0) return undefined;
  const records = new Map<
    string,
    { row: number; type: unknown; parent: unknown; session: unknown } | null
  >();
  try {
    const lines = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes.subarray(0, end))
      .split("\n");
    for (const [row, line] of lines.entries()) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as Record<string, unknown> | null;
      if (typeof record?.uuid !== "string") continue;
      records.set(
        record.uuid,
        records.has(record.uuid)
          ? null
          : { row, type: record.type, parent: record.parentUuid, session: record.sessionId },
      );
    }
  } catch {
    // JSON parsing errors can include the transcript contents.
    return undefined;
  }
  const reply = records.get(entry);
  if (
    reply?.type !== "assistant" ||
    reply.session !== session.id ||
    typeof reply.parent !== "string"
  )
    return undefined;
  const anchor = reply.parent;
  let previous = reply;
  let id: unknown = anchor;
  // Claude may insert an attachment (e.g. its prompt snapshot) after the user frame.
  while (typeof id === "string") {
    const record = records.get(id);
    if (!record || record.row >= previous.row || record.session !== session.id) return undefined;
    if (id === prompt) return record.type === "user" ? anchor : undefined;
    if (record.type !== "attachment") return undefined;
    previous = record;
    id = record.parent;
  }
  return undefined;
}

/** Removes only the exact session Rakazo started, never other contents of a CLI project. */
export function forgetSessionFiles(session: SessionPlace) {
  return bestEffort(
    "Remove a finished Claude Code session",
    (async () => {
      const folder = await findProjectFolder(session);
      if (!folder) return;
      await rm(join(folder, `${session.id}.jsonl`), { force: true });
      await rm(join(folder, session.id), { recursive: true, force: true });
    })(),
  );
}

/** The CLI names its working folder in the first message, so every turn uses the same empty one. */
export const workingFolder = privateFolder("rakazo-claude-code", true);

const tokenSessionsFolder = privateFolder("rakazo-claude-code-sessions", false);

/**
 * With the setup token the CLI gets a new, empty config dir for each turn, so nothing it stores
 * (such as the account's profile) reaches a later turn. Only its `projects` folder, where it saves
 * sessions, is linked to one that lasts. Returns the new config dir and that lasting folder's
 * parent, which is where Rakazo finds the sessions.
 */
export function tokenConfigFolder(parent: string): { configDir: string; sessionsDir: string } {
  const sessionsDir = tokenSessionsFolder();
  const projects = join(sessionsDir, "projects");
  mkdirSync(projects, { recursive: true, mode: 0o700 });
  const configDir = join(parent, "config");
  mkdirSync(configDir, { mode: 0o700 });
  symlinkSync(projects, join(configDir, "projects"), "junction");
  return { configDir, sessionsDir };
}

/** Where the CLI keeps its sign-in and sessions unless CLAUDE_CONFIG_DIR says otherwise. */
const CLI_HOME_FOLDER = ".claude";

/**
 * The config dir the CLI started with this environment and working folder uses. Only its
 * sessions are touched.
 */
export function cliConfigDir(childEnv: Record<string, string>, cwd: string): string {
  const home = childEnv.HOME ?? childEnv.USERPROFILE ?? "";
  return resolve(cwd, childEnv.CLAUDE_CONFIG_DIR ?? join(home, CLI_HOME_FOLDER));
}
