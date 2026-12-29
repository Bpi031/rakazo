import { randomUUID } from "node:crypto";
import type { HospitalDoctor, LeaveEntry } from "@rakazo/contracts";
import { firstLeaveStart } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  markMissing,
  missingForMonth,
  removeReturned,
  resolveAbsent,
} from "./contact-list/absence.js";
import { leaveAction, leaveReviewState } from "./hospital-leave.js";
import { approvedLeaveView } from "./hospital-planned.js";
import type { HospitalStore } from "./hospital-store.js";
import { initialState } from "./hospital-store.js";

function fixture() {
  const state = initialState();
  const doctor: HospitalDoctor = {
    id: "doctor",
    corpId: "D1",
    name: "Example",
    aliases: [],
    email: "",
    active: true,
    verified: true,
    employee: true,
    senior: false,
    position: "RS",
    specialty: "",
  };
  state.doctors.push(doctor);
  const records = new Map<string, unknown>();
  const save = vi.fn(async (_state: unknown, _actor: string, _action: string, _detail: string) => {
    state.revision++;
  });
  const store = {
    spaceId: "clinic",
    save,
    get: async (key: string) => records.get(key) ?? null,
    put: async (key: string, value: unknown) => {
      records.set(key, value);
    },
  } as unknown as HospitalStore;
  const entry: LeaveEntry = {
    start: "2027-04-06",
    end: "2027-04-06",
    startHalf: "FULL",
    endHalf: "FULL",
    type: "L6",
    notes: "",
  };
  const apply = (operationId: string, changes: Partial<LeaveEntry> = {}) =>
    leaveAction(
      store,
      state,
      doctor.id,
      "apply",
      { spaceId: "clinic", operationId, entry: { ...entry, ...changes } },
      doctor,
    );
  return { state, store, doctor, entry, apply, save };
}

describe("Leave write consistency", () => {
  it("clears only the listed doctor in the corrected month", async () => {
    const { store, state, doctor } = fixture();
    const second = { ...doctor, id: "second", corpId: "D2" };
    state.doctors.push(second);
    for (const month of ["2027-01", "2027-02"]) {
      await markMissing(store, state, month, new Set(["D3"]));
    }
    await removeReturned(store, "2027-01", new Set([doctor.id]));
    expect(await missingForMonth(store, state, "2027-01")).toEqual([second.id]);
    expect(await missingForMonth(store, state, "2027-02")).toEqual([doctor.id, second.id]);
    await expect(
      resolveAbsent(store, state, "manager", {
        month: "2027-01",
        revision: state.revision,
        doctorId: doctor.id,
        decision: "Out2",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("does not hold an earlier month for a returning Guest who is not in that month's directory", async () => {
    const { store, state, doctor } = fixture();
    doctor.rotating = true;
    state.pastGuests = [{ doctor, since: "2027-04", until: "2027-07" }];
    const current = { ...doctor, id: "returning" };
    state.doctors = [current];
    state.guestStarts = new Map([[current.id, "2027-08"]]);
    const month = "2027-04";
    expect(await markMissing(store, state, month, new Set())).toEqual([]);
    // Already saved queues can also refer to the wrong registration.
    await store.put("contact-list-presence", {
      month,
      absent: [doctor.id, current.id],
      reviewed: [],
    });
    expect(await missingForMonth(store, state, month)).toEqual([]);
    await expect(
      resolveAbsent(store, state, "manager", {
        month,
        revision: state.revision,
        doctorId: current.id,
        decision: "Out1",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await markMissing(store, state, "2027-08", new Set())).toEqual([current.id]);
  });

  it("keeps unresolved months separate after importing the next contact list", async () => {
    const { store, state, doctor } = fixture();
    const january = "2027-01",
      february = "2027-02";
    const codes = new Set(["D2"]);
    await markMissing(store, state, january, codes);
    await markMissing(store, state, february, codes);
    expect(await missingForMonth(store, state, january)).toEqual([doctor.id]);
    await resolveAbsent(store, state, "manager", {
      month: january,
      revision: state.revision,
      doctorId: doctor.id,
      decision: "Out2",
    });
    expect(await missingForMonth(store, state, january)).toEqual([]);
    expect(await missingForMonth(store, state, february)).toEqual([doctor.id]);
    expect(state.months[january]?.[doctor.id]?.participation).toBe("Out2");
    expect(state.months[february]).toBeUndefined();
    await markMissing(store, state, "2027-03", new Set([doctor.corpId]));
    expect(await missingForMonth(store, state, february)).toEqual([doctor.id]);
    expect(await missingForMonth(store, state, january)).toEqual([]);
  });

  it("reopens a continuing omission in the next monthly review, not on a repeat import", async () => {
    const { store, state, doctor } = fixture();
    const month = "2027-01";
    const codes = new Set(["D2"]);
    expect(await markMissing(store, state, month, codes)).toEqual([doctor.id]);
    await resolveAbsent(store, state, "manager", {
      month,
      revision: state.revision,
      doctorId: doctor.id,
      decision: "Out2",
    });
    expect(await markMissing(store, state, month, codes)).toEqual([]);
    expect(await markMissing(store, state, "2027-02", codes)).toEqual([doctor.id]);
    await markMissing(store, state, month, new Set([doctor.corpId]));
    expect(await missingForMonth(store, state, "2027-02")).toEqual([doctor.id]);
    expect(state.months[month]?.[doctor.id]?.participation).toBe("Out2");
    expect(state.months["2027-02"]?.[doctor.id]).toBeUndefined();
  });

  it("shows prior Guest records read-only and never transfers leave to a new registration", async () => {
    const { store, state, doctor, entry, apply } = fixture();
    doctor.rotating = true;
    await apply(randomUUID());
    state.pastGuests = [{ doctor, since: "2027-04", until: "2027-07" }];
    const current = { ...doctor, id: "returning", name: "New rotation" };
    state.doctors = [current];
    state.guestStarts = new Map([[current.id, "2027-08"]]);
    const old = await leaveAction(store, state, "manager", "leave", { month: "2027-04" });
    expect(old).toMatchObject({
      doctors: [{ id: doctor.id, active: false }],
      requests: [{ doctorId: doctor.id }],
    });
    expect(doctor.active).toBe(true);
    const proxy = (doctorId?: string, date = "2027-04-06") =>
      leaveAction(store, state, "manager", "proxy", {
        operationId: randomUUID(),
        doctorId,
        corpId: doctor.corpId,
        entry: { ...entry, start: date, end: date },
      });
    await expect(proxy()).rejects.toThrow("registration changed");
    await expect(proxy(doctor.id)).rejects.toThrow("registration changed");
    await expect(proxy(current.id)).rejects.toThrow("not active");
    expect(state.requests).toHaveLength(1);
    await proxy(current.id, "2027-08-04");
    expect(state.requests.map((r) => r.doctorId)).toEqual([doctor.id, current.id]);
  });
  it("keeps the deadline day inclusive in Hong Kong, including short months and year rollover", () => {
    expect(firstLeaveStart()).toBeUndefined();
    expect(firstLeaveStart(15, new Date("2027-12-15T15:59:59Z"))).toBe("2028-01-01");
    expect(firstLeaveStart(15, new Date("2027-12-15T16:00:00Z"))).toBe("2028-02-01");
    expect(firstLeaveStart(31, new Date("2028-02-29T12:00:00Z"))).toBe("2028-03-01");
  });
  it("blocks late additions, preserves retries and reductions, and permits manager exceptions", async () => {
    const { state, store, doctor, apply, entry } = fixture();
    const operation = randomUUID();
    const date = "2020-01-10",
      late = { ...entry, start: date, end: date };
    await apply(operation, late);
    state.settings = { ...state.settings, deadlineDay: 15 };
    await apply(operation, late);
    await expect(apply(randomUUID(), { ...late, notes: "late" })).rejects.toThrow(
      "New leave must start",
    );
    const amend = (change: Partial<LeaveEntry>) =>
      leaveAction(
        store,
        state,
        doctor.id,
        "apply",
        {
          spaceId: "clinic",
          operationId: randomUUID(),
          requestId: state.requests[0]!.id,
          expectedVersion: 1,
          entry: { ...late, ...change },
        },
        doctor,
      );
    await expect(amend({ end: "2020-01-11" })).rejects.toThrow("New leave must start");
    await amend({ excludedDates: [date] });
    await leaveAction(store, state, "manager", "proxy", {
      corpId: doctor.corpId,
      operationId: randomUUID(),
      entry: { ...late, notes: "exception" },
    });
    expect(state.requests).toHaveLength(2);
  });
  it("requires a new decision when rotation changes the specialty warning", async () => {
    const { state, store, doctor, apply, entry } = fixture();
    doctor.specialty = "Medicine";
    for (const id of ["peer", "third", "fourth"]) state.doctors.push({ ...doctor, corpId: id, id });
    state.requests.push({
      id: "other",
      doctorId: "peer",
      versions: [{ ...entry, status: "approved", version: 1, submittedAt: "2027-03-01T00:00:00Z" }],
    });
    await apply(randomUUID());
    const id = state.requests[1]!.id;
    const before = leaveReviewState(state);
    expect(before.checks[id]).toEqual([]);
    state.months["2027-04"] = {
      third: { team: "", priority: "", eligibleCall: "", participation: "Out2" },
    };
    const after = leaveReviewState(state, undefined, true);
    expect(after.checks[id]).toEqual(["2027-04-06 / Junior Medicine limit 1"]);
    expect(after.proposalChecks[id]).toEqual(after.checks[id]);
    await expect(
      leaveAction(store, state, "manager", "review", {
        id,
        version: 1,
        decision: "approved",
        reason: "",
        reviewToken: before.reviewTokens[id],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it("invalidates an open cancellation review when another approval starts relying on its Friday", async () => {
    const { state, store, doctor, apply, entry, save } = fixture();
    const friday = "2026-12-18",
      saturday = "2026-12-19";
    await apply(randomUUID(), { start: friday, end: friday });
    const fri = state.requests[0]!;
    await leaveAction(store, state, "approver", "review", {
      id: fri.id,
      version: 1,
      decision: "approved",
      reason: "",
      reviewToken: leaveReviewState(state).reviewTokens[fri.id],
    });
    await leaveAction(
      store,
      state,
      doctor.id,
      "apply",
      {
        spaceId: "clinic",
        operationId: randomUUID(),
        requestId: fri.id,
        expectedVersion: 1,
        entry: { ...entry, start: friday, end: friday, excludedDates: [friday] },
      },
      doctor,
    );
    const cancellation = {
      id: fri.id,
      version: 2,
      decision: "approved",
      reason: "",
      reviewToken: leaveReviewState(state).reviewTokens[fri.id]!,
    };
    expect(leaveReviewState(state).checks[fri.id]).toEqual([]);
    await apply(randomUUID(), { start: saturday, end: saturday });
    const sat = state.requests[1]!;
    await leaveAction(store, state, "approver", "review", {
      id: sat.id,
      version: 1,
      decision: "approved",
      reason: "",
      reviewToken: leaveReviewState(state).reviewTokens[sat.id],
    });
    await expect(
      leaveAction(store, state, "approver", "review", cancellation),
    ).rejects.toMatchObject({ status: 409 });
    cancellation.reviewToken = leaveReviewState(state).reviewTokens[fri.id]!;
    await expect(
      leaveAction(store, state, "approver", "review", cancellation),
    ).rejects.toMatchObject({ status: 400 });
    expect(fri.versions[1]!.status).toBe("pending");
    cancellation.reason = "Confirmed alternative staffing for Saturday";
    await leaveAction(store, state, "approver", "review", cancellation);
    const expected = [
      `Change leaves approved weekend dates without a full Friday or Monday / ${saturday}`,
    ];
    expect(fri.versions[1]).toMatchObject({
      status: "approved",
      reason: cancellation.reason,
      decisionWarnings: expected,
    });
    expect(JSON.parse(save.mock.lastCall?.[3] ?? "{}")).toMatchObject({
      reason: cancellation.reason,
      warnings: expected,
    });
  });
  it("recovers a lost success reply without duplicating an application or edit", async () => {
    const { state, store, doctor, entry, apply, save } = fixture();
    const operationId = randomUUID();
    await apply(operationId);
    await apply(operationId);
    expect(state.requests).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
    await expect(apply(operationId, { notes: "Different intent" })).rejects.toMatchObject({
      status: 409,
    });
    await expect(apply(randomUUID())).rejects.toMatchObject({ status: 409 });
    const amendment = {
      spaceId: "clinic",
      operationId: randomUUID(),
      requestId: state.requests[0]!.id,
      expectedVersion: 1,
      entry: { ...entry, endHalf: "AM", startHalf: "AM" },
    };
    await leaveAction(store, state, doctor.id, "apply", amendment, doctor);
    await leaveAction(store, state, doctor.id, "apply", amendment, doctor);
    expect(state.requests[0]!.versions).toHaveLength(2);
    expect(save).toHaveBeenCalledTimes(2);
  });
  it("stores supplementary reasons by version without exposing them to roster or changing the yearly allowance", async () => {
    const { state, store, doctor, entry, apply } = fixture();
    const operation = randomUUID();
    const tags = ["AIM interim", "SL"];
    state.settings = { ...state.settings, limits: { ...state.settings.limits, L5: 0 } };
    await apply(operation, { additionalReasons: tags });
    await apply(operation, { additionalReasons: [...tags].reverse() });
    await expect(apply(operation, { additionalReasons: ["Different"] })).rejects.toMatchObject({
      status: 409,
    });
    const request = state.requests[0]!;
    expect(request.versions).toHaveLength(1);
    expect(request.versions[0]).not.toHaveProperty("additionalReasons");
    expect(leaveReviewState(state).checks[request.id]).toEqual([]);
    expect(
      await leaveAction(store, state, doctor.id, "mine", { spaceId: "clinic" }, doctor),
    ).toMatchObject({
      requests: [{ versions: [{ type: "L6", additionalReasons: tags }] }],
    });
    request.versions[0]!.status = "approved";
    await leaveAction(
      store,
      state,
      doctor.id,
      "apply",
      {
        spaceId: "clinic",
        operationId: randomUUID(),
        requestId: request.id,
        expectedVersion: 1,
        entry: { ...entry, additionalReasons: ["Training"] },
      },
      doctor,
    );
    expect(
      await leaveAction(store, state, "approver", "leave", { month: "2027-04" }),
    ).toMatchObject({
      requests: [
        {
          versions: [
            { type: "L6", status: "approved", additionalReasons: tags },
            { type: "L6", status: "pending", additionalReasons: ["Training"] },
          ],
        },
      ],
    });
    expect(approvedLeaveView(state, "clinic", "2027-04").entries).toEqual([
      {
        id: request.id,
        doctorId: doctor.id,
        period: {
          type: "L6",
          start: entry.start,
          end: entry.end,
          startHalf: "FULL",
          endHalf: "FULL",
        },
      },
    ]);
  });

  it("rejects an outdated rules form while retaining the first manager's settings", async () => {
    const { state, store } = fixture();
    const baseline = leaveReviewState(state).rulesVersion;
    const first = { ...state.settings, dailySenior: 2 };
    await leaveAction(store, state, "first", "settings", {
      settings: first,
      rulesVersion: baseline,
    });
    await expect(
      leaveAction(store, state, "second", "settings", {
        settings: { ...first, dailySenior: 6, dailyJunior: 3 },
        rulesVersion: baseline,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(state.settings.dailySenior).toBe(2);
    expect(state.settings.dailyJunior).toBe(6);
  });
  it("requires a fresh review and records the latest warnings and override reason", async () => {
    const { state, store, apply } = fixture();
    await apply(randomUUID());
    const request = state.requests[0]!;
    const stale = leaveReviewState(state).reviewTokens[request.id]!;
    state.settings = { ...state.settings, dailyJunior: 0 };
    const input = {
      id: request.id,
      version: 1,
      decision: "approved",
      reason: "",
      reviewToken: stale,
    };
    await expect(leaveAction(store, state, "approver", "review", input)).rejects.toMatchObject({
      status: 409,
    });
    input.reviewToken = leaveReviewState(state).reviewTokens[request.id]!;
    await expect(leaveAction(store, state, "approver", "review", input)).rejects.toMatchObject({
      status: 400,
    });
    input.reason = "Coverage checked for this date";
    await leaveAction(store, state, "approver", "review", input);
    expect(request.versions[0]).toMatchObject({
      status: "approved",
      reason: input.reason,
      decisionWarnings: ["2027-04-06 / Junior limit 0"],
    });
  });
  it("returns only the selected month's requests while retaining cross-month amendments", async () => {
    const { state, store, apply } = fixture();
    await apply(randomUUID());
    const current = state.requests[0]!;
    current.versions[0]!.status = "approved";
    current.versions.push({
      ...current.versions[0]!,
      version: 2,
      status: "pending",
      start: "2027-05-06",
      end: "2027-05-06",
    });
    await apply(randomUUID(), { start: "2027-06-07", end: "2027-06-07" });
    const result = await leaveAction(store, state, "approver", "leave", { month: "2027-04" });
    expect(result).toMatchObject({ requests: [{ id: current.id }] });
    if ("reviewTokens" in result)
      expect(Object.keys(result.reviewTokens ?? {})).toEqual([current.id]);
    expect(
      await leaveAction(store, state, "approver", "leave", { month: "2027-05" }),
    ).toMatchObject({ requests: [{ id: current.id }] });
  });
  it("invalidates a review token when the doctor's verified identity changes", async () => {
    const { state, store, doctor, apply } = fixture();
    await apply(randomUUID());
    const request = state.requests[0]!;
    const input = {
      id: request.id,
      version: 1,
      decision: "approved",
      reason: "",
      reviewToken: leaveReviewState(state).reviewTokens[request.id]!,
    };
    doctor.name = "Corrected name";
    await expect(leaveAction(store, state, "approver", "review", input)).rejects.toMatchObject({
      status: 409,
    });
    expect(request.versions[0]!.status).toBe("pending");
  });
});
