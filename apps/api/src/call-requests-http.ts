import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type { CallRequestService } from "./call-requests.js";
import { CallRequestError } from "./call-requests.js";
import { isAllowedWebOrigin } from "./web-origins.js";

type Service = Pick<
  CallRequestService,
  "list" | "submit" | "withdraw" | "manage" | "managerRemove"
>;

async function jsonBody(c: Context): Promise<unknown> {
  const reader = c.req.raw.body?.getReader();
  if (!reader) throw new CallRequestError(400, "JSON required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw new CallRequestError(400, "Request is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new CallRequestError(400, "Invalid JSON");
  }
}

export function mountCallRequestHttp(
  app: Hono,
  deps: {
    service: Service;
    actor: (request: Request) => Promise<Actor | null>;
    webOrigin: string;
    additionalWebOrigins?: readonly string[];
  },
) {
  app.all("/api/call-requests/*", async (c) => {
    c.header("cache-control", "no-store");
    try {
      const route = new URL(c.req.url).pathname.slice("/api/call-requests/".length);
      const { method } = c.req;
      if (method !== "GET" && method !== "POST")
        return c.json({ error: "Method not allowed" }, 405);
      if (
        method === "POST" &&
        (!isAllowedWebOrigin(c.req.header("origin"), deps) ||
          c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      )
        return c.json({ error: "Same-origin JSON operation required" }, 403);

      if (route === "manage" || route.startsWith("manage/")) {
        const actor = await deps.actor(c.req.raw);
        if (!actor) return c.json({ error: "Sign in required" }, 401);
        if (method === "GET" && route === "manage")
          return c.json(await deps.service.manage(actor, c.req.query("month") ?? ""));
        const remove = /^manage\/requests\/([A-Za-z0-9_-]{1,160})\/delete$/.exec(route);
        if (method === "POST" && remove?.[1]) {
          await jsonBody(c);
          return c.json(await deps.service.managerRemove(actor, remove[1]));
        }
        return c.json({ error: "Not found" }, 404);
      }

      const publicRoute =
        /^([A-Za-z0-9_-]{1,160})(?:\/requests(?:\/([A-Za-z0-9_-]{1,160})\/delete)?)?$/.exec(route);
      const spaceId = publicRoute?.[1];
      if (spaceId && method === "GET" && route === spaceId)
        return c.json(await deps.service.list(spaceId));
      if (spaceId && method === "POST" && route !== spaceId) {
        const body = await jsonBody(c);
        const requestId = publicRoute?.[2];
        if (requestId) return c.json(await deps.service.withdraw(spaceId, requestId, body));
        return c.json(await deps.service.submit(spaceId, body), 201);
      }
      return c.json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof CallRequestError) return c.json({ error: error.message }, error.status);
      if (error instanceof Error && error.name === "ZodError")
        return c.json({ error: "Check the request fields" }, 400);
      getLogger().error("Unexpected call request failure");
      return c.json({ error: "Call request operation failed. Please try again." }, 500);
    }
  });
}
