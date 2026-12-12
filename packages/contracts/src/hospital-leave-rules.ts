import { z } from "zod";
import type { HospitalDoctor, LeaveEntry, LeaveRequest, LeaveVersion } from "./hospital.js";
// Policy defaults from the leave checker. Recommendations never change a decision.
export const leaveCategories = {
  L1: { name: "Maternity", limit: 100 },
  L2: { name: "Marriage", limit: 10 },
  L3: { name: "Paternity", limit: 10 },
  L4: { name: "Exam", limit: 10 },
  L5: { name: "Sick", limit: 30 },
  L6: { name: "Annual", limit: 30 },
  L7: { name: "Child care", limit: 10 },
  L8: { name: "Overseas conference (active)", limit: 14 },
  L9: { name: "Overseas conference (inactive)", limit: 14 },
  L10: { name: "Study course", limit: 30 },
  L11: { name: "Eye attachment (FM only)", limit: 14 },
  L12: { name: "Other", limit: 30 },
} as const;

export type LeaveCategory = keyof typeof leaveCategories;
export const leaveCategoryCodes = Object.keys(leaveCategories) as LeaveCategory[];

const dayMs = 86_400_000;

export function leaveDateRange(first: string, last: string): string[] {
  const start = Date.parse(first);
  const end = Date.parse(last);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end < start ||
    new Date(start).toISOString().slice(0, 10) !== first ||
    new Date(end).toISOString().slice(0, 10) !== last ||
    end - start > 366 * dayMs
  )
    return [];
  return Array.from({ length: (end - start) / dayMs + 1 }, (_, offset) =>
    new Date(start + offset * dayMs).toISOString().slice(0, 10),
  );
}

export function leaveMonthDates(month: string): string[] {
  const first = `${month}-01`;
  const date = new Date(first);
  if (!Number.isFinite(date.valueOf())) return [];
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return leaveDateRange(first, date.toISOString().slice(0, 10));
}

export const leaveSettingsSchema = z
  .object({
    dailyJunior: z.number().int().min(0).max(10000),
    dailySenior: z.number().int().min(0).max(10000),
    totalDays: z.number().min(0).max(366),
    limits: z
      .record(z.string().regex(/^L([1-9]|1[0-2])$/), z.number().min(0).max(366))
      .refine((limits) => leaveCategoryCodes.every((code) => limits[code] !== undefined)),
    holidays: z.array(z.iso.date()).max(1000),
    majorHolidays: z.array(z.iso.date()).max(1000),
  })
  .strict();

export type LeaveSettings = z.infer<typeof leaveSettingsSchema>;

export const defaultLeaveSettings: LeaveSettings = {
  dailyJunior: 6,
  dailySenior: 6,
  totalDays: 60,
  limits: Object.fromEntries(leaveCategoryCodes.map((code) => [code, leaveCategories[code].limit])),
  holidays: [],
  majorHolidays: [],
};

export function leaveDayPart(entry: LeaveEntry, date: string): LeaveEntry["startHalf"] | undefined {
  if (date < entry.start || date > entry.end || entry.excludedDates?.includes(date)) return;
  if (entry.start === entry.end) {
    return entry.startHalf === "FULL" ? entry.endHalf : entry.startHalf;
  }
  if (entry.start === date && entry.startHalf === "PM") return "PM";
  if (entry.end === date && entry.endHalf === "AM") return "AM";
  return "FULL";
}

export function leaveDays(entry: LeaveEntry, holidays: readonly string[] = []): number {
  const excluded = new Set([...holidays, ...(entry.excludedDates ?? [])]);
  return leaveDateRange(entry.start, entry.end).reduce(
    (total, date) =>
      total + (excluded.has(date) ? 0 : leaveDayPart(entry, date) === "FULL" ? 1 : 0.5),
    0,
  );
}

export function latestLeave(request: LeaveRequest, approvedOnly = false): LeaveVersion | undefined {
  let latest: LeaveVersion | undefined;
  for (const version of request.versions) {
    if (approvedOnly && version.status !== "approved") continue;
    if (!latest || version.version > latest.version) latest = version;
  }
  return latest;
}

type Candidate = {
  id: string;
  doctor: HospitalDoctor;
  entry: LeaveVersion;
};

function spans(dates: Iterable<string>) {
  const ranges: { start: string; end: string }[] = [];
  for (const date of [...new Set(dates)].sort()) {
    const previous = ranges.at(-1);
    if (previous && Date.parse(date) - Date.parse(previous.end) === dayMs) previous.end = date;
    else ranges.push({ start: date, end: date });
  }
  return ranges;
}

function checkIntervals(
  entries: Candidate[],
  settings: LeaveSettings,
  flag: (item: Candidate, message: string) => void,
) {
  const coverage = new Map<string, Set<Candidate>>();
  for (const item of entries) {
    for (const date of leaveDateRange(item.entry.start, item.entry.end)) {
      if (!leaveDayPart(item.entry, date)) continue;
      const onDate = coverage.get(date) ?? new Set<Candidate>();
      onDate.add(item);
      coverage.set(date, onDate);
    }
  }
  const holidays = spans(settings.majorHolidays);
  for (const { start, end } of spans(coverage.keys())) {
    let weekend = false;
    let anchored = false;
    const group = new Set<Candidate>();
    for (let time = Date.parse(start); time <= Date.parse(end); time += dayMs) {
      const date = new Date(time);
      const iso = date.toISOString().slice(0, 10);
      const dow = date.getUTCDay();
      if (dow === 0 || dow === 6) weekend = true;
      const parts = new Set<LeaveEntry["startHalf"] | undefined>();
      for (const item of coverage.get(iso) ?? []) {
        group.add(item);
        parts.add(leaveDayPart(item.entry, iso));
      }
      if ((dow === 1 || dow === 5) && (parts.has("FULL") || (parts.has("AM") && parts.has("PM"))))
        anchored = true;
    }
    for (const item of group) {
      if (item.entry.type === "L1") continue;
      if (weekend && !anchored) flag(item, "Weekend without a full Friday or Monday");
      if (item.entry.type === "L2") continue;
      for (const holiday of holidays) {
        if (start < holiday.start && end > holiday.end)
          flag(item, `Spans major holiday starting ${holiday.start}`);
      }
    }
  }
}

function ranked(a: Candidate, b: Candidate) {
  return (
    Number(b.entry.status === "approved") - Number(a.entry.status === "approved") ||
    Number(a.entry.type.slice(1)) - Number(b.entry.type.slice(1)) ||
    a.entry.submittedAt.localeCompare(b.entry.submittedAt) ||
    a.id.localeCompare(b.id)
  );
}

function checkCaps(
  entries: Candidate[],
  settings: LeaveSettings,
  flag: (item: Candidate, message: string) => void,
) {
  const totals = new Map<string, number>();
  for (const item of [...entries].sort(
    (a, b) =>
      Number(b.entry.status === "approved") - Number(a.entry.status === "approved") ||
      a.entry.submittedAt.localeCompare(b.entry.submittedAt),
  )) {
    const days = leaveDays(item.entry, settings.holidays);
    const month = item.entry.start.slice(0, 7);
    const type = item.entry.type;
    for (const [name, max] of [
      ["Total", settings.totalDays],
      [type, settings.limits[type] ?? 30],
    ] as const) {
      const key = month + name;
      const used = (totals.get(key) ?? 0) + days;
      totals.set(key, used);
      if (used > max) flag(item, `${name} limit exceeded (${used} of ${max} days)`);
    }
  }
}

/** Rank proposals separately from final approval. A pending amendment may not release a reserved slot. */
export function checkLeaveRequests(
  doctors: HospitalDoctor[],
  requests: LeaveRequest[],
  settings: LeaveSettings = defaultLeaveSettings,
) {
  const warnings = new Map<string, Set<string>>();
  function flag(item: Candidate, message: string) {
    if (item.entry.status === "pending") warnings.get(item.id)?.add(message);
  }
  const roster = new Map(doctors.map((doctor) => [doctor.id, doctor]));
  function groupKey(doctor: HospitalDoctor) {
    return `${doctor.senior ? "Senior" : "Junior"} ${doctor.specialty.trim().toLowerCase()}`;
  }
  const groups = new Map<string, number>();
  for (const doctor of doctors) {
    if (doctor.active && doctor.verified)
      groups.set(groupKey(doctor), (groups.get(groupKey(doctor)) ?? 0) + 1);
  }
  const personal = new Map<string, Candidate[]>();
  const daily = new Map<string, Candidate[]>();
  const excluded = new Set(settings.holidays);
  for (const request of requests) {
    const doctor = roster.get(request.doctorId);
    const mostRecent = latestLeave(request);
    const effective = latestLeave(request, true);
    const proposed = mostRecent?.status === "pending" ? mostRecent : undefined;
    const entry = proposed ?? effective;
    if (!entry) continue;
    if (proposed) warnings.set(request.id, new Set());
    if (!doctor) {
      warnings.get(request.id)?.add("Doctor missing from directory");
      continue;
    }
    const item = { id: request.id, doctor, entry };
    if (!doctor.verified || !doctor.active) flag(item, "Confirm doctor identity and active status");
    const items = personal.get(doctor.id) ?? [];
    items.push(item);
    personal.set(doctor.id, items);
    for (const candidate of [effective, proposed]) {
      if (!candidate) continue;
      for (const date of leaveDateRange(candidate.start, candidate.end)) {
        if (!leaveDayPart(candidate, date)) continue;
        const onDate = daily.get(date) ?? [];
        onDate.push({ ...item, entry: candidate });
        daily.set(date, onDate);
      }
    }
  }
  for (const entries of personal.values()) {
    checkIntervals(entries, settings, flag);
    checkCaps(entries, settings, flag);
  }
  for (const [date, entries] of daily) {
    const count = new Map<string, Set<string>>();
    const applications = new Map<string, Candidate[]>();
    for (const item of entries.sort(ranked)) {
      const { doctor, entry } = item;
      const samePerson = applications.get(doctor.id) ?? [];
      const part = leaveDayPart(entry, date);
      for (const other of samePerson) {
        if (other.id === item.id) continue;
        const otherPart = leaveDayPart(other.entry, date);
        if (part !== "FULL" && otherPart !== "FULL" && part !== otherPart) continue;
        if (other.entry.status === "approved") flag(item, `Overlaps approved leave on ${date}`);
        else {
          flag(other, `Overlaps another request on ${date}`);
          flag(item, `Overlaps another request on ${date}`);
        }
      }
      samePerson.push(item);
      applications.set(doctor.id, samePerson);
      if (excluded.has(date) || !doctor.active || !doctor.verified) continue;
      const grade = doctor.senior ? "Senior" : "Junior";
      function check(key: string, max: number, label: string) {
        const people = count.get(key) ?? new Set<string>();
        if (!people.has(doctor.id) && people.size >= max && entry.type !== "L1") {
          flag(item, `${date} / ${label} limit ${max}`);
        }
        people.add(doctor.id);
        count.set(key, people);
      }
      check(grade, doctor.senior ? settings.dailySenior : settings.dailyJunior, grade);
      if (doctor.specialty.trim()) {
        const key = groupKey(doctor);
        check(
          key,
          Math.max(1, Math.floor((groups.get(key) ?? 0) / 2)),
          `${grade} ${doctor.specialty}`,
        );
      }
    }
  }
  return new Map([...warnings].map(([id, issues]) => [id, [...issues]]));
}
