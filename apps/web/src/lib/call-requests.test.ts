import type { CallRequestRow } from "@rakazo/contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
  CallRequestApiError,
  callMonthCsv,
  callRequestApi,
  callRequestGroup,
  duplicateCallRequests,
  groupCallRequests,
} from "./call-requests";

vi.mock("./query/rpc", () => ({
  withSpaceHeaders: (headers: Headers, spaceId = "selected-space") => {
    const next = new Headers(headers);
    if (spaceId) next.set("x-rakazo-space-id", spaceId);
    return next;
  },
}));

afterEach(() => vi.unstubAllGlobals());

it("keeps public requests independent from Rakazo session credentials and Space", async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await callRequestApi("/clinic/requests", {
    body: { corpId: "LEE-01", date: "2026-12-25", kind: "prefer_round" },
    sessionToken: "doctor-session",
  });
  await callRequestApi("/manage?month=2026-12", { manager: true });
  await callRequestApi("/clinic/sign-in", { body: {} });

  const publicOptions = fetch.mock.calls[0]![1] as RequestInit;
  const managerOptions = fetch.mock.calls[1]![1] as RequestInit;
  const loginOptions = fetch.mock.calls[2]![1] as RequestInit;
  expect(loginOptions.credentials).toBe("same-origin");
  expect(new Headers(loginOptions.headers).has("authorization")).toBe(false);
  expect(new Headers(loginOptions.headers).has("x-rakazo-space-id")).toBe(false);
  expect(new Headers(publicOptions.headers).has("x-rakazo-space-id")).toBe(false);
  expect(new Headers(publicOptions.headers).get("authorization")).toBe("Bearer doctor-session");
  expect(new Headers(managerOptions.headers).get("x-rakazo-space-id")).toBe("selected-space");
  expect(new Headers(managerOptions.headers).has("authorization")).toBe(false);
  expect(publicOptions).toMatchObject({ credentials: "omit", cache: "no-store", method: "POST" });
  expect(managerOptions).toMatchObject({
    credentials: "include",
    cache: "no-store",
    method: "GET",
  });
});

it("sends a manager write to its captured Space", async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await callRequestApi("/manage/requests/one/delete", {
    manager: true,
    body: {},
    spaceId: "original-space",
  });
  const options = fetch.mock.calls[0]![1] as RequestInit;
  expect(new Headers(options.headers).get("x-rakazo-space-id")).toBe("original-space");
});

it("preserves HTTP error status and rejects non-JSON proxy responses", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: "No requests left" }, { status: 409 }))
      .mockResolvedValueOnce(new Response("<html>Proxy failed</html>", { status: 502 })),
  );
  await expect(callRequestApi("/clinic")).rejects.toMatchObject({
    status: 409,
    message: "No requests left",
  });
  await expect(callRequestApi("/clinic")).rejects.toBeInstanceOf(CallRequestApiError);
});

it("exports only identified duty requests, grouping namesakes independently by Corp ID", () => {
  const row: CallRequestRow = {
    id: "request",
    corpId: "LEE-01",
    name: "Dr Lee",
    date: "2026-12-21",
    kind: "prefer_call",
    submittedAt: "2026-11-30T12:30:00.000Z",
  };
  const rows: CallRequestRow[] = [
    row,
    { ...row, id: "second", date: "2026-12-02", kind: "no_round" },
    {
      ...row,
      id: "third",
      corpId: "CHAN-01",
      name: "Dr Chan",
      date: "2026-12-25",
      kind: "no_duty",
    },
    { ...row, id: "fourth", corpId: "LEE-02", date: "2026-12-05", kind: "no_call" },
  ];
  const groups = groupCallRequests(rows);
  expect(groups.map(({ requests }) => requests.map(({ id }) => id))).toEqual([
    ["third"],
    ["second", "request"],
    ["fourth"],
  ]);
  expect(callMonthCsv(groups)).toBe(
    [
      "Corp ID,Name,Target date,Request category",
      "CHAN-01,Dr Chan,2026-12-25,No duty",
      "LEE-01,Dr Lee,2026-12-02,No round",
      "LEE-01,Dr Lee,2026-12-21,Prefer call",
      "LEE-02,Dr Lee,2026-12-05,No call",
    ].join("\r\n"),
  );
  expect(
    callMonthCsv(
      groupCallRequests([
        ...rows,
        { ...row, corpId: null },
        { ...row, kind: "other" },
        { ...row, kind: "leave" } as unknown as CallRequestRow,
      ]),
    ),
  ).toBe(callMonthCsv(groups));
  expect(callMonthCsv(groupCallRequests([{ ...row, name: " =ONE()" }]))).toContain(
    "' =ONE(),2026-12-21,Prefer call",
  );
});

it("excludes inactive identities and exports the same current names shown to managers", () => {
  const base = {
    id: "a",
    name: "Current name",
    submittedName: "Old name",
    corpId: "D1",
    date: "2026-12-01",
    kind: "no_call" as const,
    submittedAt: "2026-11-01T00:00:00Z",
  };
  const text = callMonthCsv(
    groupCallRequests([base, { ...base, id: "b", identity: "inactive" as const }]),
  );
  expect(text.match(/Current name/g)).toHaveLength(1);
  expect(text).not.toContain("Old name");
});

it("identifies matching intentions without removing them from the exported month table", () => {
  const row = {
    id: "one",
    corpId: "D1",
    name: "A",
    date: "2031-02-03",
    kind: "no_call" as const,
    submittedAt: "2031-01-01T08:00:00Z",
  };
  const groups = groupCallRequests([
    row,
    { ...row, id: "two" },
    { ...row, id: "other-kind", kind: "no_round" },
    { ...row, id: "other-doctor", corpId: "D2" },
  ]);
  expect(duplicateCallRequests(groups).map((group) => group.requests.map((r) => r.id))).toEqual([
    ["one", "two"],
  ]);
  expect(callMonthCsv(groups).split("\r\n")).toHaveLength(5);
});

it("retains the identity conflict code so the form can reload its confirmation", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { error: "Review the current name", code: "identity_changed" },
        { status: 409 },
      ),
    ),
  );
  await expect(callRequestApi("/portal/requests", { body: {} })).rejects.toMatchObject({
    status: 409,
    code: "identity_changed",
  });
});

it("freezes only the matching effective group and treats unlinked legacy rows separately", () => {
  const row = {
    id: "a",
    name: "A",
    corpId: "D1",
    date: "2031-02-03",
    kind: "no_call" as const,
    submittedAt: "2031-01-01T08:00:00Z",
  };
  const rows = [
    { ...row, id: "b", submittedAt: "2031-01-01T08:01:00Z" },
    row,
    { ...row, id: "other-kind", kind: "no_round" as const },
    { ...row, id: "other-day", date: "2031-02-04" },
    { ...row, id: "other-doctor", corpId: "D2" },
  ];
  const snapshot = callRequestGroup(row, rows).map((item) => item.id);
  expect(snapshot).toEqual(["a", "b"]);
  const past = { ...row, id: "former", identity: "missing" as const };
  expect(callRequestGroup(row, [...rows, past]).map((item) => item.id)).toEqual(snapshot);
  expect(callRequestGroup(past, [...rows, past])).toEqual([past]);
  expect(rows[0]!.id).toBe("b");
  rows.push({ ...row, id: "c" });
  expect(snapshot).toEqual(["a", "b"]);
  const old = { ...row, corpId: null, kind: "other" as const };
  expect(callRequestGroup(old, [old, { ...old, id: "another" }]).map((item) => item.id)).toEqual([
    "a",
  ]);
});
