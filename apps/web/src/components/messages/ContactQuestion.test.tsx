// @vitest-environment jsdom

import type { ToolQuestion } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { strToU8, zipSync } from "fflate";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { ToolQuestionCard } from "./ToolQuestionCard";

const { get, answer, api } = vi.hoisted(() => ({ get: vi.fn(), answer: vi.fn(), api: vi.fn() }));
vi.mock("../../lib/query/rpc", async (original) => ({
  ...(await original<object>()),
  rpcForSpace: (space: string) => ({
    artifacts: { get: (input: unknown) => get(space, input) },
    threads: { answerToolQuestion: answer },
  }),
}));
vi.mock("../../pages/hospital/api", async (original) => ({
  ...(await original<object>()),
  hospitalApi: api,
}));
function workbook(headings: string[], values: string[], invalid?: string[]) {
  const row = (n: number, cells: string[]) =>
    `<row r="${n}">${cells.map((v, i) => `<c r="${"ABCDEFG"[i]}${n}" t="inlineStr"><is><t>${v}</t></is></c>`).join("")}</row>`;
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const bytes = zipSync({
    "xl/workbook.xml": strToU8(
      `<workbook xmlns:r="${rel}"><sheets><sheet name="Roster" r:id="s"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships><Relationship Id="s" Type="${rel}/worksheet" Target="worksheets/data.xml"/></Relationships>`,
    ),
    "xl/worksheets/data.xml": strToU8(
      `<worksheet><sheetData>${row(2, headings)}${row(3, values)}${invalid ? row(7, invalid) : ""}</sheetData></worksheet>`,
    ),
  });
  return { contentBase64: Buffer.from(bytes).toString("base64") };
}
vi.mock("@lingui/react/macro", async (original) => ({
  ...(await original<object>()),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../lib/locale/i18n", () => ({ loadUiCatalog: async () => ({}) }));

const proposal = {
  draftId: "draft",
  reviewKey: "private-key",
  month: "2027-01",
  missing: [],
  returned: [],
  rows: [
    {
      corpId: "001",
      name: "Doctor One",
      isNew: true,
      fields: [{ field: "name", before: "", after: "Doctor One" }],
    },
  ],
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  notifyManager.setScheduler((callback) => callback());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient();
  get.mockResolvedValue(
    workbook(
      [
        "Full Name (English)",
        "Short Name (English)",
        "Post",
        "CMS Code",
        "Priority",
        "Rotate Out",
        "Team",
      ],
      ["Doctor One", "", "", "001"],
      ["Doctor Two"],
    ),
  );
  api.mockImplementation(async (action) => {
    if (action === "directory")
      return { spaceId: "clinic", revision: 2, canManageDirectory: true, doctors: [] };
    if (action === "chatContacts") return proposal;
    throw new Error("Unexpected action");
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function render({
  status = "pending",
  canAnswer = true,
  group = false,
  space = "clinic",
  review = {},
}: {
  status?: "pending" | "accepted" | "declined" | "expired";
  canAnswer?: boolean;
  group?: boolean;
  space?: string;
  review?: Partial<ToolQuestion["contactReview"]>;
} = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value="manager">
          <SpaceRpcProvider spaceId={space}>
            <ToolQuestionCard
              messageId="message"
              target={group ? { groupId: "group" } : { botId: "bot" }}
              canAnswer={canAnswer}
              block={{
                kind: "tool_question",
                status,
                publicKey: "",
                expiresAt: "2030-01-01",
                question: {
                  source: "Contacts",
                  message: "Review",
                  fields: [],
                  contactReview: { requestId: "request", ...review },
                },
              }}
            />
          </SpaceRpcProvider>
        </QueryUserProvider>
      </QueryClientProvider>,
    );
    await import("./ContactQuestion");
  });
}

function button(label: string) {
  const el = Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(label),
  );
  if (!el) throw new Error(`Missing button: ${label} in ${host.textContent}`);
  return el;
}

it("never opens generic acceptance, fetches a preview or exposes changes for a group, observer or expired question", async () => {
  for (const props of [{ group: true }, { canAnswer: false }, { status: "expired" as const }]) {
    await render(props);
    expect(host.querySelector("button")).toBeNull();
  }
  expect(api).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

it("requires the roster month, only sends valid rows and allows decline without a contact write", async () => {
  await render({ review: { artifactId: "sheet", fileName: "List.xlsx" } });
  expect(api).not.toHaveBeenCalled();
  const field = host.querySelector<HTMLInputElement>('input[type="month"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "2027-01",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(get).toHaveBeenCalledWith("clinic", { artifactId: "sheet", botId: "bot" });
  expect(api).toHaveBeenLastCalledWith(
    "chatContacts",
    {
      requestId: "request",
      messageId: "message",
      workbook: {
        revision: 2,
        month: "2027-01",
        scope: "full",
        skippedCodes: [],
        skippedCount: 1,
        changes: [expect.objectContaining({ corpId: "001", participation: "In" })],
      },
    },
    expect.objectContaining({ spaceId: "clinic" }),
  );
  expect(host.textContent).toContain("Excluded Excel row numbers: 7");
  expect(host.textContent).not.toContain("private-key");
  await act(async () => button("Decline").click());
  expect(answer).toHaveBeenCalledWith({ action: "decline", botId: "bot", messageId: "message" });
  expect(api).toHaveBeenCalledTimes(2);
});

it("only sends an explicitly selected deactivation and clears it on a fresh review", async () => {
  const ready = {
    ...proposal,
    rows: [],
    monthly: { status: "record", repeatFrom: "2026-12" },
    missing: [
      { corpId: "001", name: "Doctor One", consecutive: 3, deactivateId: "one" },
      { corpId: "002", name: "Doctor Two", consecutive: 2 },
    ],
  };
  api.mockResolvedValueOnce(ready);
  await render();
  const check = () => host.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!;
  expect(host.textContent).toContain("2026-12");
  expect(host.querySelectorAll("fieldset input")).toHaveLength(1);
  expect(check().checked).toBe(false);
  await act(async () => check().click());
  api.mockRejectedValueOnce(new Error("Changed"));
  await act(async () => button("Confirm and deactivate").click());
  expect(api).toHaveBeenLastCalledWith(
    "confirmContacts",
    expect.objectContaining({ deactivate: ["one"], selections: [] }),
    { spaceId: "clinic" },
  );
  api.mockResolvedValueOnce({ ...ready, reviewKey: "fresh" });
  await act(async () => button("Reload review").click());
  expect(check().checked).toBe(false);
  api.mockResolvedValueOnce({ issued: [] });
  await act(async () => button("Confirm list review").click());
  expect(api.mock.calls.at(-1)?.[1]).not.toHaveProperty("deactivate");
});

it("counts selected Guests, initial passwords and resets before confirming any changes", async () => {
  const row = (account: "guest" | "personal" | "unissued") => ({
    account,
    corpId: account,
    name: account,
    isNew: false,
    fields: [{ field: "team", before: "A", after: "B" }],
  });
  api.mockResolvedValueOnce({
    ...proposal,
    rows: [
      proposal.rows[0],
      row("guest"),
      row("unissued"),
      { ...row("personal"), resetPassword: true },
    ],
  });
  await render();
  expect(host.textContent).toContain("New doctors 1, Guests 1, Temporary passwords 2");
  const check = (label: string) =>
    Array.from(host.querySelectorAll("label"))
      .find((node) => node.textContent?.includes(label))!
      .querySelector<HTMLInputElement>("input")!;
  await act(async () => check("Rotating doctor").click());
  expect(host.textContent).toContain("New doctors 1, Guests 2, Temporary passwords 1");
  await act(async () => check("Reset password").click());
  expect(host.textContent).toContain("New doctors 1, Guests 2, Temporary passwords 2");
  await act(async () => check("unissued").click());
  expect(host.textContent).toContain("New doctors 1, Guests 2, Temporary passwords 1");
  expect(api).toHaveBeenCalledTimes(1);
});

it("shows how to recover a lost response even after the chat question closed", async () => {
  await render();
  api.mockRejectedValueOnce(new TypeError("network"));
  await act(async () => button("Confirm changes").click());
  expect(button("Confirm changes").disabled).toBe(true);
  expect(host.textContent).toContain("The changes may have been saved.");
  await render({ status: "accepted", canAnswer: false });
  expect(host.textContent).toContain("reset them individually in Doctor accounts");
  expect(api).toHaveBeenCalledTimes(2);
});

it("keeps the one-time password through a run update and discards it on a space change", async () => {
  await render();
  expect(api).toHaveBeenCalledWith(
    "chatContacts",
    { requestId: "request", messageId: "message" },
    expect.objectContaining({ spaceId: "clinic" }),
  );
  const result = { issued: [{ doctorId: "doc", corpId: "001", password: "one-time" }] };
  const request = deferred<typeof result>();
  api.mockReturnValueOnce(request.promise);
  const confirm = button("Confirm changes");
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(api).toHaveBeenCalledTimes(2);
  expect(api).toHaveBeenLastCalledWith(
    "confirmContacts",
    {
      requestId: "request",
      draftId: "draft",
      reviewKey: "private-key",
      selections: [{ corpId: "001", fields: ["name"], rotating: false }],
    },
    { spaceId: "clinic" },
  );
  await render({ status: "accepted", canAnswer: false });
  await act(async () => request.resolve(result));
  expect(answer).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
    "one-time",
  );
  expect(JSON.stringify(client.getQueriesData({}))).not.toContain("one-time");
  await render({ status: "accepted", canAnswer: false, space: "another" });
  expect(document.querySelector('input[type="password"]')).toBeNull();
});

it("reloads a stale preview after a failure without resubmitting or showing server secrets", async () => {
  await render();
  api.mockRejectedValueOnce(new Error("private-key"));
  await act(async () => button("Confirm changes").click());
  expect(button("Confirm changes").disabled).toBe(true);
  expect(host.textContent).not.toContain("private-key");
  await act(async () => button("Reload review").click());
  expect(button("Confirm changes").disabled).toBe(false);
  expect(api.mock.calls.map((c) => c[0])).toEqual([
    "chatContacts",
    "confirmContacts",
    "chatContacts",
  ]);
  expect(answer).not.toHaveBeenCalled();
});

it("preserves only unchanged field choices when a manager reloads a conflicting review", async () => {
  const review = (team: string, reviewKey: string) => ({
    ...proposal,
    reviewKey,
    rows: [
      {
        corpId: "001",
        name: "Doctor One",
        isNew: false,
        resetPassword: true,
        fields: [
          { field: "team", before: team, after: "C" },
          { field: "priority", before: "1", after: "2" },
          { field: "position", before: "MO", after: "RS" },
        ],
      },
    ],
  });
  api.mockResolvedValueOnce(review("A", "first"));
  await render();
  const check = (label: string) =>
    Array.from(host.querySelectorAll("label"))
      .find((node) => node.textContent?.includes(label))!
      .querySelector<HTMLInputElement>("input")!;
  await act(async () => check("Priority").click());
  await act(async () => check("Reset password").click());
  api.mockRejectedValueOnce(new Error("Conflict"));
  await act(async () => button("Confirm changes").click());
  api.mockResolvedValueOnce(review("B", "second"));
  await act(async () => button("Reload review").click());
  expect(check("Team").checked).toBe(false);
  expect(check("Priority").checked).toBe(false);
  expect(check("Post").checked).toBe(true);
  expect(check("Reset password").checked).toBe(false);
  api.mockResolvedValueOnce({ issued: [] });
  await act(async () => button("Confirm changes").click());
  expect(api.mock.calls.at(-1)?.[1]).toMatchObject({
    reviewKey: "second",
    selections: [{ corpId: "001", fields: ["position"] }],
  });
});

it("stops before reading a file outside this manager's space", async () => {
  await render({ space: "other", review: { month: "2027-01", artifactId: "sheet" } });
  expect(api).toHaveBeenCalledTimes(1);
  expect(get).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

it("applies a human-confirmed custom column suggestion, never staging on inspection or after a month change", async () => {
  get.mockResolvedValue(
    workbook(
      ["Staff Ref", "Doctor Name", "Notes", "Team", "Speciality"],
      ["007", "Example", "Not a contact field", "A", "Surgery"],
    ),
  );
  await render({
    review: { month: "2027-01", artifactId: "sheet", layout: { columns: { corpId: "Staff Ref" } } },
  });
  expect(api.mock.calls.map((c) => c[0])).toEqual(["directory"]);
  expect(button("Confirm columns").disabled).toBe(false);
  await act(async () => button("Confirm columns").click());
  expect(api.mock.calls.map((c) => c[0])).toEqual(["directory", "chatContacts"]);
  expect(api.mock.calls[1]?.[1].workbook.changes).toEqual([
    { name: "Example", corpId: "007", team: "A", specialty: "Surgery" },
  ]);
  await act(async () => button("Change columns").click());
  expect(button("Confirm columns").disabled).toBe(false);
  const field = host.querySelector<HTMLInputElement>('input[type="month"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "2027-02",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Confirm columns").disabled).toBe(false);
  expect(api.mock.calls.map((c) => c[0])).toEqual(["directory", "chatContacts", "directory"]);
  expect(answer).not.toHaveBeenCalled();
});

it("keeps conflicting identity columns unselected", async () => {
  get.mockResolvedValue(
    workbook(["Staff ID", "Doctor Name", "Corp ID"], ["007", "Example", "009"]),
  );
  await render({ review: { month: "2027-01", artifactId: "sheet" } });
  expect(button("Confirm columns").disabled).toBe(true);
  expect(api.mock.calls.map((c) => c[0])).toEqual(["directory"]);
});
