// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot } from "../lib/query/query-root.test-support";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../lib/query/rpc", () => {
  const client = { threads: { followUp: vi.fn(async () => ({ ok: true })) } };
  return {
    rpc: client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
    withSpaceHeaders: (headers: Record<string, string>) => headers,
  };
});

import { rpc } from "../lib/rpc";
import { PolicyOwnerCard } from "./PolicyOwnerCard";

let root: ReturnType<typeof createQueryRoot>,
  host: HTMLDivElement,
  fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
const row = {
  id: "a".repeat(64),
  botId: "b",
  digest: "d".repeat(64),
  status: "pending",
  expiresAt: "2099-01-01T00:00:00Z",
  review: {
    reason: "### Proposed changes\n\n- Respect **mandatory exclusions**.",
    purpose: "model_correction",
    snapshot: {
      sourceDiff: "-old\n+**new**",
      cnlDiff: "-old meaning\n+corrected meaning",
      candidate: { policy: "workspace/new.rost", cnl: "All confirmed rules" },
    },
  },
};
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(row), { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("div");
  root = createQueryRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const render = () => act(async () => root.render(<PolicyOwnerCard botId="b" reviewId={row.id} />));
it("renders outdated approval as history with no approve or continue controls", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      id: row.id,
      botId: row.botId,
      historical: true,
      recordedStatus: "approved",
    }),
  );
  await render();
  expect(host.textContent).toContain("Prior approval");
  expect(host.querySelector("button, input")).toBeNull();
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("shows exact changes and requires deliberate confirmation without a solve", async () => {
  await render();
  expect(host.querySelector(".rk-chat-markdown h3")?.textContent).toBe("Proposed changes");
  expect(host.querySelector(".rk-chat-markdown li strong")?.textContent).toBe(
    "mandatory exclusions",
  );
  expect(host.querySelector("details pre")?.textContent).toBe("-old\n+**new**");
  expect(host.textContent).toContain("corrected meaning");
  const approve = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Approve only",
  )!;
  expect(approve.disabled).toBe(true);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.querySelector("input[type=password]")).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
const confirm = () =>
  act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
const reply = (status: string, extra = {}) =>
  new Response(JSON.stringify({ id: row.id, digest: row.digest, status, ...extra }));
const timed = (status = "pending") => Response.json({ ...row, status, timedRunAvailable: true });
it("resumes the completed draft without a duration, new chat turn, or duplicate request after a lost reply", async () => {
  const offer = "f".repeat(64);
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      status: "approved",
      timedRunAvailable: true,
      draftDelivery: { offer, missingCount: 2 },
    }),
  );
  await render();
  const resume = button("Resume draft delivery");
  expect(resume).toBeDefined();
  expect(host.textContent).toContain("Uses the completed roster. No new solve.");
  expect(host.querySelector("input[type=number]")).toBeNull();
  expect(button("Run again")).toBeUndefined();
  fetcher.mockRejectedValueOnce(new Error("Lost acknowledgement"));
  await act(async () => resume.click());
  const first = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(first).toEqual({
    reviewId: row.id,
    botId: row.botId,
    digest: row.digest,
    offer,
    requestId: expect.any(String),
    confirmed: true,
  });
  fetcher.mockResolvedValueOnce(Response.json({ status: "recorded", requestId: first.requestId }));
  await act(async () => resume.click());
  expect(fetcher.mock.calls[2]?.[0]).toBe("/api/policy-workflow/resume-delivery");
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual(first);
  expect(resume.disabled).toBe(true);
  expect(host.textContent).toContain("Draft delivery requested");
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("requires a separate confirmation to close delivery on an old revision", async () => {
  const offer = "f".repeat(64);
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      historical: true,
      recordedStatus: "approved",
      draftRetirement: { offer, reason: "superseded", missingCount: 2 },
    }),
  );
  await render();
  const summary = [...host.querySelectorAll("summary")].find(
    (n) => n.textContent === "Close pending draft delivery",
  )!;
  expect(summary.closest("details")?.open).toBe(false);
  await act(async () => summary.click());
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(button("Run again")).toBeUndefined();
  fetcher.mockImplementationOnce(async (_url, init) =>
    Response.json({
      status: "recorded",
      requestId: JSON.parse(String(init?.body)).requestId,
    }),
  );
  await act(async () => button("Confirm close delivery").click());
  expect(fetcher.mock.calls[1]?.[0]).toBe("/api/policy-workflow/retire-delivery");
  expect(host.textContent).toContain("Existing files were kept. No solve started.");
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
const consentView = (minutes?: number) => ({
  grant: minutes
    ? {
        caseMonth: "2027-01",
        preferredSeconds: minutes * 60,
        maximumSeconds: minutes * 60,
        expiresAt: "2099-02-01T00:00:00.000Z",
      }
    : null,
});
const withConsent = (status: "approved" | "pending", minutes?: number) =>
  Response.json({ ...row, status, timedRunAvailable: true, rerunConsent: consentView(minutes) });
async function enterMinutes(value: string) {
  const input = host.querySelector<HTMLInputElement>("input[type=number]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function acceptRun(url: Parameters<typeof fetch>[0], request?: RequestInit) {
  expect(url).toBe("/api/policy-workflow/run");
  const body = JSON.parse(String(request?.body));
  return Promise.resolve(
    Response.json({
      id: row.id,
      digest: row.digest,
      status: "approved",
      requestId: body.requestId,
      queued: true,
    }),
  );
}
it("records approval and requests the selected duration without a second chat question", async () => {
  fetcher.mockResolvedValueOnce(timed());
  await render();
  await confirm();
  await enterMinutes("60");
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Approve and run").click());
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({
    approve: { confirmed: true },
    botId: row.botId,
    id: row.id,
    digest: row.digest,
    minutes: 60,
  });
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Run requested");
});
it("keeps a blocked rule review pending without a chat follow-up or a second request", async () => {
  fetcher.mockResolvedValueOnce(timed());
  await render();
  await confirm();
  await enterMinutes("15");
  fetcher.mockResolvedValueOnce(Response.json({ code: "ROSTER_RULES_PENDING" }, { status: 409 }));
  await act(async () => button("Approve and run").click());
  expect(host.textContent).toContain("rule changes still need review");
  expect(host.textContent).not.toContain("Policy change recorded");
  expect(button("Reject").disabled).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("distinguishes a busy job from a queued approval and keeps the chosen duration", async () => {
  fetcher.mockResolvedValueOnce(timed());
  await render();
  await confirm();
  await enterMinutes("15");
  fetcher.mockResolvedValueOnce(Response.json({ code: "ROSTER_BUSY" }, { status: 409 }));
  await act(async () => button("Approve and run").click());
  expect(host.textContent).toContain("No new run was queued");
  expect(host.textContent).not.toContain("Policy change recorded");
  fetcher.mockImplementationOnce(async (_, req) =>
    Response.json({
      id: row.id,
      digest: row.digest,
      status: "approved",
      requestId: JSON.parse(String(req?.body)).requestId,
      queued: true,
      waiting: true,
    }),
  );
  await act(async () => button("Approve and run").click());
  expect(host.textContent).toContain("Queued behind the current reply");
  expect(fetcher.mock.calls[2]?.[1]?.body).toEqual(fetcher.mock.calls[1]?.[1]?.body);
});
it("can approve only, even with a duration entered, without resuming the agent", async () => {
  fetcher.mockResolvedValueOnce(timed());
  await render();
  await confirm();
  await enterMinutes("60");
  fetcher.mockResolvedValueOnce(reply("approved"));
  await act(async () => button("Approve only").click());
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Policy change recorded");
});
it.each(["Approve only", "Approve and run"])(
  "records the optional rerun limit in the same request as %s",
  async (action) => {
    fetcher.mockResolvedValueOnce(withConsent("pending"));
    await render();
    const consent = () => host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[0]!;
    expect(consent().checked).toBe(false);
    expect(host.querySelectorAll("input[type=checkbox]")).toHaveLength(2);
    await enterMinutes("60");
    await act(async () => consent().click());
    expect(consent().checked).toBe(true);
    await enterMinutes("15");
    expect(consent().checked).toBe(false);
    await act(async () => consent().click());
    await act(async () =>
      host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1]!.click(),
    );
    if (action === "Approve only") fetcher.mockResolvedValueOnce(reply("approved"));
    else fetcher.mockImplementationOnce(acceptRun);
    fetcher.mockResolvedValueOnce(withConsent("approved", 15));
    await act(async () => button(action).click());
    const body = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
    expect(body.approve?.delegation ?? body.delegation).toEqual({
      preferredSeconds: 900,
      maximumSeconds: 900,
    });
    expect(fetcher.mock.calls[2]?.[1]?.method).toBe("GET");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("Saved chat rerun limit: 15 min");
    expect(rpc.threads.followUp).not.toHaveBeenCalled();
    expect(host.textContent?.includes("Run requested")).toBe(action === "Approve and run");
  },
);
it("changes and revokes the grant without running, and keeps a manual run one-off", async () => {
  fetcher.mockResolvedValueOnce(withConsent("approved", 60));
  await render();
  expect(button("Update rerun limit").disabled).toBe(true);
  await enterMinutes("20");
  fetcher.mockResolvedValueOnce(reply("approved", { rerunConsent: consentView(20) }));
  await act(async () => button("Update rerun limit").click());
  expect(fetcher.mock.calls[1]?.[0]).toBe("/api/policy-workflow/delegation");
  expect(host.textContent).toContain("Saved chat rerun limit: 20 min");
  await enterMinutes("7");
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Run again").click());
  const body = JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body));
  expect(body).toMatchObject({ minutes: 7 });
  expect(body).not.toHaveProperty("delegation");
  expect(body).not.toHaveProperty("approve");
  expect(host.textContent).toContain("Saved chat rerun limit: 20 min");
  fetcher.mockResolvedValueOnce(reply("approved", { rerunConsent: consentView() }));
  await act(async () => button("Revoke rerun limit").click());
  expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body)).settings).toBeNull();
  expect(button("Revoke rerun limit")).toBeUndefined();
});
it("reuses approval, keeps the nonce after an unclear reply, and gives the next run its own nonce", async () => {
  fetcher.mockResolvedValueOnce(timed("approved"));
  await render();
  expect(button("Run again").disabled).toBe(false);
  await enterMinutes("1441");
  expect(button("Run again").disabled).toBe(true);
  await enterMinutes("10");
  fetcher.mockRejectedValueOnce(new Error("disconnected")).mockImplementationOnce(acceptRun);
  await act(async () => button("Run again").click());
  await act(async () => button("Run again").click());
  const first = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  const repeated = JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body));
  expect(repeated).toEqual(first);
  expect(button("Run again").disabled).toBe(true);
  await enterMinutes("15");
  expect(button("Run again").disabled).toBe(true);
  fetcher.mockResolvedValueOnce(timed("approved"));
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Refresh run status"]')!.click(),
  );
  expect(host.querySelector<HTMLInputElement>("input[type=number]")!.value).toBe("15");
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Run again").click());
  expect(JSON.parse(String(fetcher.mock.calls[4]?.[1]?.body)).requestId).not.toBe(first.requestId);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("displays the checked differences and runs once with a suggested time without editing", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      timedRunAvailable: true,
      rerunConsent: consentView(),
      review: { ...row.review, purpose: "rule_change", suggestedMinutes: 15 },
      ruleChanges: [
        {
          id: "day_off",
          before: { required: false, text: "Require: one rest day" },
          after: { required: true, text: "Require: two rest days" },
        },
      ],
    }),
  );
  await render();
  const comparisons = host.querySelector("details");
  expect(comparisons?.open).toBe(false);
  expect([...host.querySelectorAll("dd")].map((d) => d.textContent)).toEqual([
    "Preferenceone rest day",
    "Requiredtwo rest days",
  ]);
  expect(host.querySelector("input[type=number]")?.closest("details")?.open).toBe(false);
  expect(host.textContent).toContain("Suggested limit: 15 min");
  expect(button("Approve and run").disabled).toBe(true);
  await act(async () =>
    host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1]!.click(),
  );
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Approve and run").click());
  const body = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(body.minutes).toBe(15);
  expect(body.approve).toEqual({ confirmed: true });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("bounds an AI suggestion at the deployment ceiling and keeps approval separate", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      timedRunAvailable: true,
      maximumMinutes: 10,
      review: { ...row.review, suggestedMinutes: 30 },
    }),
  );
  await render();
  expect(host.textContent).toContain("Suggested limit: 10 min");
  await confirm();
  fetcher.mockResolvedValueOnce(reply("approved"));
  await act(async () => button("Approve only").click());
  expect(fetcher.mock.calls[1]?.[0]).toBe("/api/policy-workflow/decide");
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("blocks a superseded review even after entering a time manually", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      timedRunAvailable: true,
      status: "approved",
      hints: { currentForReruns: false },
    }),
  );
  await render();
  await enterMinutes("30");
  expect(button("Run again").disabled).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("carries a manager duration through approval without turning a timing estimate into consent", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      timedRunAvailable: true,
      review: { ...row.review, suggestedMinutes: 10 },
      hints: { requestedMinutes: 60, lastElapsedSeconds: 45 },
    }),
  );
  await render();
  expect(host.querySelector<HTMLInputElement>("input[type=number]")!.value).toBe("60");
  expect(button("Approve and run").disabled).toBe(true);
  await confirm();
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Approve and run").click());
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).minutes).toBe(60);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("does not present a finished request as a new run when its reply is replayed", async () => {
  fetcher.mockResolvedValueOnce(timed("approved"));
  await render();
  await enterMinutes("10");
  fetcher.mockImplementationOnce(async (_, req) =>
    reply("approved", {
      requestId: JSON.parse(String(req?.body)).requestId,
      queued: false,
      alreadyEnded: true,
    }),
  );
  await act(async () => button("Run again").click());
  expect(host.textContent).toContain("Previous request ended");
  expect(host.textContent).not.toContain("Run requested");
  expect(button("Run again").disabled).toBe(true);
});
it("rejects a rerun acknowledgement for a different approval", async () => {
  fetcher.mockResolvedValueOnce(timed("approved"));
  await render();
  await enterMinutes("10");
  fetcher.mockImplementationOnce(async (_, request) =>
    reply("approved", {
      queued: true,
      digest: "e".repeat(64),
      requestId: JSON.parse(String(request?.body)).requestId,
    }),
  );
  await act(async () => button("Run again").click());
  expect(host.textContent).toContain("Request not confirmed");
  expect(host.textContent).not.toContain("Run requested");
});
it("keeps an active timed request disabled on refresh, even if the manager changes the next limit", async () => {
  const active = {
    ...row,
    status: "approved",
    timedRunAvailable: true,
    hints: { lastMinutes: 60, activeRun: true },
  };
  fetcher.mockResolvedValueOnce(Response.json(active));
  await render();
  expect(button("Run again").disabled).toBe(true);
  await enterMinutes("10");
  expect(button("Run again").disabled).toBe(true);
  fetcher.mockResolvedValueOnce(
    Response.json({ ...active, hints: { lastMinutes: 60, activeRun: false } }),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Refresh run status"]')!.click(),
  );
  expect(button("Run again").disabled).toBe(false);
});
it("opts in without a solve and preserves the default after a single override", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      status: "approved",
      timedRunAvailable: true,
      hints: {
        lastMinutes: 60,
        lastElapsedSeconds: 60.38,
        sampleCount: 4,
        medianSeconds: 42.8,
      },
    }),
  );
  await render();
  expect(host.textContent).toContain("Last solve: 61 s");
  const toggle = host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  expect(toggle.checked).toBe(false);
  fetcher.mockResolvedValueOnce(reply("approved", { minutes: 60 }));
  await act(async () => toggle.click());
  expect(fetcher.mock.calls[1]?.[0]).toBe("/api/policy-workflow/preference");
  expect(toggle.checked).toBe(true);
  await enterMinutes("10");
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Run again").click());
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body)).minutes).toBe(10);
  expect(host.textContent).toContain("10 min limit");
  expect(host.querySelector<HTMLInputElement>("input[type=number]")!.value).toBe("60");
  fetcher.mockResolvedValueOnce(reply("approved", { minutes: null }));
  await act(async () => toggle.click());
  expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body)).minutes).toBeNull();
  expect(toggle.checked).toBe(false);
});
it("leaves a suspended default removable without suggesting an over-limit run", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      status: "approved",
      timedRunAvailable: true,
      maximumMinutes: 10,
      hints: { defaultMinutes: 60 },
    }),
  );
  await render();
  expect(host.textContent).toContain("60 min (paused)");
  expect(button("Run again").disabled).toBe(true);
  fetcher.mockResolvedValueOnce(reply("approved", { minutes: null }));
  await act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).minutes).toBeNull();
  expect(host.textContent).not.toContain("(paused)");
});
it("suggests a previous limit without treating it as permission for a new review", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      timedRunAvailable: true,
      hints: { lastElapsedSeconds: 49, defaultMinutes: 20, lastMinutes: 60 },
    }),
  );
  await render();
  expect(button("Approve and continue")).toBeUndefined();
  expect(button("Approve only")).toBeTruthy();
  expect(host.textContent).toContain("Suggested limit: 60 min");
  expect(host.querySelector<HTMLInputElement>("input[type=number]")!.value).toBe("60");
  expect(button("Approve and run").disabled).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("approves without generating a chat instruction", async () => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(reply("approved"));
  await act(async () => button("Approve only").click());
  const request = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(request).toEqual({ id: row.id, digest: row.digest, decision: "approve", confirmed: true });
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Policy change recorded");
  expect(host.textContent).not.toContain("Continuation requested");
  expect(host.querySelector("details")!.open).toBe(false);
  expect(host.querySelector("button")).toBeNull();
});
it("does not resume after rejection", async () => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(reply("rejected"));
  await act(async () => button("Reject").click());
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Status: rejected");
});
it.each([
  ["stale", {}],
  ["approved", { digest: "f".repeat(64) }],
  ["approved", { id: "f".repeat(64) }],
])("does not resume an unconfirmed response %s %j", async (status, extra) => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(reply(status as string, extra));
  await act(async () => button("Approve only").click());
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Decision not confirmed");
});
it("does not fall back to chat if a direct host is unavailable", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({ ...row, runUnavailable: true, timedRunAvailable: false }),
  );
  await render();
  expect(host.textContent).toContain("Automatic running is unavailable");
  expect(button("Approve and run")).toBeUndefined();
  await confirm();
  fetcher.mockResolvedValueOnce(reply("approved"));
  await act(async () => button("Approve only").click());
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("chooses a finite limit from matching completions, displays it and submits once", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...row,
      timedRunAvailable: true,
      hints: { medianSeconds: 480, sampleCount: 3 },
    }),
  );
  await render();
  expect(host.textContent).toContain("Suggested limit: 10 min");
  await confirm();
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Approve and run").click());
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).minutes).toBe(10);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it.each(["historical", "rejected", "older", "unchanged"])(
  "refreshes a pending decision at turn end: %s",
  async (outcome) => {
    const show = (running: boolean) =>
      act(async () =>
        root.render(<PolicyOwnerCard botId="b" reviewId={row.id} running={running} />),
      );
    fetcher.mockResolvedValueOnce(timed());
    await show(true);
    await confirm();
    expect(button("Approve and run").disabled).toBe(false);
    fetcher.mockResolvedValueOnce(
      Response.json({
        ...row,
        timedRunAvailable: outcome !== "older",
        hints: { currentForReruns: outcome !== "older" },
        ...(outcome === "historical" ? { historical: true, recordedStatus: "pending" } : {}),
        ...(outcome === "rejected" ? { status: "rejected" } : {}),
      }),
    );
    await show(false);
    if (outcome === "unchanged") {
      expect(button("Approve and run").disabled).toBe(false);
    } else {
      expect(button("Approve and run")).toBeUndefined();
      if (outcome === "older") {
        expect(button("Approve only").disabled).toBe(true);
        expect(button("Reject").disabled).toBe(true);
        await confirm();
        expect(button("Reject").disabled).toBe(false);
      } else {
        expect(button("Reject")).toBeUndefined();
      }
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(rpc.threads.followUp).not.toHaveBeenCalled();
  },
);

it("follows exception application to an unconfirmed outcome without another decision or turn", async () => {
  const event = async (running: boolean, status: string) => {
    fetcher.mockResolvedValueOnce(
      Response.json({ ...row, status, review: { ...row.review, purpose: "bounded_exception" } }),
    );
    await act(async () =>
      root.render(<PolicyOwnerCard botId="b" reviewId={row.id} running={running} />),
    );
  };
  await event(true, "applying");
  expect(host.textContent).toContain("Applying the rule exception");
  await event(false, "needs_attention");
  expect(host.textContent).toContain("Could not confirm");
  expect(host.textContent).not.toContain("needs_attention");
  expect(host.querySelector("input")).toBeNull();
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("renders direct run progress on thread activity without sending another turn", async () => {
  const event = async (running: boolean, runPhase: string) => {
    fetcher.mockResolvedValueOnce(
      Response.json({
        ...row,
        status: "approved",
        timedRunAvailable: true,
        runPhase,
        hints: { activeRun: running },
      }),
    );
    await act(async () =>
      root.render(<PolicyOwnerCard botId="b" reviewId={row.id} running={running} />),
    );
  };
  await event(true, "monitoring");
  expect(host.textContent).toContain("Monitoring the roster");
  expect(button("Run again").disabled).toBe(true);
  await event(false, "delivered");
  expect(host.textContent).toContain("Verified files attached");
  expect(button("Run again").disabled).toBe(false);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("never continues when approval fails or the review has expired", async () => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(new Response("{}", { status: 409 }));
  await act(async () => button("Approve only").click());
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(
    new Response(JSON.stringify({ ...row, expiresAt: "2000-01-01T00:00:00Z" })),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Refresh approval"]')!.click(),
  );
  await confirm();
  expect(button("Approve only").disabled).toBe(true);
  expect(button("Reject").disabled).toBe(true);
  await act(async () => button("Reject").click());
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it("never leaks another bot review and never resumes automatically after approval", async () => {
  fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ ...row, botId: "other" })));
  await render();
  expect(host.textContent).not.toContain("corrected meaning");
  expect(host.textContent).toContain("unavailable");
});
it("collapses approved revisions on reload without another approval or continuation action", async () => {
  fetcher.mockResolvedValue(new Response(JSON.stringify({ ...row, status: "approved" })));
  await render();
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.querySelector("details")!.open).toBe(false);
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector("input")).toBeNull();
  expect(host.querySelector("summary")!.textContent).toBe("Policy change recorded");
  expect(host.textContent).toContain("corrected meaning");
  expect(host.textContent).not.toContain("Status: approved");
});
it.each(["pending", "approved", "checked", "rejected"])(
  "removes historical %s cards in manager-chat mode without enqueueing work",
  async (status) => {
    fetcher.mockResolvedValue(
      new Response(JSON.stringify({ ...row, status, approvalMode: "manager_chat" })),
    );
    await render();
    expect(host.innerHTML).toBe("");
    expect(rpc.threads.followUp).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
