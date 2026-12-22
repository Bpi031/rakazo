import type { LeaveEntry } from "@rakazo/contracts";

type DateSpan = Pick<LeaveEntry, "start" | "end" | "startHalf" | "endHalf">;
type Endpoint = "start" | "end";
type Source = Endpoint | "shared";
type DateUnit = "year" | "month" | "day";
type DateSegment = { text: string; emphasis?: string };
type DatePiece = { text: string; emphasis?: "date" | "half"; literal?: boolean };
const bounds = { year: [0, 4], month: [5, 7], day: [8, 10] } as const;

/** Keep separators inside a continuous bold date group, but never pull in an unchanged field. */
function assembleDateSegments(pieces: DatePiece[]): DateSegment[] {
  const result: DateSegment[] = [];
  let dateGroup: DateSegment | undefined;
  let separator = "";
  for (const piece of pieces) {
    if (dateGroup && piece.literal && !piece.emphasis) {
      separator += piece.text;
      continue;
    }
    if (piece.emphasis === "date") {
      if (dateGroup) dateGroup.text += separator + piece.text;
      else {
        dateGroup = { text: piece.text, emphasis: `date-${result.length}` };
        result.push(dateGroup);
      }
    } else {
      if (separator) result.push({ text: separator });
      dateGroup = undefined;
      result.push({
        text: piece.text,
        emphasis: piece.emphasis ? `half-${result.length}` : undefined,
      });
    }
    separator = "";
  }
  if (separator) result.push({ text: separator });
  return result;
}

/** Compare month and day as ranges, so both endpoints of a changed range receive equal emphasis. */
export function leaveDateSegments(
  span: DateSpan,
  locale = "en",
  comparedTo?: DateSpan,
): DateSegment[] {
  const { start, end, startHalf, endHalf } = span;
  const first = new Date(start);
  const last = new Date(end);
  if (!Number.isFinite(first.valueOf()) || !Number.isFinite(last.valueOf()) || first > last)
    return [{ text: [start, end].join(" – ") }];
  const language = locale || "en";
  const year = start.slice(0, 4) !== end.slice(0, 4);
  const month = year || start.slice(5, 7) !== end.slice(5, 7);
  const date = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(language, { timeZone: "UTC", day: "numeric", ...options });
  const full = date({ year: "numeric", month: "short" });
  function different(unit: DateUnit, endpoint: Endpoint) {
    const [from, to] = bounds[unit];
    return !!comparedTo && span[endpoint].slice(from, to) !== comparedTo[endpoint].slice(from, to);
  }
  const dayChanged = different("day", "start") || different("day", "end");
  const monthChanged = different("month", "start") || different("month", "end");
  function part({ type, value }: Intl.DateTimeFormatPart, source: Source): DatePiece {
    const changed =
      type === "day"
        ? dayChanged
        : type === "month"
          ? monthChanged
          : type === "year" &&
            (source === "shared"
              ? different("year", "start") || different("year", "end")
              : different("year", source));
    return { text: value, emphasis: changed ? "date" : undefined, literal: type === "literal" };
  }
  function half(endpoint: Endpoint): DatePiece[] {
    const value = endpoint === "start" ? startHalf : endHalf;
    const previous = endpoint === "start" ? comparedTo?.startHalf : comparedTo?.endHalf;
    return value === "FULL"
      ? []
      : [
          { text: " " },
          {
            text: value,
            emphasis: previous && previous !== value ? "half" : undefined,
          },
        ];
  }
  function chineseParts(parts: Intl.DateTimeFormatPart[], source: Source) {
    const pieces: DatePiece[] = [];
    for (let i = 0; i < parts.length; i++) {
      const item = parts[i]!;
      const suffix = parts[i + 1];
      const unit =
        item.type === "year"
          ? "年"
          : item.type === "month"
            ? "月"
            : item.type === "day"
              ? "日"
              : "";
      const hasUnit = !!unit && suffix?.type === "literal" && suffix.value === unit;
      pieces.push(
        part(
          { type: item.type, value: item.value + (hasUnit ? unit : "") },
          item.type === "year" && !year ? "shared" : source,
        ),
      );
      if (hasUnit) i++;
    }
    return pieces;
  }
  const chinese = /^zh(?:-|$)/i.test(language);
  if (start === end) {
    const pieces = full.formatToParts(first);
    return assembleDateSegments([
      ...(chinese ? chineseParts(pieces, "shared") : pieces.map((value) => part(value, "shared"))),
      ...half("start"),
    ]);
  }

  // Chinese interval formats from Intl use numeric dates and repeat both endpoints.
  if (chinese) {
    const lastFormat = date({
      ...(year && { year: "numeric" }),
      ...(month && { month: "short" }),
    });
    return assembleDateSegments([
      ...chineseParts(full.formatToParts(first), "start"),
      ...half("start"),
      { text: "至", emphasis: !month && dayChanged ? "date" : undefined, literal: true },
      ...chineseParts(lastFormat.formatToParts(last), "end"),
      ...half("end"),
    ]);
  }

  const parts = full.formatRangeToParts(first, last);
  const firstEnd = parts.findLastIndex((part) => part.source === "startRange");
  const lastEnd = parts.findLastIndex((part) => part.source === "endRange");
  const tight = !month && startHalf === "FULL" && endHalf === "FULL";
  const segments: DatePiece[] = [];
  for (const [index, value] of parts.entries()) {
    if (value.source === "shared" && value.type === "literal" && value.value.trim() === "–")
      segments.push({
        text: tight ? "–" : " – ",
        emphasis: !month && dayChanged ? "date" : undefined,
        literal: true,
      });
    else
      segments.push(
        part(
          value,
          value.source === "startRange" ? "start" : value.source === "endRange" ? "end" : "shared",
        ),
      );
    if (index === firstEnd) segments.push(...half("start"));
    if (index === lastEnd) segments.push(...half("end"));
  }
  return assembleDateSegments(segments);
}

export function formatLeaveDates(span: DateSpan, locale = "en") {
  return leaveDateSegments(span, locale)
    .map((part) => part.text)
    .join("");
}

export function formatCalendarDates(from: string, to: string, locale: string) {
  const [start = from, first] = from.split(" ");
  const [end = to, last] = to.split(" ");
  const part = (half?: string) => (half === "AM" || half === "PM" ? half : "FULL");
  return formatLeaveDates({ start, end, startHalf: part(first), endHalf: part(last) }, locale);
}
