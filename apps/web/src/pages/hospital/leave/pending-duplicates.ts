import type { LeaveRequest } from "@rakazo/contracts";
import { latestLeave } from "@rakazo/contracts";

// Separate Guest sessions cannot see one another's requests. Only the manager sees this hint.
export function pendingLeaveDuplicates(requests: readonly LeaveRequest[]) {
  const first = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const request of requests) {
    const entry = latestLeave(request);
    if (entry?.status !== "pending") continue;
    const key = JSON.stringify([
      request.doctorId,
      entry.type,
      entry.start,
      entry.end,
      entry.startHalf,
      entry.endHalf,
      entry.excludedDates?.toSorted() ?? [],
    ]);
    const prior = first.get(key);
    if (prior) {
      duplicates.add(prior);
      duplicates.add(request.id);
    } else first.set(key, request.id);
  }
  return duplicates;
}
