import { describe, expect, it } from "vitest";
import type { ReviewAttribute, ReviewAttributeType } from "./review-types";
import { plannedLeaveAttribute } from "./review-types";
import { comparableReviewValue, reviewExcelValue } from "./review-values";

function attribute(type: ReviewAttributeType): ReviewAttribute {
  return {
    id: type,
    label: type,
    type,
    period: "per-doctor",
    onWorksheet: true,
    checkOnUpload: true,
  };
}

describe("Ward Assignment attribute values", () => {
  it("validates controlled choices, numbers and booleans", () => {
    const select = { ...attribute("single-select"), choices: ["High", "Low"] };
    expect(comparableReviewValue(select, "  high ", "")).toBe("High");
    expect(comparableReviewValue(select, "Unknown", "")).toBeNull();
    expect(comparableReviewValue(attribute("whole-number"), "2.00", "")).toBe("2");
    expect(comparableReviewValue(attribute("whole-number"), "2.5", "")).toBeNull();
    expect(comparableReviewValue(attribute("decimal"), "+2.50", "")).toBe("2.5");
    expect(comparableReviewValue(attribute("boolean"), "no", "")).toBe("FALSE");
  });

  it("handles both Excel date systems and equivalent clock times", () => {
    const date = attribute("date");
    expect(comparableReviewValue(date, "61", "")).toBe("1900-03-01");
    expect(comparableReviewValue(date, "0", "", true)).toBe("1904-01-01");
    expect(comparableReviewValue(date, "2026-02-29", "")).toBeNull();
    expect(reviewExcelValue(date, "1904-01-01", true, true)).toEqual({
      type: "number",
      value: "0",
    });
    expect(reviewExcelValue(date, "1904-01-01", true, false)).toEqual({
      type: "text",
      value: "1904-01-01",
    });
    const time = attribute("time");
    expect(comparableReviewValue(time, "12:00 PM", "")).toBe("12:00:00");
    expect(comparableReviewValue(time, "0.5", "")).toBe("12:00:00");
    expect(comparableReviewValue(time, "12:00 AM", "")).toBe("00:00:00");
    expect(comparableReviewValue(time, "24:30", "")).toBeNull();
    expect(reviewExcelValue(time, "12:00:00", false, true)).toEqual({
      type: "number",
      value: "0.5",
    });
  });

  it("keeps Planned Leave as text while comparing its partial days", () => {
    expect(plannedLeaveAttribute.type).toBe("text");
    expect(comparableReviewValue(plannedLeaveAttribute, "2, 3, 4, 10 pm", "2026-11")).toBe(
      "2-4, 10PM",
    );
    expect(reviewExcelValue(plannedLeaveAttribute, "2", false, false)).toEqual({
      type: "text",
      value: "2",
    });
  });
});
