import { describe, expect, it } from "vitest";
import {
  checkLeaveDecisions,
  checkLeaveRequests,
  defaultLeaveSettings,
  latestLeave,
  leaveDayPart,
  leaveDays,
  leaveMonthDates,
  leaveSettingsSchema,
} from "./hospital-leave-rules.js";
import type { HospitalDoctor, LeaveRequest, LeaveVersion } from "./index.js";

const staff = (id: string, overrides: Partial<HospitalDoctor> = {}): HospitalDoctor => ({
  id,
  corpId: id,
  name: "Alex",
  position: "RS",
  senior: false,
  specialty: "",
  email: "",
  aliases: [],
  active: true,
  verified: true,
  employee: true,
  ...overrides,
});
const day = "2026-12-09";
function version(overrides: Partial<LeaveVersion> = {}): LeaveVersion {
  return {
    type: "L6",
    start: day,
    end: day,
    startHalf: "FULL",
    endHalf: "FULL",
    notes: "",
    status: "pending",
    version: 1,
    submittedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}
function request(
  id: string,
  doctorId: string,
  overrides: Partial<LeaveVersion> = {},
): LeaveRequest {
  return { id, doctorId, versions: [version(overrides)] };
}
const oneSlot = { ...defaultLeaveSettings, dailyJunior: 1 };
describe("Leave decisions", () => {
  it("warns on the amendment when cancelling a Friday leaves an approved Saturday without its anchor", () => {
    const fri = request("fri", "a", { start: "2026-12-18", end: "2026-12-18", status: "approved" });
    const sat = request("sat", "a", { start: "2026-12-19", end: "2026-12-19", status: "approved" });
    fri.versions.push(
      version({
        version: 2,
        start: "2026-12-18",
        end: "2026-12-18",
        excludedDates: ["2026-12-18"],
      }),
    );
    expect(
      checkLeaveDecisions([staff("a")], [fri, sat], defaultLeaveSettings, new Set(["fri"])).get(
        "fri",
      ),
    ).toEqual([
      "Change leaves approved weekend dates without a full Friday or Monday / 2026-12-19",
    ]);
  });
  it("detects losing one approved half of the full Friday that supports a weekend", () => {
    const am = request("am", "a", {
      start: "2026-12-18",
      end: "2026-12-18",
      startHalf: "AM",
      endHalf: "AM",
      status: "approved",
    });
    const pm = request("pm", "a", {
      start: "2026-12-18",
      end: "2026-12-18",
      startHalf: "PM",
      endHalf: "PM",
      status: "approved",
    });
    const weekend = request("weekend", "a", {
      start: "2026-12-19",
      end: "2026-12-20",
      status: "approved",
    });
    am.versions.push(
      version({
        version: 2,
        start: "2026-12-18",
        end: "2026-12-18",
        startHalf: "AM",
        endHalf: "AM",
        excludedDates: ["2026-12-18"],
      }),
    );
    expect(checkLeaveDecisions([staff("a")], [am, pm, weekend]).get("am")).toEqual([
      "Change leaves approved weekend dates without a full Friday or Monday / 2026-12-19, 2026-12-20",
    ]);
  });
  it("checks the dates left behind when a Friday is moved into the next week", () => {
    const fri = request("fri", "a", { start: "2026-12-18", end: "2026-12-18", status: "approved" });
    const sat = request("sat", "a", { start: "2026-12-19", end: "2026-12-19", status: "approved" });
    fri.versions.push(version({ version: 2, start: "2026-12-24", end: "2026-12-24" }));
    expect(checkLeaveDecisions([staff("a")], [fri, sat]).get("fri")).toEqual([
      "Change leaves approved weekend dates without a full Friday or Monday / 2026-12-19",
    ]);
  });
  it("warns when shortening a full Friday to an afternoon removes the weekend anchor", () => {
    const fri = request("fri", "a", { start: "2026-12-18", end: "2026-12-18", status: "approved" });
    const sat = request("sat", "a", { start: "2026-12-19", end: "2026-12-19", status: "approved" });
    fri.versions.push(
      version({
        version: 2,
        start: "2026-12-18",
        end: "2026-12-18",
        startHalf: "PM",
        endHalf: "PM",
      }),
    );
    expect(
      checkLeaveDecisions([staff("a")], [fri, sat])
        .get("fri")
        ?.join(),
    ).toContain("Change leaves approved weekend dates");
  });
  it("keeps weekend consequences across a month boundary", () => {
    const fri = request("fri", "a", { start: "2027-04-30", end: "2027-04-30", status: "approved" });
    const sat = request("sat", "a", { start: "2027-05-01", end: "2027-05-01", status: "approved" });
    fri.versions.push(
      version({
        version: 2,
        start: "2027-04-30",
        end: "2027-04-30",
        excludedDates: ["2027-04-30"],
      }),
    );
    expect(
      checkLeaveDecisions([staff("a")], [fri, sat])
        .get("fri")
        ?.join(),
    ).toContain("2027-05-01");
  });
  it("allows cancellation when the approved continuous weekend has a full Monday instead", () => {
    const fri = request("fri", "a", { start: "2026-12-18", end: "2026-12-18", status: "approved" });
    const weekend = request("weekend", "a", {
      start: "2026-12-19",
      end: "2026-12-21",
      status: "approved",
    });
    fri.versions.push(
      version({
        version: 2,
        start: "2026-12-18",
        end: "2026-12-18",
        excludedDates: ["2026-12-18"],
      }),
    );
    expect(checkLeaveDecisions([staff("a")], [fri, weekend]).get("fri")).toEqual([]);
  });
  it("does not report an unchanged pre-existing weekend exception as a new consequence", () => {
    const fri = request("fri", "a", {
      start: "2026-12-18",
      end: "2026-12-18",
      startHalf: "AM",
      endHalf: "AM",
      status: "approved",
    });
    const sat = request("sat", "a", { start: "2026-12-19", end: "2026-12-19", status: "approved" });
    fri.versions.push(
      version({
        version: 2,
        start: "2026-12-18",
        end: "2026-12-18",
        startHalf: "AM",
        endHalf: "AM",
        excludedDates: ["2026-12-18"],
      }),
    );
    expect(checkLeaveDecisions([staff("a")], [fri, sat]).get("fri")).toEqual([]);
  });
  it("preserves the maternity exemption when an adjacent Friday is cancelled", () => {
    const fri = request("fri", "a", { start: "2026-12-18", end: "2026-12-18", status: "approved" });
    const sat = request("sat", "a", {
      start: "2026-12-19",
      end: "2026-12-19",
      status: "approved",
      type: "L1",
    });
    fri.versions.push(
      version({
        version: 2,
        start: "2026-12-18",
        end: "2026-12-18",
        excludedDates: ["2026-12-18"],
      }),
    );
    expect(checkLeaveDecisions([staff("a")], [fri, sat]).get("fri")).toEqual([]);
  });
  it("does not release personal limits when a cancellation is still pending", () => {
    const approved = request("old", "a", { status: "approved" });
    approved.versions.push(version({ version: 2, excludedDates: [day] }));
    const next = request("next", "a", { start: "2026-12-10", end: "2026-12-10" });
    const settings = {
      ...defaultLeaveSettings,
      totalDays: 1,
      limits: { ...defaultLeaveSettings.limits, L6: 1 },
    };
    expect(checkLeaveDecisions([staff("a")], [approved, next], settings).get("next")).toEqual([
      "Total limit exceeded (2 of 1 days)",
      "L6 limit exceeded (2 of 1 days)",
    ]);
  });
  it("requires an effective Friday or Monday for a standalone weekend approval", () => {
    const fri = request("fri", "a", { start: "2026-12-11", end: "2026-12-11" });
    const sat = request("sat", "a", { start: "2026-12-12", end: "2026-12-12" });
    expect(checkLeaveDecisions([staff("a")], [fri, sat]).get("sat")).toContain(
      "Weekend without a full Friday or Monday",
    );
    expect(checkLeaveRequests([staff("a")], [fri, sat]).get("sat")).toEqual([]);
    fri.versions[0]!.status = "approved";
    expect(checkLeaveDecisions([staff("a")], [fri, sat]).get("sat")).toEqual([]);
  });
  it("keeps the previous approval until an amendment is approved, independent of storage order", () => {
    const r = request("1", "a", { status: "approved" });
    r.versions.unshift(
      version({ version: 3, status: "pending", end: "2026-12-10", endHalf: "AM" }),
      version({ version: 2, status: "declined" }),
    );
    expect(latestLeave(r, true)?.version).toBe(1);
    expect(leaveDays(latestLeave(r)!)).toBe(1.5);
    r.versions.unshift(version({ version: 4, status: "approved", startHalf: "PM", endHalf: "PM" }));
    expect(latestLeave(r, true)?.version).toBe(4);
  });
  it("preserves both half-day boundaries and excludes holidays from the day limit", () => {
    const e = version({ startHalf: "PM", end: "2026-12-11", endHalf: "AM" });
    expect(leaveDays(e)).toBe(2);
    expect(leaveDays(e, ["2026-12-10"])).toBe(1);
    expect(leaveDayPart(e, day)).toBe("PM");
    expect(leaveDayPart(e, "2026-12-11")).toBe("AM");
    expect(leaveDayPart(e, "2026-12-12")).toBeUndefined();
    expect(leaveMonthDates("2028-02")).toHaveLength(29);
  });
  it("ranks by category, then submission, and counts each half-day doctor once", () => {
    const members = [
      staff("a"),
      staff("b"),
      staff("c"),
      staff("d", { position: "CON", senior: true }),
    ];
    const issues = checkLeaveRequests(
      members,
      [
        request("1", "a"),
        request("2", "b", { type: "L4", startHalf: "AM", endHalf: "AM" }),
        request("3", "c", { type: "L4", submittedAt: "2026-10-02T00:00:00Z" }),
        request("4", "d"),
      ],
      oneSlot,
    );
    expect(issues.get("2")).toEqual([]);
    expect(issues.get("1")?.join()).toContain("Junior limit 1");
    expect(issues.get("3")?.join()).toContain("Junior limit 1");
    expect(issues.get("4")).toEqual([]);
  });
  it("checks subspecialty headcount separately and keeps maternity exempt", () => {
    const members = ["a", "b", "c"].map((id) => staff(id, { specialty: "A" }));
    const result = checkLeaveRequests(members, [
      request("1", "a", { type: "L1" }),
      request("2", "b", { type: "L1" }),
      request("3", "c"),
    ]);
    expect(result.get("2")).toEqual([]);
    expect(result.get("3")?.join()).toContain("Junior A limit 1");
  });
  it("uses each day's roster month, counting blanks and excluding both Out codes from specialty headcount", () => {
    const doctors = ["a", "b", "c", "d", "e"].map((id) => staff(id, { specialty: "Cardiology" }));
    const period = { start: "2027-03-31", end: "2027-04-01" };
    const requests = [
      request("approved", "a", { ...period, status: "approved" }),
      request("next", "b", period),
    ];
    const months = {
      "2027-03": {
        a: { participation: "" },
        c: { participation: "In" },
        e: { participation: "Out2" },
      },
      "2027-04": { d: { participation: "Out1" }, e: { participation: "Out2" } },
    } as const;
    const expected = ["2027-04-01 / Junior Cardiology limit 1"];
    expect(checkLeaveRequests(doctors, requests, defaultLeaveSettings, months).get("next")).toEqual(
      expected,
    );
    expect(
      checkLeaveDecisions(doctors, requests, defaultLeaveSettings, undefined, months).get("next"),
    ).toEqual(expected);
  });
  it("reserves the old dates of pending amendments for other staff", () => {
    const r = request("1", "a", { status: "approved" });
    r.versions.push(version({ version: 2, start: "2026-12-10", end: "2026-12-10" }));
    const result = checkLeaveRequests([staff("a"), staff("b")], [r, request("2", "b")], oneSlot);
    expect(result.get("1")).toEqual([]);
    expect(result.get("2")?.join()).toContain("Junior limit");
  });
  it("does not double-count a doctor taking two separate halves, and flags real overlaps", () => {
    const am = request("1", "a", { startHalf: "AM", endHalf: "AM" });
    const pm = request("2", "a", { startHalf: "PM", endHalf: "PM" });
    expect(checkLeaveRequests([staff("a")], [am, pm], oneSlot).get("2")).toEqual([]);
    expect(
      checkLeaveRequests([staff("a")], [am, request("3", "a")])
        .get("3")
        ?.join(),
    ).toContain("Overlaps");
  });
  it("combines adjacent entries for the full-day weekend and major holiday checks", () => {
    const fri = request("1", "a", { start: "2026-12-11", end: "2026-12-11" });
    const sat = request("2", "a", { start: "2026-12-12", end: "2026-12-13" });
    expect(
      checkLeaveRequests([staff("a")], [sat])
        .get("2")
        ?.join(),
    ).toContain("Weekend");
    expect(checkLeaveRequests([staff("a")], [fri, sat]).get("2")).toEqual([]);
    expect(
      checkLeaveRequests([staff("a")], [fri, sat], {
        ...defaultLeaveSettings,
        majorHolidays: ["2026-12-12"],
      })
        .get("2")
        ?.join(),
    ).toContain("Spans major holiday");
  });
  it("validates saved settings and flags both total and category caps", () => {
    expect(leaveSettingsSchema.safeParse(defaultLeaveSettings).success).toBeTruthy();
    expect(
      leaveSettingsSchema.safeParse({ ...defaultLeaveSettings, limits: { L1: 20 } }).success,
    ).toBeFalsy();
    expect(
      leaveSettingsSchema.safeParse({ ...defaultLeaveSettings, holidays: ["2026-02-30"] }).success,
    ).toBeFalsy();
    const settings = {
      ...defaultLeaveSettings,
      totalDays: 1,
      limits: { ...defaultLeaveSettings.limits, L6: 1 },
    };
    expect(
      checkLeaveRequests([staff("a")], [request("1", "a", { end: "2026-12-10" })], settings).get(
        "1",
      ),
    ).toHaveLength(2);
  });
  it("keeps overlap checks for an old approval while a date change awaits review, even on a holiday", () => {
    const amended = request("1", "a", { status: "approved" });
    amended.versions.push(version({ version: 2, start: "2026-12-10", end: "2026-12-10" }));
    const result = checkLeaveRequests([staff("a")], [amended, request("2", "a")], {
      ...oneSlot,
      holidays: [day],
    });
    expect(result.get("1")).toEqual([]);
    expect(result.get("2")).toEqual([`Overlaps approved leave on ${day}`]);
  });
});
