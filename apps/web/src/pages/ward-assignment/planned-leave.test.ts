import { describe, expect, it } from "vitest";
import { formatPlannedLeave, parsePlannedLeave, readPlannedLeave } from "./planned-leave";

describe("monthly Planned Leave dates", () => {
  it("compacts contiguous full days and splits the range at half days", () => {
    expect(formatPlannedLeave({ 1: "full", 2: "full", 3: "full", 4: "full", 5: "full" })).toBe(
      "1-5",
    );
    expect(
      formatPlannedLeave({ 1: "full", 2: "full", 3: "AM", 4: "full", 5: "full", 8: "PM" }),
    ).toBe("1-2, 3AM, 4-5, 8PM");
  });

  it("imports compact Excel text, respects month boundaries, and rejects conflicting dates", () => {
    expect(parsePlannedLeave("2–3, 24pm，29 AM", "2028-02")).toEqual({
      2: "full",
      3: "full",
      24: "PM",
      29: "AM",
    });
    expect(parsePlannedLeave("29", "2027-02")).toBeNull();
    expect(parsePlannedLeave("1-3, 3PM", "2026-11")).toBeNull();
    expect(parsePlannedLeave("5-4", "2026-11")).toBeNull();
  });

  it("keeps different legacy entries visible for review", () => {
    const equivalent = readPlannedLeave(["1, 2", "1–2"], "2026-11");
    expect(equivalent).toMatchObject({ display: "1-2", needsReview: false });
    const conflict = readPlannedLeave(["1-2", "1 AM, 2"], "2026-11");
    expect(conflict).toMatchObject({ display: "1-2 / 1 AM, 2", needsReview: true });
  });

  it("reads inclusive ranges with half-day endpoints", () => {
    const range = parsePlannedLeave("24pm–31", "2026-12");
    expect(range && formatPlannedLeave(range)).toBe("24PM, 25-31");
    expect(parsePlannedLeave("3PM–5AM", "2026-12")).toEqual({ 3: "PM", 4: "full", 5: "AM" });
    expect(parsePlannedLeave("2PM–2AM", "2026-12")).toBeNull();
  });
});
