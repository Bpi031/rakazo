import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { CallRequestError } from "./call-requests.js";
import { requestClientIp } from "./http/client-ip.js";
import type { RosterRequests } from "./roster-requests.js";
import { ROSTER_SESSION_SECONDS } from "./roster-requests.js";
import type { WebOrigins } from "./web-origins.js";
import { isAllowedWebOrigin } from "./web-origins.js";

const ROOT = "/api/roster-requests";
const COOKIE = "rakazo_roster_session";
const MONTH = { type: "string", pattern: "^[0-9]{4}-(0[1-9]|1[0-2])$" };
const monthParameter = { name: "month", in: "query", required: true, schema: MONTH };
const ok = { "200": { description: "Roster request data for the connected workspace" } };

function openApi(origin: string) {
  return {
    openapi: "3.0.3",
    info: { title: "Roster Requests", version: "1.0.0" },
    servers: [{ url: new URL(`${ROOT}/integration`, origin).href }],
    components: { securitySchemes: { connector: { type: "http", scheme: "bearer" } } },
    security: [{ connector: [] }],
    paths: {
      "/prepare": {
        post: {
          operationId: "prepare_roster_request_emails",
          summary:
            "Prepare a manager review link for invitation or monthly submission emails. No email is sent until the manager confirms in the authenticated page.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["month", "kind"],
                  properties: {
                    month: MONTH,
                    kind: { type: "string", enum: ["invite", "monthly"] },
                    code: {
                      type: "string",
                      description: "Existing doctor code. Omit to consider all eligible doctors.",
                    },
                  },
                },
              },
            },
          },
          responses: ok,
        },
      },
      "/review": {
        get: {
          operationId: "review_roster_requests",
          summary:
            "Read authenticated submissions and flagged conflicts so the manager can review them. Suggestions do not change or approve requests.",
          parameters: [monthParameter],
          responses: ok,
        },
      },
      "/approved": {
        get: {
          operationId: "read_approved_roster_requests",
          summary: "Read only manager-approved roster requests. No roster solve is started.",
          parameters: [monthParameter],
          responses: ok,
        },
      },
    },
  };
}

async function json(c: Context, maxBytes = 8_192): Promise<unknown> {
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    throw new CallRequestError(400, "JSON required");
  const reader = c.req.raw.body?.getReader();
  if (!reader) throw new CallRequestError(400, "JSON required");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new CallRequestError(400, "Request is too large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new CallRequestError(400, "Invalid JSON");
  }
}

export function mountRosterRequests(
  app: Hono,
  deps: { service: RosterRequests; actor: (request: Request) => Promise<Actor | null> },
  origins: WebOrigins & { webOrigin: string },
) {
  const { service } = deps;
  const url = new URL(origins.webOrigin);
  const secure =
    url.protocol === "https:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  app.all(`${ROOT}/*`, async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const route = new URL(c.req.url).pathname.slice(ROOT.length + 1);
    const method = c.req.method;
    const post = method === "POST";
    if (!post && method !== "GET") return c.json({ error: "Method not allowed" }, 405);
    try {
      if (route === "openapi.json" && !post) return c.json(openApi(origins.webOrigin));
      if (route.startsWith("integration/")) {
        const token = /^Bearer ([a-f0-9]{64})$/iu.exec(c.req.header("authorization") ?? "")?.[1];
        if (!token) return c.json({ error: "Integration authorization required" }, 401);
        if (route === "integration/prepare" && post)
          return c.json(await service.integration(token, "prepare", await json(c)));
        if (!post && route === "integration/review")
          return c.json(await service.integration(token, "review", c.req.query("month")));
        if (!post && route === "integration/approved")
          return c.json(await service.integration(token, "approved", c.req.query("month")));
        return c.json({ error: "Not found" }, 404);
      }
      if (post && !isAllowedWebOrigin(c.req.header("origin"), origins))
        return c.json({ error: "Same-origin operation required" }, 403);

      if (route === "manage" || route.startsWith("manage/")) {
        const actor = await deps.actor(c.req.raw);
        if (!actor) return c.json({ error: "Sign in required" }, 401);
        if (!post && route === "manage")
          return c.json(await service.manage(actor, c.req.query("month") ?? ""));
        if (post && route === "manage/doctors")
          return c.json(await service.doctors(actor, await json(c, 262_144)));
        if (post && route === "manage/window")
          return c.json(await service.window(actor, await json(c)));
        if (post && route === "manage/preview")
          return c.json(await service.preview(actor, await json(c)));
        if (post && route === "manage/send")
          return c.json(await service.confirm(actor, await json(c)));
        if (post && (route === "manage/connector/enable" || route === "manage/connector/disable")) {
          await json(c);
          return c.json(await service.connector(actor, route.endsWith("/enable")));
        }
        const idRoute =
          /^manage\/(doctors|retry|review|decline-email)\/([A-Za-z0-9_-]{1,160})$/u.exec(route);
        if (post && idRoute?.[2]) {
          const body = await json(c);
          if (idRoute[1] === "doctors")
            return c.json(await service.doctorAccess(actor, idRoute[2], body));
          if (idRoute[1] === "review") return c.json(await service.review(actor, idRoute[2], body));
          if (idRoute[1] === "decline-email")
            return c.json(await service.retryDeclineEmail(actor, idRoute[2]));
          return c.json(await service.send(actor, idRoute[2]));
        }
        return c.json({ error: "Not found" }, 404);
      }

      const part =
        /^doctor\/([A-Za-z0-9_-]{1,160})(?:\/(link|register|sign-in|sign-out|requests\/batch|requests)(?:\/([A-Za-z0-9_-]{1,160})\/withdraw)?)?$/u.exec(
          route,
        );
      if (!part?.[1]) return c.json({ error: "Not found" }, 404);
      const [, spaceId, action, id] = part;
      if (id && action !== "requests") return c.json({ error: "Not found" }, 404);
      const cookie = getCookie(c, COOKIE);
      const options = {
        path: `${ROOT}/doctor/${spaceId}`,
        sameSite: "Strict" as const,
        httpOnly: true,
        secure,
      };
      if (!post && !action) return c.json(await service.doctorView(spaceId, cookie));
      if (post) {
        const body = await json(c);
        if (action === "link")
          return c.json(
            await service.link(spaceId, (body as { token?: string } | null)?.token ?? "", cookie),
          );
        if (action === "register" || action === "sign-in") {
          const result =
            action === "register"
              ? await service.register(spaceId, body, cookie, requestClientIp(c))
              : await service.signIn(spaceId, body, cookie, requestClientIp(c));
          setCookie(c, COOKIE, result.cookie, { ...options, maxAge: ROSTER_SESSION_SECONDS });
          return c.json({ ok: true, ...("month" in result ? { month: result.month } : {}) });
        }
        if (action === "sign-out") {
          await service.signOut(spaceId, cookie);
          deleteCookie(c, COOKIE, options);
          return c.json({ ok: true });
        }
        if (action === "requests/batch")
          return c.json(await service.submitBatch(spaceId, cookie, body), 201);
        if (action === "requests")
          return id
            ? c.json(await service.withdraw(spaceId, cookie, id))
            : c.json(await service.submit(spaceId, cookie, body), 201);
      }
      return c.json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof CallRequestError) {
        if (error.retryAfterSeconds) c.header("Retry-After", String(error.retryAfterSeconds));
        return c.json({ error: error.message }, error.status);
      }
      if (error instanceof Error && error.name === "ZodError")
        return c.json({ error: "Check the request fields" }, 400);
      getLogger().error("Unexpected roster request failure");
      return c.json({ error: "Unable to complete the roster request operation" }, 500);
    }
  });
}
