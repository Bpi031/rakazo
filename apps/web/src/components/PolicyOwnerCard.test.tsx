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
    (b) => b.textContent === "Approve and continue",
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
it("reuses approval, keeps the nonce after an unclear reply, and gives the next run its own nonce", async () => {
  fetcher.mockResolvedValueOnce(timed("approved"));
  await render();
  expect(button("Run again").disabled).toBe(true);
  await enterMinutes("1441");
  expect(button("Run again").disabled).toBe(true);
  await enterMinutes("10");
  fetcher.mockRejectedValueOnce(new Error("disconnected")).mockImplementationOnce(acceptRun);
  await act(async () => button("Run again").click());
  await act(async () => button("Run again").click());
  const first = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  const repeated = JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body));
  expect(repeated).toEqual(first);
  await enterMinutes("10");
  fetcher.mockImplementationOnce(acceptRun);
  await act(async () => button("Run again").click());
  expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body)).requestId).not.toBe(first.requestId);
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
});
it("approves with the existing session and continues once using the same review nonce", async () => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(reply("approved"));
  await act(async () => button("Approve and continue").click());
  const request = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(request).toEqual({ id: row.id, digest: row.digest, decision: "approve", confirmed: true });
  expect(rpc.threads.followUp).toHaveBeenCalledTimes(1);
  expect(rpc.threads.followUp).toHaveBeenCalledWith(
    expect.objectContaining({ clientNonce: "policy-approval:" + row.id }),
  );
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
  await act(async () => button("Approve and continue").click());
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Decision not confirmed");
});
it("preserves an approved receipt and offers idempotent recovery if enqueue fails", async () => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(reply("approved"));
  vi.mocked(rpc.threads.followUp).mockRejectedValueOnce(Error("connection lost"));
  await act(async () => button("Approve and continue").click());
  expect(host.textContent).toContain("Approval recorded. Continuation not confirmed");
  await act(async () => button("Continue in chat").click());
  expect(rpc.threads.followUp).toHaveBeenCalledTimes(2);
  expect(vi.mocked(rpc.threads.followUp).mock.calls[0]![0]).toEqual(
    vi.mocked(rpc.threads.followUp).mock.calls[1]![0],
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(host.querySelector("button")).toBeNull();
});
it("never continues when approval fails or the review has expired", async () => {
  await render();
  await confirm();
  fetcher.mockResolvedValueOnce(new Response("{}", { status: 409 }));
  await act(async () => button("Approve and continue").click());
  expect(rpc.threads.followUp).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(
    new Response(JSON.stringify({ ...row, expiresAt: "2000-01-01T00:00:00Z" })),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Refresh approval"]')!.click(),
  );
  expect(button("Approve and continue").disabled).toBe(true);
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
