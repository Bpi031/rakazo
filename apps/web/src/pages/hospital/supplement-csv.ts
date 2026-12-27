import type { HospitalResult } from "@rakazo/contracts";
import {
  hospitalActions,
  leaveDayPart,
  leaveMonthDates,
  rosterParticipation,
} from "@rakazo/contracts";
import { isRosterRequest } from "../../lib/call-requests";
import { encodeCsv } from "../../lib/csv";

const headings = [
  "Corp ID",
  "Doctor Name",
  "Position",
  "Team",
  "Priority",
  "Participation",
  "Planned Leave",
  "Duty Requests",
] as const;

export const isSupplementMonth = (month: string) =>
  hospitalActions.directory.shape.month.safeParse(month).success;

function compactAvailability(days: ReadonlyMap<number, number>, monthLength: number): string {
  const labels: string[] = [];
  for (let day = 1; day <= monthLength; day++) {
    const value = days.get(day);
    if (value === 1 || value === 2) {
      labels.push(`${day}${value === 1 ? "am" : "pm"}`);
    } else if (value === 3) {
      let last = day;
      while (days.get(last + 1) === 3) last++;
      labels.push(last === day ? String(day) : `${day}-${last}`);
      day = last;
    }
  }
  return labels.join(", ");
}

type Supplement = HospitalResult<"supplement">;
type Omitted = {
  contacts: number;
  monthly: number;
  leave: number;
  duty: number;
  duplicateDuty: number;
};
type DutyLabel = { day: number; kind: string };

export function buildScheduleSupplement(
  month: string,
  directory: Supplement["directory"],
  leave: Supplement["leave"],
  duty: Supplement["duty"],
):
  | { ok: false; reason: "scope-mismatch" | "ambiguous-doctors" }
  | {
      ok: true;
      csv: string;
      omitted: Omitted;
      defaulted: { id: string; name: string; corpId: string }[];
    } {
  if (
    !isSupplementMonth(month) ||
    !directory.spaceId ||
    leave.spaceId !== directory.spaceId ||
    duty.spaceId !== directory.spaceId ||
    duty.month !== month
  )
    return { ok: false, reason: "scope-mismatch" };

  const doctors = directory.doctors
    .filter((doctor) => doctor.active && doctor.verified)
    .sort((a, b) => a.name.localeCompare(b.name) || a.corpId.localeCompare(b.corpId));
  const ids = new Set<string>();
  const verifiedCorpIds = new Set<string>();
  // An ambiguous verified ID cannot safely produce a scheduling row. Names are only labels.
  for (const { corpId } of directory.doctors.filter((doctor) => doctor.verified)) {
    if (!corpId || verifiedCorpIds.has(corpId)) return { ok: false, reason: "ambiguous-doctors" };
    verifiedCorpIds.add(corpId);
  }
  const byCorpId = new Map<string, string>();
  for (const doctor of doctors) {
    if (!doctor.id || ids.has(doctor.id)) return { ok: false, reason: "ambiguous-doctors" };
    ids.add(doctor.id);
    byCorpId.set(doctor.corpId, doctor.id);
  }

  const omitted: Omitted = {
    contacts: directory.doctors.length - doctors.length,
    // Older rows can survive deactivation. Never turn a hidden profile into a staffing candidate.
    monthly: Object.keys(directory.monthly).filter((id) => !ids.has(id)).length,
    leave: 0,
    duty: 0,
    duplicateDuty: 0,
  };
  const dates = leaveMonthDates(month);
  const dateToDay = new Map(dates.map((date, i) => [date, i + 1]));
  const leaveById = new Map<string, Map<number, number>>();
  for (const entry of leave.entries) {
    // The source already contains only effective approved versions. Expand within the selected
    // month, applying the same half-day and exclusion rules as Leave Management.
    const matches = dates.flatMap((date, i) => {
      const part = leaveDayPart(entry.period, date);
      return part ? [{ day: i + 1, mask: part === "AM" ? 1 : part === "PM" ? 2 : 3 }] : [];
    });
    if (!matches.length) continue;
    if (!ids.has(entry.doctorId)) {
      omitted.leave++;
      continue;
    }
    const days = leaveById.get(entry.doctorId) ?? new Map<number, number>();
    for (const { day, mask } of matches) days.set(day, (days.get(day) ?? 0) | mask);
    leaveById.set(entry.doctorId, days);
  }

  const dutyById = new Map<string, Map<string, DutyLabel>>();
  for (const row of duty.requests) {
    // The manager endpoint excludes withdrawn and manager-excluded rows. Its own CSV uses the
    // same identity/legacy check. Match verified Corp ID, never a submitted name or alias.
    const doctorId = row.corpId ? byCorpId.get(row.corpId) : undefined;
    const day = dateToDay.get(row.date);
    if (!isRosterRequest(row) || !doctorId || !day) {
      omitted.duty++;
      continue;
    }
    const kind = row.kind.replaceAll("_", "-");
    const requests = dutyById.get(doctorId) ?? new Map<string, DutyLabel>();
    const key = `${day}-${kind}`;
    if (requests.has(key)) omitted.duplicateDuty++;
    else requests.set(key, { day, kind });
    dutyById.set(doctorId, requests);
  }
  const defaulted: { id: string; name: string; corpId: string }[] = [];
  const csv = encodeCsv([
    headings,
    ...doctors.map(({ id, corpId, name, position }) => {
      const monthly = Object.hasOwn(directory.monthly, id) ? directory.monthly[id] : undefined;
      if (!monthly?.participation) defaulted.push({ id, name, corpId });
      const requests = [...(dutyById.get(id)?.values() ?? [])]
        .sort((a, b) => a.day - b.day || a.kind.localeCompare(b.kind))
        .map(({ day, kind }) => `${day}-${kind}`)
        .join(", ");
      const days = leaveById.get(id);
      return [
        corpId,
        name,
        position,
        monthly?.team ?? "",
        monthly?.priority ?? "",
        rosterParticipation(monthly?.participation),
        days ? compactAvailability(days, dates.length) : "",
        requests,
      ];
    }),
  ]);
  return { ok: true, csv, omitted, defaulted };
}
