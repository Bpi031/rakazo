import type {
  HospitalApprovedLeave,
  HospitalPlannedLeave,
  HospitalResult,
} from "@rakazo/contracts";
import { latestLeave, leaveDateRange, leaveDayPart, leaveMonthDates } from "@rakazo/contracts";
import type { HospitalState } from "./hospital-store.js";
import { doctorsForMonth } from "./hospital-store.js";

/** The roster needs effective absence dates, not the approvals workflow or private notes. */
export function approvedLeaveView(
  state: HospitalState,
  spaceId: string,
  month: string,
): HospitalResult<"plannedLeave"> {
  const dates = leaveMonthDates(month);
  const directory = new Map(doctorsForMonth(state, month).map((doctor) => [doctor.id, doctor]));
  for (const { doctor } of state.pastGuests ?? [])
    if (!directory.has(doctor.id)) directory.set(doctor.id, { ...doctor, active: false });
  const doctors = new Map<string, HospitalResult<"plannedLeave">["doctors"][number]>();
  const entries: HospitalApprovedLeave[] = [];
  for (const request of state.requests) {
    const doctor = directory.get(request.doctorId);
    const effective = latestLeave(request, true);
    if (!doctor || !effective || !dates.some((date) => leaveDayPart(effective, date))) continue;
    const { id, corpId, name, position, active, senior } = doctor;
    doctors.set(id, { id, corpId, name, position, active, senior });
    const { type, start, end, startHalf, endHalf, excludedDates } = effective;
    entries.push({
      id: request.id,
      doctorId: id,
      period: { type, start, end, startHalf, endHalf, ...(excludedDates && { excludedDates }) },
    });
  }
  const holidays = state.settings.holidays.filter((date) => date.startsWith(month + "-"));
  return { spaceId, doctors: [...doctors.values()], entries, ...(holidays.length && { holidays }) };
}

export function plannedLeave(
  state: HospitalState,
  doctorId: string,
  month: string,
): HospitalPlannedLeave {
  const leave = new Map<string, "FULL" | "AM" | "PM">();
  const known = usesLeaveSystem(state, month);
  for (const request of state.requests) {
    if (request.doctorId !== doctorId) continue;
    const approved = latestLeave(request, true);
    if (!approved) continue;
    for (const date of leaveDateRange(approved.start, approved.end)) {
      if (!date.startsWith(month)) continue;
      const part = leaveDayPart(approved, date);
      if (part) leave.set(date, leave.has(date) && leave.get(date) !== part ? "FULL" : part);
    }
  }
  return known ? [...leave.keys()].sort().map((date) => ({ date, part: leave.get(date)! })) : null;
}

export function usesLeaveSystem(state: HospitalState, month: string) {
  if (state.settings.wardLeaveFrom && month >= state.settings.wardLeaveFrom) return true;
  return state.requests.some((request) =>
    request.versions.some(
      (version) => version.start.slice(0, 7) <= month && version.end.slice(0, 7) >= month,
    ),
  );
}
