import { leaveTypeLabel } from "@rakazo/contracts";
import type { CalendarBand, CalendarInterval } from "./calendar";

export type SheetLabel = {
  interval: CalendarInterval;
  first: number;
  last: number;
  captionFrom: number;
  captionTo: number;
  annotation?: string;
};

/**
 * A caption and any annotation share the midpoint of the true half-day range.
 * Leave room for text independent of the timeline and reserve clearance between arrows.
 */
export function layoutSheetRows(band: CalendarBand, days: number): SheetLabel[][] {
  const intervals = band.lanes
    .flat()
    .sort((a, b) => a.start - b.start || b.end - a.end || a.doctor.localeCompare(b.doctor));
  const rows: SheetLabel[][] = [];
  for (const interval of intervals) {
    const { start, end, lineStart, lineEnd } = interval;
    const annotation =
      interval.reasons ?? (interval.type === "L6" ? undefined : leaveTypeLabel(interval.type));
    const length = Math.max(
      ...[interval.label, annotation ? `(${annotation})` : ""].map((line) =>
        Array.from(line).reduce((width, glyph) => width + (glyph.charCodeAt(0) > 255 ? 1.7 : 1), 0),
      ),
    );
    const captionDays = Math.min(days, Math.max(2, Math.min(6, Math.ceil(length / 5))));
    const center = (lineStart + lineEnd) / 2;
    const captionFrom = center - captionDays / 2;
    const captionTo = center + captionDays / 2;
    const cell = {
      interval,
      first: Math.max(0, Math.min(start, Math.floor(captionFrom))),
      last: Math.min(days - 1, Math.max(end, Math.ceil(captionTo) - 1)),
      captionFrom,
      captionTo,
      annotation,
    };
    // Leave half a day of visible space between arrows on the same track. Check
    // actual half-day boundaries separately from the room reserved for captions.
    const lane = rows.find((row) => {
      const previous = row.at(-1)!;
      return (
        lineStart - previous.interval.lineEnd >= 0.5 &&
        Math.max(previous.captionTo, previous.interval.lineEnd) <= Math.min(captionFrom, lineStart)
      );
    });
    if (lane) lane.push(cell);
    else rows.push([cell]);
  }
  return rows;
}
