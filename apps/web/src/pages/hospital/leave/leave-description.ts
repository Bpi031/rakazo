import type { LeaveEntry, LeaveVersion } from "@rakazo/contracts";
import { leaveReasonLabel, leaveTypeLabel } from "@rakazo/contracts";
import { formatLeaveDates } from "./leave-date-label";
import { isFullLeaveCancellation } from "./request-editor";

export function toLeaveEntry(version: LeaveVersion): LeaveEntry {
  const { type, start, end, startHalf, endHalf, excludedDates, notes, additionalReasons } = version;
  return {
    type,
    start,
    end,
    startHalf,
    endHalf,
    excludedDates,
    notes,
    ...(additionalReasons?.length && { additionalReasons }),
  };
}
function leaveKind(entry: LeaveEntry) {
  return entry.additionalReasons?.length
    ? leaveReasonLabel(entry)
    : leaveTypeLabel(entry.type, true);
}

export function describeLeave(entry: LeaveEntry, locale = "en") {
  const date = formatLeaveDates(entry, locale);
  const kind = leaveKind(entry);
  if (isFullLeaveCancellation(entry)) return `Cancel leave / ${kind} / ${date}`;
  return [
    kind,
    date,
    ...(entry.excludedDates?.length ? [`Except ${entry.excludedDates.join(", ")}`] : []),
  ].join(" / ");
}
