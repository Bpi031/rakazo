import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { CallRequestError } from "./call-requests.js";
import { rosterRequestMail } from "./roster-request-mail.js";
import type { RosterRequests } from "./roster-requests.js";
import { mountRosterRequests } from "./roster-requests-http.js";

const origin = "https://example.test";
const root = "/api/roster-requests";
const secret = "a".repeat(64);

function app() {
  const hono = new Hono();
  const actor = vi.fn().mockResolvedValue({ userId: "manager", spaceId: "clinic" });
  const service = {
    integration: vi.fn().mockResolvedValue({ sent: false, recipientCount: 2 }),
    doctorView: vi.fn().mockRejectedValue(new CallRequestError(401, "Sign in")),
    register: vi.fn().mockResolvedValue({ cookie: secret, month: "2026-12" }),
    confirm: vi.fn().mockResolvedValue({ accepted: true, count: 2 }),
    submitBatch: vi.fn().mockResolvedValue({ requests: [{ id: "one" }, { id: "two" }] }),
    retryDeclineEmail: vi.fn().mockResolvedValue({ rejectionEmail: "accepted" }),
  };
  mountRosterRequests(
    hono,
    { service: service as unknown as RosterRequests, actor },
    {
      webOrigin: origin,
    },
  );
  return { hono, service, actor };
}
const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", origin, ...headers },
  body: JSON.stringify(body),
});

describe("roster request HTTP boundaries", () => {
  it("remembers the doctor in a scoped HttpOnly cookie and never returns it in JSON", async () => {
    const { hono, service } = app();
    const result = await hono.request(`${root}/doctor/clinic/register`, post({ token: secret }));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true, month: "2026-12" });
    const cookie = result.headers.get("set-cookie")!;
    expect(cookie).toContain("Path=/api/roster-requests/doctor/clinic");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Secure");
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    const xhr = await hono.request(`${root}/doctor/clinic`, {
      headers: { cookie: cookie.split(";")[0]! },
    });
    expect(xhr.status).toBe(401);
    expect(service.doctorView).toHaveBeenCalledWith("clinic", secret);
  });

  it("keeps a connected bot on read and prepare tools, and requires a same-origin manager to send", async () => {
    const { hono, service, actor } = app();
    const bearer = { authorization: `Bearer ${secret}` };
    const noAuth = await hono.request(`${root}/integration/review?month=2026-12`);
    expect(noAuth.status).toBe(401);
    const planned = await hono.request(
      `${root}/integration/prepare`,
      post({ month: "2026-12" }, bearer),
    );
    expect(await planned.json()).toMatchObject({ sent: false });
    expect(service.integration).toHaveBeenCalledWith(secret, "prepare", { month: "2026-12" });
    expect((await hono.request(`${root}/integration/send`, post({}, bearer))).status).toBe(404);
    expect(
      (
        await hono.request(
          `${root}/manage/send`,
          post({}, { ...bearer, origin: "https://other.test" }),
        )
      ).status,
    ).toBe(403);
    actor.mockResolvedValueOnce(null);
    expect((await hono.request(`${root}/manage/send`, post({}, bearer))).status).toBe(401);
    expect(service.confirm).not.toHaveBeenCalled();
  });

  it("routes batch submissions through the same-origin doctor session", async () => {
    const { hono, service } = app();
    const path = `${root}/doctor/clinic/requests/batch`;
    const body = { month: "2026-12", requests: [{ date: "2026-12-01", kind: "leave" }] };
    const cookie = { cookie: `rakazo_roster_session=${secret}` };
    const external = await hono.request(
      path,
      post(body, { ...cookie, origin: "https://other.test" }),
    );
    expect(external.status).toBe(403);
    expect(service.submitBatch).not.toHaveBeenCalled();
    const result = await hono.request(path, post(body, cookie));
    expect(result.status).toBe(201);
    expect(service.submitBatch).toHaveBeenCalledWith("clinic", secret, body);
  });

  it("does not expose decline notification retries to a doctor session", async () => {
    const { hono, actor, service } = app();
    const path = `${root}/manage/decline-email/request123`;
    actor.mockResolvedValueOnce(null);
    const denied = await hono.request(
      path,
      post({}, { cookie: `rakazo_roster_session=${secret}` }),
    );
    expect(denied.status).toBe(401);
    expect(service.retryDeclineEmail).not.toHaveBeenCalled();
    const result = await hono.request(path, post({}));
    expect(result.status).toBe(200);
    expect(service.retryDeclineEmail).toHaveBeenCalledWith(
      { userId: "manager", spaceId: "clinic" },
      "request123",
    );
  });
});

describe("Resend delivery", () => {
  it("sends a fixed idempotency key and does not forward provider error details", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const mail = rosterRequestMail({ key: "fixture-key", sender: "rost@example.test" }, fetcher)!;
    const messages = [
      { from: mail.sender, to: ["reader@example.test"], subject: "Roster", text: "Fixture" },
    ];
    fetcher.mockResolvedValueOnce(
      Response.json({ message: "provider-secret-detail" }, { status: 400 }),
    );
    await expect(mail.send("batch", messages)).rejects.toThrow(
      /^The email provider did not confirm the batch$/u,
    );
    fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: "receipt" }] }));
    await expect(mail.send("batch", messages)).resolves.toBeUndefined();
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.resend.com/emails/batch");
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      redirect: "error",
      body: JSON.stringify(messages),
      headers: {
        "idempotency-key": "rakazo/roster-requests/batch",
        "x-batch-validation": "strict",
      },
    });
    expect(fetcher.mock.calls[1]?.[1]?.headers).toEqual(fetcher.mock.calls[0]?.[1]?.headers);
  });
});
