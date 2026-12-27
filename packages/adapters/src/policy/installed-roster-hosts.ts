import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { InstalledRosterHost } from "./owned-roster-runtime.js";
import { hex } from "./policy-workflow-input.js";
import { nativeRosterDraftProfile } from "./roster-native-draft.js";

// Provisioned by the host operator, never the bot, a workspace file or a model.
// The runner is a qualified, isolated provider boundary, NOT a sandbox shell.
const directory = "/opt/rakazo/roster-hosts";
const runner = directory + "/execute-owned";
const manifest = directory + "/manifest.json";
const id = z.string().min(1).max(200);
const spec = z.strictObject({
  schema: z.literal("rakazo/installed-roster-hosts/v1"),
  runnerSha256: hex,
  hosts: z
    .array(
      z.strictObject({
        owner: z.strictObject({ spaceId: id, userId: id, botId: id }),
        computerId: id,
        launcherSha256: hex,
        engineSha256: hex,
        admission: z.enum(["enabled", "drain"]),
        draftProfiles: z.array(nativeRosterDraftProfile).min(1),
      }),
    )
    .min(1),
});

function trustedFile(path: string, max: number) {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.uid !== 0 ||
    stat.mode & 0o022 ||
    stat.size > max ||
    (path === runner && !(stat.mode & 0o111))
  )
    throw new Error("Invalid installed roster asset");
  return readFileSync(path);
}

function checkRunner(digest: string) {
  if (
    createHash("sha256")
      .update(trustedFile(runner, 16 * 1024 * 1024))
      .digest("hex") !== digest
  )
    throw new Error("Installed roster runner changed");
}

type Execute = InstalledRosterHost["host"]["executeOwned"];
function isolatedRunner(digest: string, computerId: string): Execute {
  return async function* (command, context) {
    context.signal.throwIfAborted();
    checkRunner(digest);
    const input = JSON.stringify({
      schema: "rakazo/owned-execution/v1",
      computerId,
      operationId: context.operationId,
      command,
    });
    if (Buffer.byteLength(input) > 1024 * 1024) throw new Error("Roster operation too large");
    const child = spawn(runner, [], {
      cwd: directory,
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "ignore"],
      signal: context.signal,
      timeout: command.timeoutMs,
      killSignal: "SIGKILL",
    });
    const reply = await new Promise<string>((resolve, reject) => {
      let bytes = 0;
      const chunks: Buffer[] = [];
      const fail = () => {
        child.kill("SIGKILL");
        reject(new Error("Roster operation not confirmed"));
      };
      child.once("error", fail);
      child.stdin.once("error", fail);
      child.stdout.once("error", fail);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 8192) return fail();
        chunks.push(chunk);
      });
      child.once("close", (code) =>
        code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : fail(),
      );
      child.stdin.end(input);
    });
    yield { type: "stdout", data: reply };
    yield { type: "exit", code: 0 };
  };
}

export function composeRosterHosts(
  raw: unknown,
  verify: (digest: string) => void,
  bind: typeof isolatedRunner,
): InstalledRosterHost[] {
  const parsed = spec.parse(raw);
  verify(parsed.runnerSha256);
  return parsed.hosts.map(
    ({ owner, admission, draftProfiles, computerId, launcherSha256, engineSha256 }) => ({
      owner,
      admission,
      draftProfiles,
      host: {
        computerId,
        launcherSha256,
        engineSha256,
        executeOwned: bind(parsed.runnerSha256, computerId),
      },
    }),
  );
}

export function installedRosterHosts(): InstalledRosterHost[] {
  if (process.platform !== "linux" || !lstatSync(directory, { throwIfNoEntry: false })) return [];
  for (const path of ["/opt", "/opt/rakazo", directory]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || stat.mode & 0o022)
      throw new Error("Insecure roster installation");
  }
  return composeRosterHosts(
    JSON.parse(trustedFile(manifest, 2 * 1024 * 1024).toString("utf8")),
    checkRunner,
    isolatedRunner,
  );
}
