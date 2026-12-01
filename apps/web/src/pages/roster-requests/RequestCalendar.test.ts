import type { RosterRequestItem } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  adjacentRosterMonth,
  calendarDays,
  requestMarkersForDay,
  requestsByDay,
} from "./RequestCalendar";

describe("roster calendar navigation", () => {
  it("navigates consecutive manager months across new years and stops at the supported years", () => {
    expect(adjacentRosterMonth("2026-12", 1)).toBe("2027-01");
    expect(adjacentRosterMonth("2027-01", -1)).toBe("2026-12");
    expect(adjacentRosterMonth("1900-01", -1)).toBeUndefined();
    expect(adjacentRosterMonth("2199-12", 1)).toBeUndefined();
  });

  it("lets doctors skip uninvited months but never select them through navigation", () => {
    const allowed = ["2026-12", "2027-02"];
    expect(adjacentRosterMonth("2026-12", 1, allowed)).toBe("2027-02");
    expect(adjacentRosterMonth("2027-02", -1, allowed)).toBe("2026-12");
    expect(adjacentRosterMonth("2026-12", -1, allowed)).toBeUndefined();
    expect(adjacentRosterMonth("2027-02", 1, allowed)).toBeUndefined();
    expect(adjacentRosterMonth("2027-01", 1, allowed)).toBeUndefined();
  });
});

const leave: RosterRequestItem = {
  id: "request-1",
  doctorCode: "D1",
  name: "Example Doctor",
  kind: "leave",
  date: "2024-02-28",
  endDate: "2024-02-29",
  status: "pending",
};

describe("roster calendar days", () => {
  it("retains a pending marker even when a same-type request is already approved", () => {
    const markers = requestMarkersForDay([
      { ...leave, status: "approved" },
      leave,
      { ...leave, kind: "no_call", status: "declined" },
    ]);
    expect(markers).toEqual([
      ["leave", "pending"],
      ["no_call", "declined"],
    ]);
  });

  it("starts weeks on Monday and includes leap day without an adjacent-month day", () => {
    const days = calendarDays("2024-02");
    expect(days).toHaveLength(35);
    expect(days[0]).toMatchObject({ date: "2024-01-29", inMonth: false });
    expect(days[3]).toMatchObject({ date: "2024-02-01", inMonth: true });
    expect(days.filter(({ inMonth }) => inMonth)).toHaveLength(29);
    expect(days[31]).toMatchObject({ date: "2024-02-29", inMonth: true });
  });

  it("shows a leave range on each day and places single-day requests only once", () => {
    const call: RosterRequestItem = {
      ...leave,
      id: "request-2",
      date: "2024-02-29",
      endDate: null,
      kind: "prefer_call",
    };
    const rows = requestsByDay(calendarDays("2024-02"), [leave, call]);
    expect(rows.get("2024-02-27")).toEqual([]);
    expect(rows.get("2024-02-28")).toEqual([leave]);
    expect(rows.get("2024-02-29")).toEqual([leave, call]);
    expect(rows.has("2024-03-01")).toBe(false);
  });
});
