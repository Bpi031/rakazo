import { z } from "zod";
import type {
  HospitalDoctor,
  LeaveEntry,
  LeaveRequest,
  LeaveVersion,
  MonthlyDoctor,
} from "./hospital.js";

/** Recognised grades have one classification for the calendar and daily limits. */
export function hospitalPositionSenior(position: string): boolean | undefined {
  const grade = position
    .trim()
    .toUpperCase()
    .replace(/[.\s_-]+/g, " ");
  if (
    /^(JUNIOR AC|JR AC|J AC|JAC|JUNIOR ASSOCIATE CONSULTANT|RS|RT|RESIDENT|RESIDENT TRAINEE)$/.test(
      grade,
    )
  )
    return false;
  if (/^(CON|CONSULTANT|SMO|SENIOR MEDICAL OFFICER|AC|ASSOCIATE CONSULTANT)$/.test(grade))
    return true;
  return undefined;
}

// Policy defaults from the leave checker. Recommendations never change a decision.
export const leaveCategories = {
  L1: { short: "MatL", name: "Maternity Leave", limit: 100 },
  L2: { short: "MarL", name: "Marriage Leave", limit: 10 },
  L3: { short: "PatL", name: "Paternity Leave", limit: 10 },
  L4: { short: "EL", name: "Exam Leave", limit: 10 },
  L5: { short: "SL", name: "Sick Leave", limit: 30 },
  L6: { short: "AL", name: "Annual Leave", limit: 30 },
  L7: { short: "CCL", name: "Child Care Leave", limit: 10 },
  L8: { short: "OCL-A", name: "Overseas Conference Leave (Active)", limit: 14 },
  L9: { short: "OCL-I", name: "Overseas Conference Leave (Inactive)", limit: 14 },
  L10: { short: "StL", name: "Study Leave for a Course", limit: 30 },
  L11: { short: "EA", name: "Eye Attachment (FM only)", limit: 14 },
  L12: { short: "Other", name: "Other", limit: 30 },
} as const;

export type LeaveCategory = keyof typeof leaveCategories;
export const leaveCategoryCodes = Object.keys(leaveCategories) as LeaveCategory[];

export function leaveReasonKey(reason: string) {
  return reason.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}
export const maxAdditionalLeaveReasons = 6;
export const additionalLeaveReasonsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(48)
      .regex(/^[^\p{Cc}]*$/u),
  )
  .max(maxAdditionalLeaveReasons)
  .refine(
    (reasons) => new Set(reasons.map(leaveReasonKey)).size === reasons.length,
    "Choose distinct reasons",
  );

export function leaveTypeLabel(type: string, full = false) {
  const category = leaveCategories[type as LeaveCategory];
  if (!category || !Object.hasOwn(leaveCategories, type)) return type;
  return full && category.name !== category.short
    ? `${category.short} (${category.name})`
    : category.short;
}

export function leaveReasonLabel(entry: Pick<LeaveEntry, "type" | "additionalReasons">) {
  const type = leaveTypeLabel(entry.type);
  const reasons = (entry.additionalReasons ?? []).filter(
    (reason) => leaveReasonKey(reason) !== leaveReasonKey(type),
  );
  return [...reasons, type].join(" + ");
}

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
    deadlineDay: z.number().int().min(1).max(31).optional(),
    dailyJunior: z.number().int().min(0).max(10000),
    dailySenior: z.number().int().min(0).max(10000),
    totalDays: z.number().min(0).max(366),
    limits: z
      .record(z.string().regex(/^L([1-9]|1[0-2])$/), z.number().min(0).max(366))
      .refine((limits) => leaveCategoryCodes.every((code) => limits[code] !== undefined)),
    holidays: z.array(z.iso.date()).max(1000),
    majorHolidays: z.array(z.iso.date()).max(1000),
    wardLeaveFrom: z
      .string()
      .regex(/^20\d\d-(0[1-9]|1[0-2])$/)
      .optional(),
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

export function leaveDayPart(
  entry: Pick<LeaveEntry, "start" | "end" | "startHalf" | "endHalf" | "excludedDates">,
  date: string,
): LeaveEntry["startHalf"] | undefined {
  if (date < entry.start || date > entry.end || entry.excludedDates?.includes(date)) return;
  if (entry.start === entry.end) {
    return entry.startHalf === "FULL" ? entry.endHalf : entry.startHalf;
  }
  if (entry.start === date && entry.startHalf === "PM") return "PM";
  if (entry.end === date && entry.endHalf === "AM") return "AM";
  return "FULL";
}

// Use the hospital calendar even for doctors submitting from abroad.
export function firstLeaveStart(deadlineDay?: number, now = new Date()) {
  if (!deadlineDay) return;
  const local = new Date(now.getTime() + 8 * 3600000);
  const offset = local.getUTCDate() <= deadlineDay ? 1 : 2;
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + offset, 1))
    .toISOString()
    .slice(0, 10);
}

export function withinLeaveDeadline(entry: LeaveEntry, firstStart?: string, previous?: LeaveEntry) {
  if (!firstStart || entry.start >= firstStart) return true;
  // Allow cancellations and reductions, but never add time to a closed request.
  if (!previous) return false;
  return leaveDateRange(entry.start, entry.end).every((date) => {
    const part = leaveDayPart(entry, date);
    const prior = leaveDayPart(previous, date);
    return !part || prior === "FULL" || prior === part;
  });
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
  observe?: (item: Candidate, message: string, dates: string[]) => void,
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
    const weekendDates: string[] = [];
    let anchored = false;
    const group = new Set<Candidate>();
    for (let time = Date.parse(start); time <= Date.parse(end); time += dayMs) {
      const date = new Date(time);
      const iso = date.toISOString().slice(0, 10);
      const dow = date.getUTCDay();
      if (dow === 0 || dow === 6) {
        weekend = true;
        weekendDates.push(iso);
      }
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
      if (weekend && !anchored) {
        const message = "Weekend without a full Friday or Monday";
        flag(item, message);
        observe?.(
          item,
          message,
          weekendDates.filter((date) => coverage.get(date)?.has(item)),
        );
      }
      if (item.entry.type === "L2") continue;
      for (const holiday of holidays) {
        if (start < holiday.start && end > holiday.end) {
          const message = `Spans major holiday starting ${holiday.start}`;
          flag(item, message);
          observe?.(item, message, [holiday.start]);
        }
      }
    }
  }
}

/** Removing an anchor can introduce a violation in another, already approved request. */
function changedApprovalWarnings(
  doctor: HospitalDoctor,
  approved: LeaveRequest[],
  target: LeaveRequest,
  proposed: LeaveVersion,
  settings: LeaveSettings,
) {
  const baseline = approved.map((request) => ({
    id: request.id,
    doctor,
    entry: request.versions[0]!,
  }));
  const changed = [
    ...baseline.filter((item) => item.id !== target.id),
    { id: target.id, doctor, entry: proposed },
  ];
  function violations(entries: Candidate[]) {
    const result = new Map<string, { message: string; date: string }>();
    checkIntervals(
      entries,
      settings,
      () => {},
      (item, message, dates) => {
        if (item.id === target.id || item.entry.status !== "approved") return;
        for (const date of dates)
          result.set(JSON.stringify([item.id, message, date]), { message, date });
      },
    );
    return result;
  }
  const before = violations(baseline);
  const added = new Map<string, Set<string>>();
  for (const [key, issue] of violations(changed)) {
    if (before.has(key)) continue;
    const dates = added.get(issue.message) ?? new Set<string>();
    dates.add(issue.date);
    added.set(issue.message, dates);
  }
  return [...added].map(([message, dates]) => {
    const affected = [...dates].sort().join(", ");
    return message === "Weekend without a full Friday or Monday"
      ? `Change leaves approved weekend dates without a full Friday or Monday / ${affected}`
      : `Change introduces a holiday-span warning for approved leave / ${affected}`;
  });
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

type MonthlyParticipation = Readonly<
  Record<string, Readonly<Record<string, Pick<MonthlyDoctor, "participation">>>>
>;

/** Rank proposals separately from final approval. A pending amendment may not release a reserved slot. */
export function checkLeaveRequests(
  doctors: HospitalDoctor[],
  requests: LeaveRequest[],
  settings: LeaveSettings = defaultLeaveSettings,
  months: MonthlyParticipation = {},
) {
  const warnings = new Map<string, Set<string>>();
  function flag(item: Candidate, message: string) {
    if (item.entry.status === "pending") warnings.get(item.id)?.add(message);
  }
  const roster = new Map(doctors.map((doctor) => [doctor.id, doctor]));
  const isSenior = (doctor: HospitalDoctor) =>
    hospitalPositionSenior(doctor.position) ?? doctor.senior;
  function groupKey(doctor: HospitalDoctor) {
    return `${isSenior(doctor) ? "Senior" : "Junior"} ${doctor.specialty.trim().toLowerCase()}`;
  }
  const headcounts = new Map<string, Map<string, number>>();
  function specialtyLimit(date: string, key: string) {
    // A single application may span months with different rotations.
    const month = date.slice(0, 7);
    let groups = headcounts.get(month);
    if (!groups) {
      groups = new Map();
      const roster = months[month];
      for (const doctor of doctors) {
        if (!doctor.active || !doctor.verified || !doctor.specialty.trim()) continue;
        const participation = roster?.[doctor.id]?.participation;
        if (participation === "Out1" || participation === "Out2") continue;
        const group = groupKey(doctor);
        groups.set(group, (groups.get(group) ?? 0) + 1);
      }
      headcounts.set(month, groups);
    }
    return Math.max(1, Math.floor((groups.get(key) ?? 0) / 2));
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
      const senior = isSenior(doctor);
      const grade = senior ? "Senior" : "Junior";
      function check(key: string, max: number, label: string) {
        const people = count.get(key) ?? new Set<string>();
        if (!people.has(doctor.id) && people.size >= max && entry.type !== "L1") {
          flag(item, `${date} / ${label} limit ${max}`);
        }
        people.add(doctor.id);
        count.set(key, people);
      }
      check(grade, senior ? settings.dailySenior : settings.dailyJunior, grade);
      if (doctor.specialty.trim()) {
        const key = groupKey(doctor);
        check(key, specialtyLimit(date, key), `${grade} ${doctor.specialty}`);
      }
    }
  }
  return new Map([...warnings].map(([id, issues]) => [id, [...issues]]));
}

/** Evaluate each pending decision against effective approvals, without assuming other pending changes pass. */
export function checkLeaveDecisions(
  doctors: HospitalDoctor[],
  requests: LeaveRequest[],
  settings: LeaveSettings = defaultLeaveSettings,
  selected?: ReadonlySet<string>,
  months: MonthlyParticipation = {},
) {
  const result = new Map<string, string[]>();
  const targets = requests.filter(
    (request) =>
      (!selected || selected.has(request.id)) && latestLeave(request)?.status === "pending",
  );
  const targetDoctors = new Set(targets.map((request) => request.doctorId));
  const neededDates = new Set(
    targets.flatMap((request) => {
      const entry = latestLeave(request)!;
      return leaveDateRange(entry.start, entry.end);
    }),
  );
  const orderedDates = [...neededDates].sort();
  const first = orderedDates[0],
    last = orderedDates.at(-1);
  const effectiveByDoctor = new Map<string, LeaveRequest[]>();
  const effectiveByDate = new Map<string, LeaveRequest[]>();
  for (const request of requests) {
    const effective = latestLeave(request, true);
    if (!effective) continue;
    const snapshot = { ...request, versions: [effective] };
    if (targetDoctors.has(request.doctorId)) {
      const personal = effectiveByDoctor.get(request.doctorId) ?? [];
      personal.push(snapshot);
      effectiveByDoctor.set(request.doctorId, personal);
    }
    if (!first || !last || effective.end < first || effective.start > last) continue;
    for (const date of leaveDateRange(effective.start, effective.end)) {
      if (!neededDates.has(date)) continue;
      if (!leaveDayPart(effective, date)) continue;
      const daily = effectiveByDate.get(date) ?? [];
      daily.push(snapshot);
      effectiveByDate.set(date, daily);
    }
  }
  for (const target of targets) {
    const proposed = latestLeave(target);
    if (proposed?.status !== "pending") continue;
    const relevant = new Map<string, LeaveRequest>();
    for (const request of effectiveByDoctor.get(target.doctorId) ?? [])
      relevant.set(request.id, request);
    for (const date of leaveDateRange(proposed.start, proposed.end))
      for (const request of effectiveByDate.get(date) ?? []) relevant.set(request.id, request);
    relevant.set(target.id, { ...target, versions: [proposed] });
    const decision = [...relevant.values()];
    const warnings = checkLeaveRequests(doctors, decision, settings, months).get(target.id) ?? [];
    const doctor = doctors.find((person) => person.id === target.doctorId);
    const consequences = doctor
      ? changedApprovalWarnings(
          doctor,
          effectiveByDoctor.get(target.doctorId) ?? [],
          target,
          proposed,
          settings,
        )
      : [];
    result.set(target.id, [...new Set([...warnings, ...consequences])]);
  }
  return result;
}
