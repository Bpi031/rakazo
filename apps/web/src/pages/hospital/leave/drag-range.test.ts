import type { LeaveEntry } from "@rakazo/contracts";
import { leaveMonthDates } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { halfAtBoundary, moveLeaveBoundary } from "./drag-range";

const dates = leaveMonthDates("2031-05");
const morning = {
  start: "2031-05-08",
  end: "2031-05-08",
  startHalf: "AM",
  endHalf: "AM",
  type: "L6",
  notes: "Original notes",
} satisfies LeaveEntry;

it("maps line endpoints onto included half days and requires an actual change", () => {
  expect(halfAtBoundary(dates, "start", 7)).toEqual({ date: "2031-05-08", part: "AM" });
  expect(halfAtBoundary(dates, "end", 7.5)).toEqual({ date: "2031-05-08", part: "AM" });
  expect(halfAtBoundary(dates, "end", 31)).toEqual({ date: "2031-05-31", part: "PM" });
  expect(halfAtBoundary(dates, "start", 31)).toBeUndefined();
  expect(halfAtBoundary(dates, "end", 0)).toBeUndefined();
  expect(moveLeaveBoundary(morning, dates, "end", 7.5)).toBeUndefined();
  expect(moveLeaveBoundary(morning, dates, "end", 8)).toEqual({
    ...morning,
    startHalf: "FULL",
    endHalf: "FULL",
  });
  expect(moveLeaveBoundary(morning, dates, "start", 6.5)).toEqual({
    ...morning,
    start: "2031-05-07",
    startHalf: "PM",
  });
});

it("can collapse to a valid half day without crossing the other endpoint", () => {
  const overnight = { ...morning, start: "2031-05-07", startHalf: "PM" } satisfies LeaveEntry;
  expect(moveLeaveBoundary(overnight, dates, "end", 7)).toEqual({
    ...overnight,
    end: "2031-05-07",
    endHalf: "PM",
  });
  expect(moveLeaveBoundary(overnight, dates, "end", 6.5)).toBeUndefined();
  expect(moveLeaveBoundary(morning, dates, "start", 7.5)).toBeUndefined();
});

it("preserves the hidden opposite boundary and exclusions that still apply", () => {
  const entry = {
    ...morning,
    start: "2031-04-29",
    end: "2031-05-05",
    startHalf: "PM",
    excludedDates: ["2031-05-02", "2031-05-04"],
  } satisfies LeaveEntry;
  expect(moveLeaveBoundary(entry, dates, "end", 2.5)).toEqual({
    ...entry,
    end: "2031-05-03",
    excludedDates: ["2031-05-02"],
  });
  const onlyExcluded = { ...entry, start: "2031-05-02", startHalf: "FULL" } satisfies LeaveEntry;
  expect(moveLeaveBoundary(onlyExcluded, dates, "end", 2)).toBeUndefined();
});
