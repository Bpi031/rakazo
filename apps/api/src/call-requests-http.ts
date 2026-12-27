import { randomBytes } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { CallRequestService } from "./call-requests.js";
import { CallRequestError } from "./call-requests.js";
import { HospitalError } from "./hospital-store.js";
import { requestClientIp } from "./http/client-ip.js";
import type { WebOrigins } from "./web-origins.js";
import { isAllowedWebOrigin } from "./web-origins.js";

const LOGIN_BROWSER_COOKIE = "rakazo-duty-browser";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

type Service = Pick<
  CallRequestService,
  | "doctor"
  | "registerGuest"
  | "guestLeave"
  | "applyGuestLeave"
  | "list"
  | "submit"
  | "withdraw"
  | "manage"
  | "managerRemove"
  | "portal"
  | "createPortal"
  | "portalPassword"
  | "changePortalPassword"
  | "signInPortal"
  | "signOutPortal"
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
  },
  origins: WebOrigins,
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
        (!isAllowedWebOrigin(c.req.header("origin"), origins) ||
          c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      )
        return c.json({ error: "Same-origin JSON operation required" }, 403);

      if (route === "manage" || route.startsWith("manage/")) {
        const actor = await deps.actor(c.req.raw);
        if (!actor) return c.json({ error: "Sign in required" }, 401);
        if (method === "GET" && route === "manage")
          return c.json(await deps.service.manage(actor, c.req.query("month") ?? ""));
        if (route === "manage/portal") {
          if (method === "GET") return c.json(await deps.service.portal(actor));
          const { view, created } = await deps.service.createPortal(actor, await jsonBody(c));
          return c.json(view, created ? 201 : 200);
        }
        if (route === "manage/portal/password") {
          if (method === "GET") return c.json(await deps.service.portalPassword(actor));
          return c.json(await deps.service.changePortalPassword(actor, await jsonBody(c)));
        }
        const remove = /^manage\/requests\/([A-Za-z0-9_-]{1,160})\/delete$/.exec(route);
        if (method === "POST" && remove?.[1]) {
          return c.json(await deps.service.managerRemove(actor, remove[1], await jsonBody(c)));
        }
        return c.json({ error: "Not found" }, 404);
      }

      const signIn = /^([A-Za-z0-9_-]{1,160})\/sign-in$/.exec(route);
      if (method === "POST" && signIn?.[1]) {
        const body = await jsonBody(c);
        const portalId = signIn[1];
        const ip = requestClientIp(c);
        if (!/^[a-f0-9]{48}$/.test(portalId))
          return c.json(await deps.service.signInPortal(portalId, body, ip));

        const prior = getCookie(c, LOGIN_BROWSER_COOKIE);
        const browserId =
          prior && /^[a-f0-9]{32}$/.test(prior) ? prior : randomBytes(16).toString("hex");
        // This marker is for throttling only, not a portal session or device fingerprint.
        const origin = new URL(c.req.header("origin")!);
        const markBrowser = () =>
          setCookie(c, LOGIN_BROWSER_COOKIE, browserId, {
            path: `/api/call-requests/${portalId}/sign-in`,
            secure: origin.protocol !== "http:" || !LOOPBACK_HOSTS.has(origin.hostname),
            httpOnly: true,
            sameSite: "Strict",
            maxAge: 30 * 60,
          });
        try {
          const session = await deps.service.signInPortal(portalId, body, ip, browserId);
          if (prior !== browserId) markBrowser();
          return c.json(session);
        } catch (error) {
          if (error instanceof CallRequestError && error.status === 401) markBrowser();
          throw error;
        }
      }

      const identify = /^([A-Za-z0-9_-]{1,160})\/(doctor|register|leave|sign-out)$/.exec(route);
      if (identify?.[1] && (method === "POST" || identify[2] === "leave")) {
        const token = /^Bearer (\S{1,120})$/i.exec(c.req.header("authorization") ?? "")?.[1];
        if (!token) return c.json({ error: "Sign in to the doctor submission page" }, 401);
        if (identify[2] === "sign-out")
          return c.json(await deps.service.signOutPortal(identify[1], token));
        if (identify[2] === "register")
          return c.json(await deps.service.registerGuest(identify[1], token, await jsonBody(c)));
        if (identify[2] === "leave")
          return c.json(
            method === "GET"
              ? await deps.service.guestLeave(identify[1], token)
              : await deps.service.applyGuestLeave(identify[1], token, await jsonBody(c)),
          );
        return c.json(await deps.service.doctor(identify[1], token, await jsonBody(c)));
      }
      const doctorRoute =
        /^([A-Za-z0-9_-]{1,160})(?:\/requests(?:\/([A-Za-z0-9_-]{1,160})\/delete)?)?$/.exec(route);
      const portalId = doctorRoute?.[1];
      if (!portalId) return c.json({ error: "Not found" }, 404);
      const sessionToken = /^Bearer (\S{1,120})$/i.exec(c.req.header("authorization") ?? "")?.[1];
      if (!sessionToken) return c.json({ error: "Sign in to the doctor submission page" }, 401);
      if (method === "GET" && route === portalId)
        return c.json(await deps.service.list(portalId, sessionToken));
      if (method === "POST" && route !== portalId) {
        const body = await jsonBody(c);
        const requestId = doctorRoute?.[2];
        if (requestId)
          return c.json(await deps.service.withdraw(portalId, sessionToken, requestId, body));
        return c.json(await deps.service.submit(portalId, sessionToken, body), 201);
      }
      return c.json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof HospitalError) return c.json({ error: error.message }, error.status);
      if (error instanceof CallRequestError) {
        if (error.retryAfterSeconds !== undefined)
          c.header("retry-after", String(error.retryAfterSeconds));
        return c.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        );
      }
      if (error instanceof Error && error.name === "ZodError")
        return c.json({ error: "Check the request fields" }, 400);
      getLogger().error("Unexpected call request failure");
      return c.json({ error: "Call request operation failed. Please try again." }, 500);
    }
  });
}
