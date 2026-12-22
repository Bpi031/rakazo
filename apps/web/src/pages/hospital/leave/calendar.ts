import type {
  HospitalApprovedLeave,
  HospitalLeaveCalendarDoctor,
  LeaveEntry,
  LeaveRequest,
} from "@rakazo/contracts";
import {
  hospitalPositionSenior,
  latestLeave,
  leaveDateRange,
  leaveDayPart,
  leaveMonthDates,
  leaveReasonLabel,
  leaveTypeLabel,
} from "@rakazo/contracts";

export type CalendarInterval = {
  start: number;
  end: number;
  label: string;
  /** Day coordinates within this month. A half day starts or ends at the middle of its cell. */
  lineStart: number;
  lineEnd: number;
  continuesFrom: boolean;
  continuesTo: boolean;
  description: string;
  doctor: string;
  from: string;
  to: string;
  type: string;
  reasons?: string;
  id: string;
  requestId: string;
  startsRequest: boolean;
  endsRequest: boolean;
};
export type CalendarBand = { title: string; lanes: CalendarInterval[][]; misc: boolean };
export type LeaveCalendar = {
  month: string;
  dates: string[];
  bands: CalendarBand[];
  scope: "all" | "annual";
};

function bandFor(doctor: HospitalLeaveCalendarDoctor) {
  const grade = hospitalPositionSenior(doctor.position);
  if (grade !== undefined) return grade ? 0 : 2;
  return doctor.senior ? 1 : 3;
}

export function hasEffectiveLeaveInMonth(request: LeaveRequest, month: string) {
  const current = latestLeave(request, true);
  return !!current && leaveMonthDates(month).some((date) => leaveDayPart(current, date));
}

export function buildLeaveCalendar(
  month: string,
  doctors: readonly HospitalLeaveCalendarDoctor[],
  requests: readonly LeaveRequest[],
  annualOnly = false,
): LeaveCalendar {
  const entries = requests.flatMap((request) => {
    const period = latestLeave(request, true);
    return period ? [{ id: request.id, doctorId: request.doctorId, period }] : [];
  });
  return layoutLeaveCalendar(month, doctors, entries, annualOnly, true);
}

type CalendarSource = HospitalApprovedLeave & {
  period: Pick<LeaveEntry, "additionalReasons">;
};

export function layoutLeaveCalendar(
  month: string,
  doctors: readonly HospitalLeaveCalendarDoctor[],
  entries: readonly CalendarSource[],
  annualOnly = false,
  privateReasons = false,
): LeaveCalendar {
  const dates = leaveMonthDates(month);
  const directory = new Map(doctors.map((d) => [d.id, d]));
  const names = new Map<string, number>();
  for (const { name } of doctors) names.set(name, (names.get(name) ?? 0) + 1);
  const bands: CalendarBand[] = ["CON / SMO / AC", "Misc", "Junior AC / RS / RT", "Misc"].map(
    (title) => ({ title, lanes: [], misc: title === "Misc" }),
  );
  const list: { band: CalendarBand; item: CalendarInterval }[] = [];
  for (const { id, doctorId, period: entry } of entries) {
    const doctor = directory.get(doctorId);
    if (!doctor || (annualOnly && entry.type !== "L6")) continue;
    const ranges: { first: string; last: string }[] = [];
    let range: (typeof ranges)[number] | undefined;
    for (const date of leaveDateRange(entry.start, entry.end)) {
      if (!leaveDayPart(entry, date)) range = undefined;
      else if (range) range.last = date;
      else {
        range = { first: date, last: date };
        ranges.push(range);
      }
    }
    for (const segment of ranges) {
      const start = dates.findIndex((d) => d >= segment.first);
      const end = dates.findLastIndex((d) => d <= segment.last);
      if (start < 0 || end < start) continue;
      const part = (date: string) => {
        const half = leaveDayPart(entry, date);
        return half && half !== "FULL" ? ` ${half}` : "";
      };
      const from = segment.first + part(segment.first);
      const to = segment.last + part(segment.last);
      const baseName = doctor.name || doctor.corpId;
      const name = baseName + (doctor.active ? "" : " [Inactive]");
      const band = bands[bandFor(doctor)];
      if (!band) continue;
      const first = part(dates[start] ?? "");
      const last = end === start ? "" : part(dates[end] ?? "");
      const displayName = (names.get(baseName) ?? 0) > 1 ? `${name} (${doctor.corpId})` : name;
      const label = displayName + first + (last ? ` –${last}` : "");
      const kind = leaveTypeLabel(entry.type);
      const combined = privateReasons ? leaveReasonLabel(entry) : kind;
      const reasons = combined === kind ? undefined : combined;
      list.push({
        band,
        item: {
          start,
          end,
          label,
          lineStart: start + Number(first === " PM") / 2,
          lineEnd: end + 1 - Number((start === end ? first : last) === " AM") / 2,
          continuesFrom: segment.first < dates[start]!,
          continuesTo: segment.last > dates[end]!,
          doctor: `${name} (${doctor.corpId})`,
          from,
          to,
          type: entry.type,
          reasons,
          id: ranges.length === 1 ? id : `${id}/${segment.first}`,
          requestId: id,
          startsRequest: segment.first === entry.start && segment.first === dates[start],
          endsRequest: segment.last === entry.end && segment.last === dates[end],
          description: [name, doctor.corpId, reasons ?? kind].join(" / "),
        },
      });
    }
  }
  list.sort(
    (a, b) =>
      a.item.start - b.item.start ||
      b.item.end - a.item.end ||
      a.item.doctor.localeCompare(b.item.doctor),
  );
  for (const { band, item } of list) {
    const row = band.lanes.find((lane) => (lane.at(-1)?.end ?? -1) < item.start);
    if (row) row.push(item);
    else band.lanes.push([item]);
  }
  for (const band of bands) if (!band.lanes.length) band.lanes.push([]);
  return { month, dates, bands, scope: annualOnly ? "annual" : "all" };
}

export function leaveWeekday(date: string) {
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(date).getUTCDay()] ?? "";
}
