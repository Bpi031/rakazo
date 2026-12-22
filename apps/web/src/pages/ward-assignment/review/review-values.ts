import { normalizeAssignmentName } from "../assignment-label";
import { formatPlannedLeave, parsePlannedLeave } from "../planned-leave";
import type { ReviewAttribute, ReviewPatch } from "./review-types";
import { isPlannedLeave } from "./review-types";

const dayMs = 86_400_000;
const daySeconds = 86_400;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;

function parseNumber(text: string) {
  const value = decimal.test(text) ? Number(text) : NaN;
  return Number.isFinite(value) ? value : null;
}

function dateFromSerial(value: number, date1904: boolean) {
  if (value < (date1904 ? 0 : 1) || (!date1904 && Math.floor(value) === 60)) return null;
  const offset = Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31);
  const serialDay = Math.floor(value) - Number(!date1904 && value >= 61);
  const date = new Date(offset + serialDay * dayMs);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999
    ? date.toISOString().slice(0, 10)
    : null;
}

function timeFromSeconds(value: number) {
  const seconds = Math.floor(Math.round(value * 1000) / 1000);
  const fraction = Math.round(value * 1000) % 1000;
  const basic = new Date((seconds % daySeconds) * 1000).toISOString().slice(11, 19);
  return fraction ? `${basic}.${String(fraction).padStart(3, "0")}` : basic;
}

export function comparableReviewValue(
  attribute: ReviewAttribute,
  value: string,
  month: string,
  date1904 = false,
): string | null {
  const text = value.normalize("NFKC").trim();
  if (!text) return "";
  if (isPlannedLeave(attribute)) {
    const parsed = parsePlannedLeave(text, month);
    return parsed ? formatPlannedLeave(parsed) : null;
  }
  switch (attribute.type) {
    case "text":
      return text.replace(/\s+/gu, " ");
    case "single-select":
      return (
        attribute.choices?.find(
          (choice) => normalizeAssignmentName(choice) === normalizeAssignmentName(text),
        ) ?? null
      );
    case "whole-number":
    case "decimal": {
      const number = parseNumber(text);
      if (number === null || (attribute.type === "whole-number" && !Number.isSafeInteger(number)))
        return null;
      return String(number);
    }
    case "boolean":
      if (/^(?:true|yes|1)$/iu.test(text)) return "TRUE";
      return /^(?:false|no|0)$/iu.test(text) ? "FALSE" : null;
    case "date": {
      const serial = parseNumber(text);
      if (serial !== null) return dateFromSerial(serial, date1904);
      const iso = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}.*)?$/u.exec(text)?.[1];
      if (!iso) return null;
      const date = new Date(`${iso}T00:00:00Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return null;
      return iso >= (date1904 ? "1904-01-01" : "1900-01-01") ? iso : null;
    }
    case "time": {
      const serial = parseNumber(text);
      if (serial !== null)
        return serial >= 0 && serial < 1 ? timeFromSeconds(serial * daySeconds) : null;
      const parts = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(AM|PM)?$/iu.exec(text);
      if (!parts) return null;
      const hour = Number(parts[1]);
      const minute = Number(parts[2]);
      const second = Number(parts[3] ?? 0) + Number(`0.${parts[4] ?? 0}`);
      const meridiem = parts[5]?.toUpperCase();
      if (minute >= 60 || second >= 60 || (meridiem ? hour < 1 || hour > 12 : hour >= 24))
        return null;
      return timeFromSeconds(
        (meridiem ? (hour % 12) + (meridiem === "PM" ? 12 : 0) : hour) * 3600 +
          minute * 60 +
          second,
      );
    }
  }
}

export function reviewExcelValue(
  attribute: ReviewAttribute,
  normalized: string,
  date1904: boolean,
  hasDateFormat: boolean,
): NonNullable<ReviewPatch["excel"]> {
  if (attribute.type === "boolean")
    return { type: "boolean", value: normalized === "TRUE" ? "1" : "0" };
  if (attribute.type === "whole-number" || attribute.type === "decimal")
    return { type: "number", value: normalized };
  if (hasDateFormat && attribute.type === "date") {
    const start = Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31);
    const days = (Date.parse(`${normalized}T00:00:00Z`) - start) / dayMs;
    return {
      type: "number",
      value: String(days + Number(!date1904 && normalized >= "1900-03-01")),
    };
  }
  if (hasDateFormat && attribute.type === "time") {
    const [hours, minutes, seconds] = normalized.split(":").map(Number);
    return {
      type: "number",
      value: String((hours! * 3600 + minutes! * 60 + seconds!) / daySeconds),
    };
  }
  return { type: "text", value: normalized };
}
