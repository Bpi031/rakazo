// @vitest-environment jsdom
import type { CallRequestSubmitted } from "@rakazo/contracts";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallRequestApiError, callRequestApi, groupCallRequests } from "../lib/call-requests";
import { DoctorCallRequestsPage } from "./CallRequests";
import { MonthRequests } from "./call-requests/MonthRequests";
import { CallRequestPortalSettings } from "./call-requests/PortalSettings";
import { submissionTime } from "./call-requests/submission-time";

vi.mock("../lib/call-requests", async (original) => ({
  ...(await original<object>()),
  callRequestApi: vi.fn(),
}));

vi.mock("../lib/locale/i18n", () => ({ loadUiCatalog: async () => ({}) }));

vi.mock("@lingui/react/macro", async (original) => ({
  ...(await original<object>()),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@rakazo/ui-web", async (original) => ({
  ...(await original<object>()),
  OptionSelect: ({
    id,
    value,
    options,
    onValueChange,
  }: {
    id: string;
    value: string;
    options: Array<{ label: string; value: string }>;
    onValueChange: (value: string) => void;
  }) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const fresh: CallRequestSubmitted = {
  request: {
    id: "own-request",
    name: "Doctor One",
    date: "2026-12-25",
    kind: "prefer_round",
    submittedAt: "2026-11-30T13:00:00.000Z",
  },
  withdrawalToken: "a".repeat(64),
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  notifyManager.setScheduler((callback) => callback());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.mocked(callRequestApi).mockReset();
});

it("waits for the manager's current workspace before enabling submission links", async () => {
  vi.mocked(callRequestApi).mockResolvedValue({
    portal: { id: "current", spaceId: "clinic", spaceName: "Example Clinic", username: "Example" },
  });
  const client = new QueryClient();
  const render = (spaceId?: string) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CallRequestPortalSettings spaceId={spaceId} />
        </QueryClientProvider>,
      ),
    );
  const link = () =>
    Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Copy guest link"),
    );
  await render();
  expect(link()?.disabled).toBe(true);
  await render("clinic");
  expect(link()?.disabled).toBe(false);
});

async function change(selector: string, value: string) {
  const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  const select = field instanceof HTMLSelectElement;
  await act(async () => {
    const prototype = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}

async function submit() {
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

async function signInGuest() {
  const server = vi.mocked(callRequestApi);
  await act(async () =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <DoctorCallRequestsPage portalId="clinic" />
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
  expect(server).not.toHaveBeenCalled();
  await change("#doctor-portal-username", "clinic");
  await change("#doctor-portal-password", "example-password");
  await submit();
}

async function submitGuestRequest(outcome: "submitted" | "missing") {
  const server = vi.mocked(callRequestApi);
  server.mockImplementation(async (path) => {
    if (path.endsWith("/sign-in")) return { sessionToken: "doctor-session" };
    if (path.endsWith("/doctor")) return { state: "registered", name: "Doctor One" };
    if (path.endsWith("/register"))
      return { state: "registered", name: "Doctor One", corpId: "DOC1" };
    if (path.endsWith("/requests")) {
      if (outcome === "missing") throw new CallRequestApiError("Unknown Corp ID", 404);
      return fresh;
    }
    throw new Error("Unexpected call");
  });
  await signInGuest();
  await change("#call-corp-id", "DOC1");
  await change("#call-email", "doc@example.test");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  await act(async () => host.querySelector<HTMLElement>("#call-confirm-name")!.click());
  await submit();
  expect(server).toHaveBeenCalledWith(
    "/clinic/register",
    expect.objectContaining({
      sessionToken: "doctor-session",
      body: { corpId: "DOC1", email: "doc@example.test", confirmedName: "Doctor One" },
    }),
  );
  expect(host.querySelector("#call-corp-id")).toBeNull();
  await change("#call-date", "2026-12-25");
  await change("#call-kind", "prefer_round");
  await submit();
}

it("leaves a new guest waiting for manager approval without showing either request form", async () => {
  const server = vi.mocked(callRequestApi);
  server.mockImplementation(async (path) => {
    if (path.endsWith("/sign-in")) return { sessionToken: "doctor-session" };
    if (path.endsWith("/doctor")) return { state: "missing" };
    if (path.endsWith("/register"))
      return { state: "unverified", name: "New Doctor", corpId: "NEW" };
    throw new Error("Unexpected call");
  });
  await signInGuest();
  await change("#call-corp-id", "new");
  await change("#call-email", "new@example.test");
  await change("#call-name", "New Doctor");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  await act(async () => host.querySelector<HTMLElement>("#call-confirm-name")!.click());
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
  await submit();
  expect(server).toHaveBeenLastCalledWith(
    "/clinic/register",
    expect.objectContaining({
      body: { corpId: "NEW", email: "new@example.test", confirmedName: "New Doctor" },
    }),
  );
  expect(host.textContent).toContain("Awaiting manager verification");
  expect(host.querySelector('form,[role="tab"]')).toBeNull();
});

it("discards a name confirmation on a changed lookup and clears guest fields on expiry", async () => {
  const server = vi.mocked(callRequestApi);
  let named = "Doctor One";
  server.mockImplementation(async (path) => {
    if (path.endsWith("/sign-in")) return { sessionToken: "doctor-session" };
    if (path.endsWith("/doctor")) return { state: "registered", name: named };
    if (path.endsWith("/register")) {
      if (named === "Doctor Two") throw new CallRequestApiError("Expired", 401);
      named = "Doctor Two";
      throw new CallRequestApiError("Review the new name", 409, "identity_changed");
    }
    throw new Error("Unexpected call");
  });
  await signInGuest();
  await change("#call-corp-id", "DOC1");
  await change("#call-email", "doc@example.test");
  await act(async () => host.querySelector<HTMLElement>("#call-confirm-name")!.click());
  await submit();
  expect(host.textContent).toContain("Doctor Two");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  await act(async () => host.querySelector<HTMLElement>("#call-confirm-name")!.click());
  await submit();
  expect(host.querySelector("#call-email")).toBeNull();
  expect(host.textContent).toContain("Your session ended");
  expect(host.querySelector<HTMLInputElement>("#doctor-portal-password")?.value).toBe("");
});

it("directs a guest to the manager if a previously matched Corp ID disappears before submission", async () => {
  await submitGuestRequest("missing");
  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("ask your manager");
  expect(alert?.querySelector("a")).toBeNull();
  expect(host.textContent).not.toContain("Doctor One");
  expect(host.querySelector("form")).toBeNull();
});

it("discards the login and private request details in the back-forward cache", async () => {
  await submitGuestRequest("submitted");
  const log = host.querySelector("section")!;
  expect(log.textContent).toContain("Doctor One");
  expect(log.textContent).toContain("2026-12-25");
  expect(log.textContent).toContain("Withdraw");

  await act(async () => window.dispatchEvent(new Event("pagehide")));

  expect(host.querySelector("section")).toBeNull();
  expect(host.querySelector<HTMLInputElement>("#doctor-portal-password")?.value).toBe("");
  expect(host.textContent).not.toContain(fresh.withdrawalToken);
});

it("offers each matching request only inside its expanded month-table row", async () => {
  const row = {
    id: "a",
    corpId: "D1",
    name: "A",
    date: "2031-02-03",
    kind: "no_call" as const,
    submittedAt: "2031-01-01T08:00:00Z",
  };
  const render = (rows: (typeof row)[], notice: null | { row: typeof row; remaining: number }) =>
    act(async () =>
      root.render(
        <MonthRequests
          groups={groupCallRequests(rows)}
          removeButton={(item) => (
            <button type="button" data-request={item.id}>
              Exclude
            </button>
          )}
          renderKind={() => "No call"}
          notice={notice}
        />,
      ),
    );
  await render([row, { ...row, id: "b" }], null);
  expect(host.querySelectorAll("button")).toHaveLength(2);
  expect(host.querySelectorAll("td:last-child button")).toHaveLength(0);
  expect(host.querySelector("details")?.open).toBe(false);
  expect(host.textContent).toContain("2 submissions");
  await render([row], { row, remaining: 1 });
  expect(host.querySelector("details")).toBeNull();
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("1 submission remains");
  expect(host.textContent).not.toContain("choose again");
  await render([], { row, remaining: 0 });
  expect(host.querySelector("table")).toBeNull();
  expect(host.textContent).toContain("No submissions remain");
});

it("adds seconds and milliseconds only when matching submissions need them", () => {
  const rows = (times: string[]) =>
    times.map((time) => ({ submittedAt: `2031-01-01T08:${time}Z` }));
  const minutes = rows(["00:00.000", "01:00.000"]),
    seconds = rows(["00:01.000", "00:02.000"]),
    millis = rows(["00:01.001", "00:01.002"]);
  for (const group of [minutes, seconds, millis]) {
    const time = submissionTime(group, "en");
    expect(time.format(new Date(group[0]!.submittedAt))).not.toBe(
      time.format(new Date(group[1]!.submittedAt)),
    );
  }
  expect(submissionTime(minutes, "en").format(new Date(minutes[0]!.submittedAt))).not.toMatch(
    /\.\d{3}/,
  );
});
