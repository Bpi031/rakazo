// The host resolves public job IDs to already-registered private workers.
// No path, manifest digest, executable, or budget comes from this request.
type RecoveryActor = { userId: string };
type Command = { revision: number; key: string } & (
  { action: "choose"; option: string } | { action: "cancel" }
);
type Job = {
  mayDecide: boolean;
  status: (after: number) => Promise<unknown>;
  respond: (command: Command) => Promise<unknown>;
};

const token = /^[a-zA-Z0-9_]{1,64}$/;
const clickKey = /^[a-zA-Z0-9_-]{1,128}$/;
const CAP = 4096;

async function command(request: Request): Promise<Command> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing command");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > CAP) {
        await reader.cancel();
        throw new Error("Oversized command");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid command");
  const { action, revision, key, option, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || !Number.isSafeInteger(revision) || (revision as number) < 0 ||
      typeof key !== "string" || !clickKey.test(key)) throw new Error("Invalid command");
  const common = { revision: revision as number, key };
  if (action === "cancel" && !Object.hasOwn(value, "option")) return { action, ...common };
  if (action === "choose" && typeof option === "string" && token.test(option)) return { action, option, ...common };
  throw new Error("Invalid command");
}

function respond(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export function recoveryHandler(deps: {
  actor: (request: Request) => Promise<RecoveryActor | null>;
  // Resolve by actor and workspace on every request, not from chat content.
  resolve: (actor: RecoveryActor, id: string) => Promise<Job | null>;
  allowedOrigin: (origin: string | null) => boolean;
}) {
  return async (request: Request) => {
    const url = new URL(request.url);
    const match = /^\/api\/rost-recovery\/([a-zA-Z0-9_]{1,64})$/.exec(url.pathname);
    if (!match || !["GET", "POST"].includes(request.method)) return respond({ error: "Not found" }, 404);
    const actor = await deps.actor(request);
    if (!actor) return respond({ error: "Sign in required" }, 401);
    const job = await deps.resolve(actor, match[1]!);
    if (!job) return respond({ error: "Not found" }, 404);
    if (request.method === "GET") {
      const cursor = url.searchParams.get("after") ?? "0";
      if (!/^\d{1,10}$/.test(cursor) || Number(cursor) > 2 ** 31 - 1) return respond({ error: "Invalid cursor" }, 400);
      try {
        return respond({ snapshot: await job.status(Number(cursor)), mayDecide: job.mayDecide });
      } catch {
        return respond({ error: "Recovery status is unavailable." }, 503);
      }
    }
    if (!job.mayDecide || !deps.allowedOrigin(request.headers.get("origin")) ||
        !request.headers.has("cookie") || request.headers.has("authorization") ||
        request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
      return respond({ error: "Manager browser session required" }, 403);
    }
    let input: Command;
    try {
      input = await command(request);
    } catch {
      return respond({ error: "Invalid recovery command" }, 400);
    }
    try {
      return respond(await job.respond(input));
    } catch {
      return respond({ error: "Recovery changed. Refresh the current options." }, 409);
    }
  };
}
