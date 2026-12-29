import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);

// Called only after the origin and sign-in route have been checked. This short-lived
// marker is a throttle signal, never an identity, a login credential or a session.
export function hospitalLoginBrowser(c: Context, portalId?: string) {
  const name = portalId ? "rakazo-duty-browser" : "rakazo-doctor-browser";
  const prior = getCookie(c, name);
  const id = prior && /^[a-f0-9]{32}$/.test(prior) ? prior : randomBytes(16).toString("hex");
  return {
    id,
    isNew: prior !== id,
    remember() {
      const origin = new URL(c.req.header("origin")!);
      setCookie(c, name, id, {
        path: portalId ? `/api/call-requests/${portalId}/sign-in` : "/api/hospital/doctorLogin",
        secure: origin.protocol !== "http:" || !loopback.has(origin.hostname),
        httpOnly: true,
        sameSite: "Strict",
        maxAge: 30 * 60,
      });
    },
  };
}
