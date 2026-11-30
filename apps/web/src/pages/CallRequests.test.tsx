// @vitest-environment jsdom
import type { CallRequestSubmitted } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callRequestApi } from "../lib/call-requests";
import { DoctorCallRequestsPage } from "./CallRequests";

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
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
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

it("discards the login and private request details in the back-forward cache", async () => {
  const server = vi.mocked(callRequestApi);
  server.mockImplementation(async (path) => {
    if (path.endsWith("/sign-in")) return { sessionToken: "doctor-session" };
    if (path.endsWith("/requests")) return fresh;
    return { requests: [] };
  });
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
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  await change("#call-name", "Doctor One");
  await change("#call-date", "2026-12-25");
  await change("#call-kind", "prefer_round");
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );

  const log = host.querySelector("section")!;
  expect(log.textContent).toContain("Doctor One");
  expect(log.textContent).toContain("2026-12-25");
  expect(log.textContent).toContain("Withdraw");

  await act(async () => window.dispatchEvent(new Event("pagehide")));

  expect(host.querySelector("section")).toBeNull();
  expect(host.querySelector<HTMLInputElement>("#doctor-portal-password")?.value).toBe("");
  expect(host.textContent).not.toContain(fresh.withdrawalToken);
});
