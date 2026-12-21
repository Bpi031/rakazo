import type { LeaveEntry } from "@rakazo/contracts";
import { leaveDateRange, leaveDayPart } from "@rakazo/contracts";

export type LeaveEdge = "start" | "end";
type HalfDay = { date: string; part: "AM" | "PM" };

/** The line starts at the first occupied half and ends immediately after the last. */
export function halfAtBoundary(
  dates: readonly string[],
  edge: LeaveEdge,
  boundary: number,
): HalfDay | undefined {
  const half = boundary * 2 - Number(edge === "end");
  if (!Number.isInteger(half) || half < 0) return;
  const date = dates[Math.floor(half / 2)];
  return date ? { date, part: half % 2 ? "PM" : "AM" } : undefined;
}

/** Keep the opposite endpoint, notes, leave type and every exclusion still in range. */
export function moveLeaveBoundary(
  entry: LeaveEntry,
  dates: readonly string[],
  edge: LeaveEdge,
  boundary: number,
): LeaveEntry | undefined {
  const target = halfAtBoundary(dates, edge, boundary);
  if (!target) return;
  const first: HalfDay =
    edge === "start"
      ? target
      : {
          date: entry.start,
          part: entry.startHalf === "PM" ? "PM" : "AM",
        };
  const last: HalfDay =
    edge === "end"
      ? target
      : {
          date: entry.end,
          part: entry.endHalf === "AM" ? "AM" : "PM",
        };
  if (
    first.date > last.date ||
    (first.date === last.date && first.part === "PM" && last.part === "AM")
  )
    return;
  const single = first.date === last.date;
  const sameHalf = single && first.part === last.part;
  const startHalf = sameHalf ? first.part : first.part === "PM" ? "PM" : "FULL";
  const endHalf = sameHalf ? last.part : last.part === "AM" ? "AM" : "FULL";
  const { date: start } = first;
  const { date: end } = last;
  if (
    start === entry.start &&
    end === entry.end &&
    startHalf === entry.startHalf &&
    endHalf === entry.endHalf
  )
    return;
  const excludedDates = entry.excludedDates?.filter((day) => day >= start && day <= end);
  const next = { ...entry, start, end, startHalf, endHalf, excludedDates } satisfies LeaveEntry;
  return leaveDateRange(start, end).some((day) => leaveDayPart(next, day)) ? next : undefined;
}
