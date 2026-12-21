import { leaveTypeLabel } from "@rakazo/contracts";
import type { CalendarBand, CalendarInterval } from "./calendar";

// Actual sheet widths in desktop Excel with the reference's Arial 12 Normal style.
export const dayCellPoints = 46.125;
export const sideCellPoints = 59.25;
const captionPointSize = 10;
const captionGuard = 4;
const captionWidthLimit = 4.75 * dayCellPoints;

// Arial's ordinary ASCII advance widths (per 1000 units), not widths of the reference's
// names. The XLSX must pack the same way when called outside a browser or on another OS.
const arialAdvance = [
  280, 280, 360, 560, 560, 890, 670, 190, 330, 330, 390, 580, 280, 330, 280, 280, 560, 560, 560,
  560, 560, 560, 560, 560, 560, 560, 280, 280, 580, 580, 580, 560, 1020, 670, 670, 720, 720, 670,
  610, 780, 720, 280, 500, 670, 560, 830, 720, 780, 670, 780, 720, 670, 610, 720, 670, 940, 670,
  670, 610, 280, 280, 280, 470, 560, 330, 560, 560, 500, 560, 560, 280, 560, 560, 220, 220, 500,
  220, 830, 560, 560, 560, 560, 330, 500, 280, 560, 500, 720, 500, 500, 500, 330, 260, 330, 580,
];
const widthOf = (text: string, fontSize = captionPointSize) =>
  (fontSize *
    Array.from(text, (letter) => {
      if (/[\p{Mark}\p{Cf}]/u.test(letter)) return 0;
      return arialAdvance[letter.codePointAt(0)! - 32] ?? 1100;
    }).reduce((sum, width) => sum + width, 0)) /
  1000;

/** Keep each name intact unless it really cannot fit. Wrap long notes at word boundaries. */
export function workbookTextLines(text: string, widthInPoints: number, fontSize?: number) {
  const width = (s: string) => widthOf(s, fontSize);
  const lines: string[] = [];
  for (const paragraph of text.trim().split(/\r?\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/u)) {
      if (!word) continue;
      if (line && width(line + " " + word) <= widthInPoints) {
        line += " " + word;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const letter of word) {
        if (line && width(line + letter) > widthInPoints) {
          lines.push(line);
          line = "";
        }
        line += letter;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

export type WorkbookLabel = {
  interval: CalendarInterval;
  captionFrom: number;
  captionTo: number;
  nameLines: string[];
  noteLines: string[];
  noteFrom: number;
  noteTo: number;
};

function labelFor(interval: CalendarInterval, days: number): WorkbookLabel {
  const annotation =
    interval.reasons ?? (interval.type === "L6" ? undefined : leaveTypeLabel(interval.type));
  const nameLines = workbookTextLines(interval.label, captionWidthLimit - captionGuard);
  const noteLines = annotation
    ? workbookTextLines("(" + annotation + ")", captionWidthLimit - captionGuard)
    : [];
  const center = (interval.lineStart + interval.lineEnd) / 2;
  const place = (lines: string[]) => {
    const daysWide =
      (Math.max(0, ...lines.map((line) => widthOf(line))) + captionGuard) / dayCellPoints;
    const from = Math.max(0, Math.min(center - daysWide / 2, days - daysWide));
    return [from, from + daysWide] as const;
  };
  const [captionFrom, captionTo] = place(nameLines);
  const [noteFrom, noteTo] = place(noteLines);
  return { interval, captionFrom, captionTo, nameLines, noteLines, noteFrom, noteTo };
}

const overlaps = (left1: number, right1: number, left2: number, right2: number) =>
  Math.max(left1, left2) < Math.min(right1, right2);

export function workbookLanes(band: CalendarBand, days: number): WorkbookLabel[][] {
  const labels = band.lanes.flat().map((item) => labelFor(item, days));
  labels.sort(
    (a, b) =>
      a.interval.lineStart - b.interval.lineStart ||
      b.interval.lineEnd - a.interval.lineEnd ||
      a.interval.id.localeCompare(b.interval.id),
  );
  const rows: WorkbookLabel[][] = [];
  for (const label of labels) {
    const row = rows.find((items) => {
      // Touching timelines never share a lane. Captions are separate: a name can
      // extend over an adjacent span's date columns as long as it does not touch
      // the name above that span (and optional notes do not touch each other).
      if (label.interval.lineStart - items.at(-1)!.interval.lineEnd < 0.5) return false;
      return items.every(
        (other) =>
          !overlaps(label.captionFrom, label.captionTo, other.captionFrom, other.captionTo) &&
          (!label.noteLines.length ||
            !other.noteLines.length ||
            !overlaps(label.noteFrom, label.noteTo, other.noteFrom, other.noteTo)),
      );
    });
    if (row) row.push(label);
    else rows.push([label]);
  }
  return rows;
}
