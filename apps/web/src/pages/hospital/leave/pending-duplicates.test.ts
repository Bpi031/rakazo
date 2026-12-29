import type { LeaveRequest, LeaveVersion } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { pendingLeaveDuplicates } from "./pending-duplicates";

it("marks matching pending dates for one doctor without conflating partial days or reviewed requests", () => {
  const entry: LeaveVersion = {
    start: "2031-03-14",
    end: "2031-03-17",
    startHalf: "FULL",
    endHalf: "AM",
    excludedDates: ["2031-03-15", "2031-03-16"],
    type: "L6",
    notes: "",
    submittedAt: "2031-03-01T05:00:00Z",
    version: 1,
    status: "pending",
  };
  const first: LeaveRequest = { id: "first", doctorId: "doctor", versions: [entry] };
  expect(
    pendingLeaveDuplicates([
      first,
      {
        ...first,
        id: "second",
        versions: [{ ...entry, excludedDates: ["2031-03-16", "2031-03-15"], notes: "Resent" }],
      },
      { ...first, id: "third", doctorId: "other" },
      { ...first, id: "dates", versions: [{ ...entry, excludedDates: [] }] },
      { ...first, id: "half", versions: [{ ...entry, endHalf: "FULL" }] },
      { ...first, id: "type", versions: [{ ...entry, type: "L1" }] },
      { ...first, id: "reviewed", versions: [entry, { ...entry, version: 2, status: "approved" }] },
    ]),
  ).toEqual(new Set(["first", "second"]));
});
