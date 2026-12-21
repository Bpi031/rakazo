export type LeavePeriod = "full" | "AM" | "PM";
export type LeaveDays = Partial<Record<number, LeavePeriod>>;
export type PlannedLeaveEntry = LeaveDays | string[];

export function updatePlannedLeave(
  current: Readonly<Record<string, PlannedLeaveEntry>> | undefined,
  corpId: string,
  days: LeaveDays,
): Record<string, PlannedLeaveEntry> {
  return { ...current, [corpId]: days };
}

export function daysInMonth(month: string): number {
  const [year = 0, monthNumber = 0] = month.split("-").map(Number);
  if (year < 100 || monthNumber < 1 || monthNumber > 12) return 0;
  return new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
}

export function parsePlannedLeave(text: string, month: string): LeaveDays | null {
  const days: LeaveDays = {};
  if (!text.trim()) return days;
  const lastDay = daysInMonth(month);
  for (const segment of text.trim().split(/\s*[,，、;；\n]+\s*/)) {
    const match = segment
      .trim()
      .match(/^(\d{1,2})(?:\s*([ap]m))?(?:\s*[-–—]\s*(\d{1,2})(?:\s*([ap]m))?)?$/i);
    if (!match) return null;
    const start = Number(match[1]);
    const end = match[3] ? Number(match[3]) : start;
    if (start < 1 || end < start || end > lastDay) return null;
    const startPeriod = match[2]?.toUpperCase();
    const endPeriod = match[4]?.toUpperCase();
    if (start === end && startPeriod === "PM" && endPeriod === "AM") return null;
    for (let day = start; day <= end; day += 1) {
      const period: LeavePeriod =
        (!match[3] && startPeriod === "AM") || (day === end && endPeriod === "AM")
          ? "AM"
          : day === start && startPeriod === "PM"
            ? "PM"
            : "full";
      if (days[day] && days[day] !== period) return null;
      days[day] = period;
    }
  }
  return days;
}

export function formatPlannedLeave(days: LeaveDays): string {
  const ranges: string[] = [];
  for (let day = 1; day <= 31; day += 1) {
    const period = days[day];
    if (!period) continue;
    if (period !== "full") {
      ranges.push(`${day}${period}`);
      continue;
    }
    const start = day;
    while (days[day + 1] === "full") day += 1;
    ranges.push(start === day ? String(day) : `${start}-${day}`);
  }
  return ranges.join(", ");
}

export function readPlannedLeave(entry: PlannedLeaveEntry | undefined, month: string) {
  if (!Array.isArray(entry)) {
    const days = entry ?? {};
    return { days, display: formatPlannedLeave(days), needsReview: false };
  }
  const parsed = entry.map((text) => parsePlannedLeave(text, month));
  const days = parsed.find((candidate) => candidate !== null) ?? {};
  const formatted = formatPlannedLeave(days);
  const needsReview = parsed.some(
    (candidate) => !candidate || formatPlannedLeave(candidate) !== formatted,
  );
  return { days, display: needsReview ? entry.join(" / ") : formatted, needsReview };
}
