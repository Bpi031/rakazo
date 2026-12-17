import type { SandboxProvider } from "@rakazo/adapter-kit";
import { rosterOwnedRunSeconds } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { z } from "zod";
import { readManagedRuntimeAsset } from "../storage/managed-runtime-assets.js";
import { cwd, hex, relative } from "./policy-workflow-input.js";
import type { BoundLaunch, LaunchIntent, RosterRerunLauncher } from "./roster-launch.js";
import { readNativeRosterRequest } from "./roster-launch.js";

type Execute = SandboxProvider["execute"];

/** Supplied by installed host composition only, after proving that agent commands
 * cannot start competing work or modify the installed binaries or owned registry.
 * An ordinary sandbox execute function is not evidence of that qualification.
 */
export type QualifiedRosterHost = {
  computerId: string;
  launcherSha256: string;
  engineSha256: string;
  executeOwned(
    command: Parameters<Execute>[1],
    context: Parameters<Execute>[2],
  ): ReturnType<Execute>;
};

const dataPin = z.object({ path: relative, sha256: hex });
const snapshot = z.object({
  policy: relative,
  workingDirectory: cwd,
  sourceSha256: hex,
  compilerSha256: hex,
  cnlAssurance: z.literal("structured_complete"),
  cnlSha256: hex,
  inputs: z.array(dataPin.extend({ kind: z.literal("rule_presentation").optional() })).max(65),
  dependencies: z.array(dataPin.extend({ kind: z.string().min(1).max(80) })).max(130),
});
const receipt = z.strictObject({
  binding: hex,
  out: z.string(),
  reviewDigest: hex,
  reservedSeconds: rosterOwnedRunSeconds,
  status: z.enum(["running", "terminal"]),
});
const ready = z.strictObject({ ready: z.literal(true) });

export function nativeRosterLauncher(
  prisma: PrismaClient,
  host: QualifiedRosterHost,
): RosterRerunLauncher & {
  observe(request: LaunchIntent): Promise<z.infer<typeof receipt> | undefined>;
  observeTerminal(request: LaunchIntent): Promise<z.infer<typeof receipt> | undefined>;
} {
  const launcherSha256 = hex.parse(host.launcherSha256);
  const engineSha256 = hex.parse(host.engineSha256);
  const computerId = z.string().min(1).parse(host.computerId);
  const encoded = (raw: string) => Buffer.from(raw, "utf8").toString("base64");

  async function operation(
    action: "attest" | "start" | "observe" | "observe_terminal",
    request: BoundLaunch | LaunchIntent,
  ) {
    if (
      request.scope.computerId !== computerId ||
      !rosterOwnedRunSeconds.safeParse(request.seconds).success
    )
      throw new Error("The owned Rost runtime does not match this request.");
    const admission = await readNativeRosterRequest(prisma, request, action);
    const terminal = action === "observe_terminal";
    if (terminal && admission !== true) throw new Error("The terminal job is no longer owned.");
    const expected = terminal ? undefined : snapshot.parse(admission);
    if (expected && expected.compilerSha256 !== launcherSha256)
      throw new Error("The reviewed compiler no longer matches the qualified runtime.");
    const payload = JSON.stringify({
      operation: action,
      id: request.id,
      out: request.out,
      reviewDigest: request.reviewDigest,
      seconds: request.seconds,
      caseMonth: request.caseMonth,
      launcherSha256,
      engineSha256,
      expected,
    });
    if (Buffer.byteLength(payload) > 64 * 1024)
      throw new Error("Owned review pins exceed the finite runtime limit.");
    let output = "";
    let exit: number | undefined;
    for await (const event of host.executeOwned(
      {
        argv: [
          "/opt/office-python/bin/python3",
          "-I",
          "-c",
          readManagedRuntimeAsset("policy-roster-native.py"),
          encoded(payload),
          encoded(readManagedRuntimeAsset("policy-priority-helper.py")),
          encoded(readManagedRuntimeAsset("rost-job-observer.py")),
        ],
        cwd: "/home/rakazo",
        timeoutMs: 105_000,
        unsetEnv: [
          "PYTHONPATH",
          "PYTHONHOME",
          "LD_PRELOAD",
          "ROST_INTERNAL_NATIVE_REVIEW_EXPECTATION",
        ],
      },
      {
        spaceId: request.scope.spaceId,
        userId: request.scope.userId,
        botId: request.scope.botId,
        traceId: "owned-roster:" + request.id,
        operationId: action + ":" + request.id,
        signal: AbortSignal.timeout(110_000),
      },
    )) {
      if (event.type === "stdout") {
        output += event.data;
        if (Buffer.byteLength(output) > 8192)
          throw new Error("Owned job receipt exceeds its limit.");
      }
      if (event.type === "exit") exit = event.code;
    }
    if (exit !== 0) throw new Error("The owned Rost operation could not be confirmed.");
    const value: unknown = JSON.parse(output);
    if (action === "attest") return ready.parse(value);
    const observed = receipt.parse(value);
    if (
      observed.out !== request.out ||
      observed.reservedSeconds !== request.seconds ||
      observed.reviewDigest !== request.reviewDigest
    )
      throw new Error("The owned job receipt does not match the reservation.");
    return observed;
  }

  return {
    attest: async (request) => ready.parse(await operation("attest", request)).ready,
    async start(request) {
      const { status: _state, ...observation } = receipt.parse(await operation("start", request));
      return observation;
    },
    async observe(request) {
      const observed = await operation("observe", request).catch(() => undefined);
      return receipt.safeParse(observed).data;
    },
    async observeTerminal(request) {
      const observed = await operation("observe_terminal", request).catch(() => undefined);
      const proof = receipt.safeParse(observed).data;
      return proof?.status === "terminal" ? proof : undefined;
    },
  };
}
