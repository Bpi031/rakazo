import type { LeaveEntry } from "@rakazo/contracts";
import { leaveDateRange } from "@rakazo/contracts";

type Dates = Pick<LeaveEntry, "start" | "end">;
type Range = Dates &
  Pick<LeaveEntry, "startHalf" | "endHalf"> & {
    original?: Dates;
  };

export type RequestEditorDraft = {
  entry: LeaveEntry;
  doctorId?: string;
  corpId: string;
  expectedVersion?: number;
  // A single day can be moved or previewed as a range. Keep its duration until
  // the user edits an endpoint or restores a previously selected range.
  singlePart?: LeaveEntry["startHalf"];
  range?: Range;
  outsideDates?: string[];
  adjustedDate?: string;
  operation?: { payload: string; id: string };
};
export type RequestDraftStore = {
  entries: Map<string, RequestEditorDraft>;
  key: string;
  onEdit?: (draft: RequestEditorDraft, base: RequestEditorDraft) => void;
};

export function requestEditorDraft(
  entry: LeaveEntry,
  corpId: string,
  expectedVersion?: number,
  doctorId?: string,
): RequestEditorDraft {
  return {
    entry,
    doctorId,
    corpId,
    expectedVersion,
    singlePart: entry.start === entry.end ? entry.startHalf : undefined,
    range: entry.start === entry.end ? undefined : rangeParts(entry),
  };
}

function rangeParts({ start, end, startHalf, endHalf }: Range) {
  return { start, end, startHalf, endHalf };
}

function sameDates(dates: Dates | undefined, start: string, end: string) {
  return dates?.start === start && dates.end === end;
}

export function changeLeaveDates(
  draft: RequestEditorDraft,
  start: string,
  end: string,
): RequestEditorDraft {
  const { entry } = draft;
  // Keep hidden exclusions in the draft only. The submitted entry must be in range.
  const exclusions = draft.outsideDates?.length
    ? [...draft.outsideDates, ...(entry.excludedDates ?? [])].sort()
    : entry.excludedDates;
  const excludedDates = exclusions?.filter((day) => day >= start && day <= end);
  const outsideDates = exclusions?.filter((day) => day < start || day > end);
  if (start === end) {
    // Moving a single day carries its duration. Only a collapse from a range
    // needs to decide which of the two endpoint choices survived.
    const part =
      draft.singlePart ??
      (start && start === entry.end ? draft.range?.endHalf : draft.range?.startHalf) ??
      entry.startHalf;
    return {
      ...draft,
      outsideDates,
      singlePart: part,
      entry: { ...entry, start, end, excludedDates, startHalf: part, endHalf: part },
      adjustedDate: undefined,
    };
  }
  const { range } = draft;
  const restoring = sameDates(range, start, end) || sameDates(range?.original, start, end);
  const singlePart = restoring ? undefined : draft.singlePart;
  const first = singlePart ?? range?.startHalf;
  // Date-only edits keep the same endpoint choices. Remember the visible
  // interval as well as the original one, never an incomplete or single-day preview.
  const updateRange = range && !singlePart && start && start < end && !sameDates(range, start, end);
  return {
    ...draft,
    outsideDates,
    singlePart,
    range: updateRange
      ? { ...range, start, end, original: range.original ?? { start: range.start, end: range.end } }
      : range,
    entry: {
      ...entry,
      start,
      end,
      excludedDates,
      startHalf: first === "PM" ? "PM" : "FULL",
      endHalf: !singlePart && range?.endHalf === "AM" ? "AM" : "FULL",
    },
    adjustedDate: start && start < end && first === "AM" ? start : undefined,
  };
}

export function changeLeavePart(
  draft: RequestEditorDraft,
  half: LeaveEntry["startHalf"],
  last = false,
): RequestEditorDraft {
  const { entry } = draft;
  if ((last ? entry.endHalf : entry.startHalf) === half) return draft;
  const single = entry.start === entry.end;
  if (single) {
    const { range } = draft;
    return {
      ...draft,
      entry: { ...entry, startHalf: half, endHalf: half },
      singlePart: half,
      range:
        range?.start === entry.start
          ? { ...rangeParts(range), startHalf: half }
          : range?.end === entry.end
            ? { ...rangeParts(range), endHalf: half === "PM" ? "FULL" : half }
            : undefined,
    };
  }
  const next = last ? { ...entry, endHalf: half } : { ...entry, startHalf: half };
  // Changing the last day does not replace a morning temporarily shown as
  // a full first day. An explicit first-day change does replace it.
  const first = last ? (draft.singlePart ?? draft.range?.startHalf ?? entry.startHalf) : half;
  return {
    ...draft,
    entry: next,
    range: { ...rangeParts(next), startHalf: first },
    singlePart: undefined,
    adjustedDate: last ? draft.adjustedDate : undefined,
  };
}

export function isFullLeaveCancellation(entry: LeaveEntry): boolean {
  const dates = leaveDateRange(entry.start, entry.end);
  return dates.length > 0 && dates.every((date) => entry.excludedDates?.includes(date));
}

export function requestDraftChanged(draft: RequestEditorDraft, base: RequestEditorDraft): boolean {
  return (
    draft.doctorId !== base.doctorId ||
    draft.corpId !== base.corpId ||
    draft.expectedVersion !== base.expectedVersion ||
    JSON.stringify(draft.entry) !== JSON.stringify(base.entry)
  );
}
