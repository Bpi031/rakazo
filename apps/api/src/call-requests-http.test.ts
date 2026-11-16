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
const item = { id: "entry", name: "Ada Chan", submittedAt: "2026-12-01T07:35:00.000Z" };
const entry = { ...item, date: "2026-12-20", kind: "prefer_round" as const };
const withdrawalToken = "a".repeat(64);

function fixture(signedIn = true) {
  const app = new Hono();
  const service = {
    list: vi.fn(async (_spaceId: string) => ({ requests: [item] })),
    submit: vi.fn(async (_spaceId: string, _body: unknown) => ({
      request: entry,
      withdrawalToken,
    })),
    withdraw: vi.fn(async (_spaceId: string, _id: string, _body: unknown) => ({
      ok: true as const,
    })),
    manage: vi.fn(async (_actor: Actor, month: string) => ({
      spaceId: actor.spaceId,
      month,
      requests: [entry],
    })),
    managerRemove: vi.fn(async (_actor: Actor, _id: string) => ({ ok: true as const })),
  };
  const session = vi.fn(async () => (signedIn ? actor : null));
  mountCallRequestHttp(app, {
    service,
    actor: session,
    webOrigin: origin,
  });
  const get = (path: string) => app.request(`/api/call-requests/${path}`);
  const post = (path: string, body: unknown = {}, headers = {}) =>
    app.request(`/api/call-requests/${path}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { app, service, session, get, post };
}

describe("call request HTTP boundary", () => {
  it("allows anonymous application and has no email, edit, or private retrieval endpoint", async () => {
    const { get, post, service, session } = fixture(false);
    const input = { name: "Ada Chan", date: "2026-12-20", kind: "prefer_round" };
    const saved = await post("clinic/requests", input);
    expect(saved.status).toBe(201);
    expect(await saved.json()).toEqual({ request: entry, withdrawalToken });
    expect(saved.headers.get("cache-control")).toBe("no-store");
    expect(saved.headers.get("set-cookie")).toBeNull();
    const listed = await get("clinic");
    expect(await listed.json()).toEqual({ requests: [item] });
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect((await get("clinic/requests/entry")).status).toBe(404);
    expect((await post("clinic/requests/entry", input)).status).toBe(404);
    expect((await post("clinic/code", { email: "doctor@example.test" })).status).toBe(404);
    expect(
      (await post("clinic/verify", { email: "doctor@example.test", code: "123456" })).status,
    ).toBe(404);
    expect(session).not.toHaveBeenCalled();
    expect(service.submit).toHaveBeenCalledWith("clinic", input);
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
      requests: [entry],
    });
    expect(service.manage).toHaveBeenCalledWith(actor, "2026-12");
    expect((await post("manage/requests/entry/delete")).status).toBe(200);
    expect(service.managerRemove).toHaveBeenCalledWith(actor, "entry");
  });

  it("passes only the URL Space, row ID and submitted capability to public withdrawals", async () => {
    const { post, service } = fixture(false);
    expect(
      (await post("clinic/requests/entry/delete", { withdrawalToken }, { cookie: "name=Ada" }))
        .status,
    ).toBe(200);
    expect(service.withdraw).toHaveBeenCalledWith("clinic", "entry", { withdrawalToken });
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
    expect((await post("clinic/requests", { name: "x".repeat(8192) })).status).toBe(400);
    const malformed = await app.request("/api/call-requests/clinic/requests", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(service.submit).not.toHaveBeenCalled();

    service.submit.mockRejectedValueOnce(new Error("private database connection"));
    const response = await post("clinic/requests", {});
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
    expect((await get("clinic")).status).toBe(404);
    expect((await post("clinic/requests")).status).toBe(409);
    expect((await post("clinic/requests/entry/delete", { withdrawalToken })).status).toBe(404);
  });
});
