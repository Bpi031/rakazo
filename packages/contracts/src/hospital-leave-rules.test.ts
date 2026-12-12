import { describe, expect, it } from "vitest";
import {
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
    const members = [staff("a"), staff("b"), staff("c"), staff("d", { senior: true })];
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
