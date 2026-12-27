import type { Actor } from "@rakazo/contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { CallRequestError } from "./call-requests.js";
import { mountCallRequestHttp } from "./call-requests-http.js";

const origin = "https://app.example.test";
const actor: Actor = {
  userId: "manager",
  spaceId: "clinic",
  email: "manager@example.test",
  isDeploymentOwner: false,
};
const item = { name: "Ada Chan", submittedAt: "2026-12-01T07:35:00.000Z" };
const entry = { ...item, id: "entry", date: "2026-12-20", kind: "prefer_round" as const };
const withdrawalToken = "a".repeat(64);
const portal = { id: "a".repeat(48), spaceId: actor.spaceId, username: "Doctors" };
const sessionToken = "portal-session-token";
const headers = { authorization: `Bearer ${sessionToken}` };
const registration = { corpId: "ADA-01", confirmedName: item.name, email: "ada@example.test" };
const registered = { state: "registered" as const, corpId: registration.corpId, name: item.name };
const guest = {
  id: "guest",
  name: item.name,
  corpId: registration.corpId,
  verified: true,
  active: true,
} as const;

function fixture(signedIn = true) {
  const app = new Hono();
  const service = {
    doctor: vi.fn(async () => ({ state: "registered" as const, name: "Ada Chan" })),
    registerGuest: vi.fn(async () => registered),
    guestLeave: vi.fn(async () => ({ doctor: guest, requests: [] })),
    applyGuestLeave: vi.fn(async () => ({ ok: true as const })),
    signOutPortal: vi.fn(async () => ({ ok: true as const })),
    portal: vi.fn(async (_actor: Actor) => ({ portal })),
    createPortal: vi.fn(async (_actor: Actor, _body: unknown) => ({
      view: { portal },
      created: true,
    })),
    portalPassword: vi.fn(async (_actor: Actor) => ({ password: "portal-test-password" })),
    changePortalPassword: vi.fn(async (_actor: Actor, _body: unknown) => ({
      password: "portal-test-updated",
    })),
    signInPortal: vi.fn(
      async (_portalId: string, _body: unknown, _ip?: string, _browser?: string) => ({
        sessionToken,
      }),
    ),
    list: vi.fn(async (_portalId: string, _session?: string) => ({
      spaceId: actor.spaceId,
      requests: [item],
    })),
    submit: vi.fn(async (_portalId: string, _session: string | undefined, _body: unknown) => ({
      request: entry,
      withdrawalToken,
    })),
    withdraw: vi.fn(
      async (_portalId: string, _session: string | undefined, _id: string, _body: unknown) => ({
        ok: true as const,
      }),
    ),
    manage: vi.fn(async (_actor: Actor, month: string) => ({
      spaceId: actor.spaceId,
      month,
      requests: [{ ...entry, corpId: "ADA-01" }],
    })),
    managerRemove: vi.fn(async (_actor: Actor, _id: string, _body: unknown) => ({
      ok: true as const,
    })),
  };
  const session = vi.fn(async () => (signedIn ? actor : null));
  mountCallRequestHttp(app, { service, actor: session }, { webOrigin: origin });
  const get = (path: string, options = {}) =>
    app.request(`/api/call-requests/${path}`, { headers: options });
  const post = (path: string, body: unknown = {}, headers = {}) =>
    app.request(`/api/call-requests/${path}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { app, service, session, get, post };
}

describe("call request HTTP boundary", () => {
  it("carries a changed-identity conflict to the caller without converting it to a generic failure", async () => {
    const { post, service } = fixture();
    service.submit.mockRejectedValueOnce(
      new CallRequestError(409, "Review the current name", undefined, "identity_changed"),
    );
    const response = await post(`${portal.id}/requests`, {}, headers);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Review the current name",
      code: "identity_changed",
    });
  });
  it("keeps doctor lookup inside the shared portal and returns only its identification result", async () => {
    const { post, service } = fixture();
    expect((await post(`${portal.id}/doctor`, { corpId: "ADA-01" })).status).toBe(401);
    expect(service.doctor).not.toHaveBeenCalled();
    const response = await post(`${portal.id}/doctor`, { corpId: "ADA-01" }, headers);
    expect(await response.json()).toEqual({ state: "registered", name: "Ada Chan" });
    expect(service.doctor).toHaveBeenCalledWith(portal.id, sessionToken, { corpId: "ADA-01" });
  });
  it("requires a portal bearer for registration and Leave even with a manager session", async () => {
    const { get, post, session, service } = fixture();
    expect((await post(`${portal.id}/register`, registration)).status).toBe(401);
    expect((await get(`${portal.id}/leave`)).status).toBe(401);
    expect((await post(`${portal.id}/leave`)).status).toBe(401);
    expect((await post(`${portal.id}/sign-out`)).status).toBe(401);
    for (const route of ["register", "leave", "sign-out"]) {
      expect(
        (
          await post(
            `${portal.id}/${route}`,
            {},
            { ...headers, origin: "https://evil.example.test" },
          )
        ).status,
      ).toBe(403);
    }
    expect(service.registerGuest).not.toHaveBeenCalled();
    expect(service.signOutPortal).not.toHaveBeenCalled();
    expect(service.guestLeave).not.toHaveBeenCalled();
    expect(service.applyGuestLeave).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
  });

  it("passes the portal session to registration, private Leave and amendments without caching them", async () => {
    const { get, post, session, service } = fixture(false);
    const signUp = await post(`${portal.id}/register`, registration, headers);
    expect(await signUp.json()).toEqual(registered);
    expect(service.registerGuest).toHaveBeenCalledWith(portal.id, sessionToken, registration);
    const list = await get(`${portal.id}/leave?corpId=OTHER`, headers);
    expect(await list.json()).toEqual({ doctor: guest, requests: [] });
    expect(service.guestLeave).toHaveBeenCalledWith(portal.id, sessionToken);
    const amendment = {
      operationId: "operation",
      requestId: "request",
      expectedVersion: 1,
      entry: { type: "L6" },
    };
    const saved = await post(`${portal.id}/leave`, amendment, headers);
    expect(await saved.json()).toEqual({ ok: true });
    expect(service.applyGuestLeave).toHaveBeenCalledWith(portal.id, sessionToken, amendment);
    const signedOut = await post(`${portal.id}/sign-out`, {}, headers);
    expect(await signedOut.json()).toEqual({ ok: true });
    expect(service.signOutPortal).toHaveBeenCalledWith(portal.id, sessionToken);
    for (const response of [signUp, list, saved, signedOut])
      expect(response.headers.get("cache-control")).toBe("no-store");
    expect(session).not.toHaveBeenCalled();
  });

  it("rejects old anonymous routes and requires bearer authorization for each doctor operation", async () => {
    const { get, post, service, session } = fixture(false);
    const input = { corpId: "ADA-01", date: "2026-12-20", kind: "prefer_round" };
    expect((await get(actor.spaceId)).status).toBe(401);
    expect((await get(portal.id)).status).toBe(401);
    expect((await post(`${portal.id}/requests`, input)).status).toBe(401);
    expect((await post(`${portal.id}/requests/entry/delete`, { withdrawalToken })).status).toBe(
      401,
    );
    expect(service.list).not.toHaveBeenCalled();
    expect(service.submit).not.toHaveBeenCalled();
    expect(service.withdraw).not.toHaveBeenCalled();

    const credentials = { username: "Doctors", password: "portal-test-password" };
    const signedIn = await post(`${portal.id}/sign-in`, credentials);
    expect(await signedIn.json()).toEqual({ sessionToken });
    expect(service.signInPortal).toHaveBeenCalledWith(
      portal.id,
      credentials,
      undefined,
      expect.stringMatching(/^[a-f0-9]{32}$/),
    );
    expect(signedIn.headers.get("cache-control")).toBe("no-store");
    expect(signedIn.headers.get("set-cookie")).toContain("rakazo-duty-browser=");
    const saved = await post(`${portal.id}/requests`, input, headers);
    expect(saved.status).toBe(201);
    expect(await saved.json()).toEqual({ request: entry, withdrawalToken });
    expect(saved.headers.get("cache-control")).toBe("no-store");
    expect(saved.headers.get("set-cookie")).toBeNull();
    const listed = await get(portal.id, headers);
    expect(await listed.json()).toEqual({ spaceId: actor.spaceId, requests: [item] });
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect((await get(`${portal.id}/requests/entry`, headers)).status).toBe(404);
    expect((await post(`${portal.id}/requests/entry`, input, headers)).status).toBe(404);
    expect((await post(`${portal.id}/code`, { email: "doctor@example.test" })).status).toBe(404);
    expect(
      (await post(`${portal.id}/verify`, { email: "doctor@example.test", code: "123456" })).status,
    ).toBe(404);
    expect(session).not.toHaveBeenCalled();
    expect(service.list).toHaveBeenCalledWith(portal.id, sessionToken);
    expect(service.submit).toHaveBeenCalledWith(portal.id, sessionToken, input);
  });

  it("scopes the non-authentication browser cookie to the password check", async () => {
    const { post, service } = fixture(false);
    const endpoint = `${portal.id}/sign-in`;
    const wrong = { username: "Doctors", password: "incorrect" };
    service.signInPortal.mockRejectedValueOnce(new CallRequestError(401, "Incorrect credentials"));
    const failed = await post(endpoint, wrong);
    expect(failed.status).toBe(401);
    const cookie = failed.headers.get("set-cookie")!;
    expect(cookie).toContain(`Path=/api/call-requests/${portal.id}/sign-in`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    const browser = cookie.match(/^rakazo-duty-browser=([a-f0-9]{32});/)?.[1];
    expect(browser).toBeTruthy();
    service.signInPortal.mockRejectedValueOnce(new CallRequestError(429, "Too many attempts", 45));
    const blocked = await post(endpoint, wrong, { cookie: `rakazo-duty-browser=${browser}` });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("45");
    expect(service.signInPortal).toHaveBeenLastCalledWith(portal.id, wrong, undefined, browser);
    expect(
      (await post(`${portal.id}/doctor`, {}, { cookie: `rakazo-duty-browser=${browser}` })).status,
    ).toBe(401);
  });

  it("protects manager operations and passes the scope from the signed-in actor", async () => {
    const anonymous = fixture(false);
    expect((await anonymous.get("manage?month=2026-12")).status).toBe(401);
    expect((await anonymous.post("manage/requests/entry/delete")).status).toBe(401);
    expect(anonymous.service.managerRemove).not.toHaveBeenCalled();

    const { get, post, service } = fixture();
    const response = await get("manage?month=2026-12&spaceId=other");
    expect(await response.json()).toEqual({
      spaceId: "clinic",
      month: "2026-12",
      requests: [{ ...entry, corpId: "ADA-01" }],
    });
    expect(service.manage).toHaveBeenCalledWith(actor, "2026-12");
    const decision = { expectedName: "Ada Chan", expectedGroupIds: ["entry"] };
    expect((await post("manage/requests/entry/delete", decision)).status).toBe(200);
    expect(service.managerRemove).toHaveBeenCalledWith(actor, "entry", decision);
  });

  it("restricts portal and password management to a signed-in Rakazo actor", async () => {
    const anonymous = fixture(false);
    expect((await anonymous.get("manage/portal/password", headers)).status).toBe(401);
    expect((await anonymous.post("manage/portal", { username: "Doctors" }, headers)).status).toBe(
      401,
    );
    expect(anonymous.service.portalPassword).not.toHaveBeenCalled();
    expect(anonymous.service.createPortal).not.toHaveBeenCalled();

    const { get, post, service } = fixture();
    const created = await post("manage/portal", { username: "Doctors" });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ portal });
    expect(service.createPortal).toHaveBeenCalledWith(actor, { username: "Doctors" });
    expect(await (await get("manage/portal")).json()).toEqual({ portal });
    expect(service.portal).toHaveBeenCalledWith(actor);
    const password = await get("manage/portal/password");
    expect(password.headers.get("cache-control")).toBe("no-store");
    expect(await password.json()).toEqual({ password: "portal-test-password" });
    expect(service.portalPassword).toHaveBeenCalledWith(actor);
    expect(await (await post("manage/portal/password", {})).json()).toEqual({
      password: "portal-test-updated",
    });
    expect(service.changePortalPassword).toHaveBeenCalledWith(actor, {});
  });

  it("passes the portal, bearer token, row ID and submitted capability to withdrawals", async () => {
    const { post, service } = fixture(false);
    expect(
      (await post(`${portal.id}/requests/entry/delete`, { withdrawalToken }, headers)).status,
    ).toBe(200);
    expect(service.withdraw).toHaveBeenCalledWith(portal.id, sessionToken, "entry", {
      withdrawalToken,
    });
  });

  it("rejects missing or foreign origins and non-JSON requests before invoking writes", async () => {
    const { app, service, post } = fixture();
    expect(
      (await post("clinic/requests", {}, { origin: "https://evil.example.test" })).status,
    ).toBe(403);
    expect(
      (await post("clinic/requests", {}, { "content-type": "application/json-malformed" })).status,
    ).toBe(403);
    expect(
      (await app.request("/api/call-requests/clinic/requests", { method: "POST", body: "{}" }))
        .status,
    ).toBe(403);
    expect(service.submit).not.toHaveBeenCalled();
  });

  it("bounds write bodies and does not leak unexpected errors", async () => {
    const { app, post, service } = fixture();
    expect((await post(`${portal.id}/requests`, { name: "x".repeat(8192) }, headers)).status).toBe(
      400,
    );
    const malformed = await app.request(`/api/call-requests/${portal.id}/requests`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(service.submit).not.toHaveBeenCalled();

    service.submit.mockRejectedValueOnce(new Error("private database connection"));
    const response = await post(`${portal.id}/requests`, {}, headers);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private database");
  });

  it("preserves business errors for missing links, quota and withdrawal", async () => {
    const { get, post, service } = fixture();
    service.list.mockRejectedValueOnce(new CallRequestError(404, "Call requests are unavailable"));
    service.submit.mockRejectedValueOnce(
      new CallRequestError(409, "A maximum of 5 requests is allowed per month"),
    );
    service.withdraw.mockRejectedValueOnce(new CallRequestError(404, "Request not found"));
    service.signInPortal.mockRejectedValueOnce(new CallRequestError(429, "Too many attempts", 45));
    expect((await get(portal.id, headers)).status).toBe(404);
    expect((await post(`${portal.id}/requests`, {}, headers)).status).toBe(409);
    expect(
      (await post(`${portal.id}/requests/entry/delete`, { withdrawalToken }, headers)).status,
    ).toBe(404);
    const limited = await post(`${portal.id}/sign-in`, { username: "Doctors", password: "wrong" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("45");
  });
});
