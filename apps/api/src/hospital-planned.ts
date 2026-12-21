import type { HospitalPlannedLeave } from "@rakazo/contracts";
import { latestLeave, leaveDateRange, leaveDayPart } from "@rakazo/contracts";
import type { HospitalState } from "./hospital-store.js";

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
