import type { HospitalWardDoctor } from "@rakazo/contracts";
import { latestLeave, leaveDateRange, leaveDayPart } from "@rakazo/contracts";
import type { HospitalState } from "./hospital-store.js";

export function plannedLeave(
  state: HospitalState,
  doctorId: string,
  month: string,
): HospitalWardDoctor["leave"] {
  const leave = new Map<string, "FULL" | "AM" | "PM">();
  let known = false;
  for (const request of state.requests) {
    if (request.doctorId !== doctorId) continue;
    if (
      request.versions.some(
        (v) =>
          v.status === "approved" && v.start.slice(0, 7) <= month && v.end.slice(0, 7) >= month,
      )
    )
      known = true;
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
