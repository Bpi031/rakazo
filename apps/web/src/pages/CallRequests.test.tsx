// @vitest-environment jsdom
import type { CallRequestSubmitted } from "@rakazo/contracts";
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

it("discards private request details if the document is put into the back-forward cache", async () => {
  const server = vi.mocked(callRequestApi);
  server.mockImplementation(async (path) =>
    path.endsWith("/requests") ? fresh : { requests: [] },
  );
  await act(async () =>
    root.render(
      <StrictMode>
        <DoctorCallRequestsPage spaceId="clinic" />
      </StrictMode>,
    ),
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

  expect(log.textContent).toContain("Doctor One");
  expect(log.querySelector("time")?.dateTime).toBe(fresh.request.submittedAt);
  expect(log.textContent).not.toContain("2026-12-25");
  expect(log.textContent).not.toContain("Withdraw");
  expect(log.textContent).not.toContain(fresh.withdrawalToken);
});
