import { randomUUID } from "node:crypto";
import { guestLeaveApplication, hospitalActions } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import type { ZodType } from "zod";
import { GuestSession } from "./guest-session.js";
import { leaveAction } from "./hospital-leave.js";
import type { HospitalStore } from "./hospital-store.js";
import { initialState } from "./hospital-store.js";

const entry = {
  start: "2027-02-09",
  end: "2027-02-11",
  startHalf: "FULL",
  endHalf: "FULL",
  type: "L6",
  notes: "",
};

it("requires both the target ID and version for amendments and neither for new leave", () => {
  for (const [schema, subject] of [
    [guestLeaveApplication, {}],
    [hospitalActions.apply, { spaceId: "clinic" }],
    [hospitalActions.proxy, { corpId: "D1" }],
  ] as const) {
    const input = { operationId: randomUUID(), entry, ...subject };
    const requestId = randomUUID();
    const expectedVersion = 1;
    expect(schema.safeParse(input).success).toBe(true);
    expect(schema.safeParse({ ...input, requestId, expectedVersion }).success).toBe(true);
    expect(schema.safeParse({ ...input, requestId }).success).toBe(false);
    expect(schema.safeParse({ ...input, expectedVersion }).success).toBe(false);
  }
});

it("keeps Guest leave access unchanged when replaying current or legacy receipts after manager edits", async () => {
  const state = initialState();
  const records = new Map<string, unknown>();
  const put = vi.fn(async (key: string, value: unknown) => {
    records.set(key, structuredClone(value));
  });
  const store = {
    spaceId: "clinic",
    tx: { hospitalRecord: { deleteMany: vi.fn() } },
    read: async () => state,
    save: vi.fn(),
    put,
    get: async (key: string, format: ZodType) =>
      records.has(key) ? format.parse(structuredClone(records.get(key))) : null,
  } as unknown as HospitalStore;
  const token = `${Date.now() + 3600000}.fixture`;
  const session = new GuestSession(store, token);
  await session.start();
  await session.authorize();
  await session.register({ corpId: "D1", email: "d1@example.test", confirmedName: "Example" });
  state.doctors[0]!.verified = true;
  await session.authorize();
  await session.register({ corpId: "D1", email: "d1@example.test", confirmedName: "Example" });
  await session.authorize();
  state.settings = { ...state.settings, deadlineDay: 15 };
  expect((await session.leave()).firstStart).toBeTruthy();
  await expect(
    session.apply({
      operationId: randomUUID(),
      entry: { ...entry, start: "2020-01-01", end: "2020-01-02" },
    }),
  ).rejects.toThrow("New leave must start");
  delete state.settings.deadlineDay;
  const creation = { operationId: randomUUID(), entry };
  await session.apply(creation);
  const requestId = state.requests[0]!.id;
  const amendment = {
    entry: { ...entry, notes: "Guest amendment" },
    operationId: randomUUID(),
    requestId,
    expectedVersion: 1,
  };
  await session.apply(amendment);
  const receipts = [...records].filter(([key]) => key.startsWith("leave-operation:"));
  expect(receipts.map(([, receipt]) => receipt)).toMatchObject([
    { requestId, version: 1 },
    { requestId, version: 2 },
  ]);
  await leaveAction(store, state, "manager", "proxy", {
    corpId: "D1",
    operationId: randomUUID(),
    entry: { ...entry, notes: "Manager only" },
    requestId,
    expectedVersion: 2,
  });
  put.mockClear();
  for (const legacy of [false, true]) {
    if (legacy)
      for (const [key, receipt] of receipts)
        records.set(key, { requestId, payload: (receipt as { payload: string }).payload });
    await session.authorize();
    await session.apply(creation);
    await session.apply(amendment);
    expect(await session.leave()).toMatchObject({
      requests: [],
      updatedByManager: [{ id: requestId }],
    });
    expect(put).not.toHaveBeenCalled();
  }
});
