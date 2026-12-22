import { describe, expect, it } from "vitest";
import { formatLeaveDates, leaveDateSegments } from "./leave-date-label";

const full = { startHalf: "FULL", endHalf: "FULL" } as const;
describe("compact leave dates", () => {
  it.each([
    ["2026-11-02", "2026-11-02", "2026年11月2日"],
    ["2026-11-02", "2026-11-03", "2026年11月2日至3日"],
    ["2026-11-30", "2026-12-02", "2026年11月30日至12月2日"],
    ["2026-12-31", "2027-01-02", "2026年12月31日至2027年1月2日"],
  ])("does not repeat date units for %s through %s", (start, end, expected) => {
    expect(formatLeaveDates({ ...full, start, end }, "zh-CN")).toBe(expected);
  });

  it.each([
    ["2026-12-05", "2026-12-06", "Dec 5–6, 2026"],
    ["2026-11-30", "2026-12-02", "Nov 30 – Dec 2, 2026"],
    ["2026-12-31", "2027-01-02", "Dec 31, 2026 – Jan 2, 2027"],
  ])("places the year after a shared English date range: %s to %s", (start, end, expected) => {
    expect(formatLeaveDates({ ...full, start, end }, "en")).toBe(expected);
  });

  it("labels both half-day endpoints without repeating the month or year", () => {
    expect(
      formatLeaveDates(
        {
          start: "2026-11-02",
          end: "2026-11-03",
          startHalf: "PM",
          endHalf: "AM",
        },
        "en",
      ),
    ).toBe("Nov 2 PM – 3 AM, 2026");
  });
});

function emphases(...args: Parameters<typeof leaveDateSegments>) {
  return leaveDateSegments(...args).flatMap((part) => (part.emphasis ? [part.text] : []));
}

describe("leave date emphasis", () => {
  it.each([
    ["en", "5–6", "5–7"],
    ["en-GB", "5–6", "5–7"],
    ["zh-CN", "5日至6日", "5日至7日"],
    ["zh-TW", "5日至6日", "5日至7日"],
  ])(
    "emphasizes the entire changed day range in %s, not the unchanged month or year",
    (locale, oldRange, newRange) => {
      const before = { ...full, start: "2026-12-05", end: "2026-12-06" };
      const after = { ...before, end: "2026-12-07" };
      expect(emphases(before, locale, after)).toEqual([oldRange]);
      expect(emphases(after, locale, before)).toEqual([newRange]);
      expect(emphases(after, locale, after)).toEqual([]);
      expect(
        leaveDateSegments(after, locale, before)
          .map((part) => part.text)
          .join(""),
      ).toBe(formatLeaveDates(after, locale));
    },
  );

  it("emphasizes both visible months and days if either endpoint changed", () => {
    const before = { ...full, start: "2026-12-05", end: "2026-12-06" };
    const after = { ...full, start: "2026-11-30", end: "2026-12-02" };
    expect(emphases(before, "en", after)).toEqual(["Dec 5–6"]);
    expect(emphases(after, "en", before)).toEqual(["Nov 30 – Dec 2"]);
    expect(emphases(after, "zh-CN", before)).toEqual(["11月30日至12月2日"]);
  });

  it("does not emphasize the day range when only the month changes", () => {
    const before = { ...full, start: "2026-12-05", end: "2026-12-06" };
    const after = { ...full, start: "2026-11-05", end: "2026-11-06" };
    expect(emphases(before, "en", after)).toEqual(["Dec"]);
    expect(emphases(after, "zh-TW", before)).toEqual(["11月"]);
  });

  it("does not bold unchanged AM/PM inside a changed day range", () => {
    const before = {
      start: "2026-12-05",
      end: "2026-12-06",
      startHalf: "PM",
      endHalf: "AM",
    } as const;
    const after = { ...before, end: "2026-12-07" };
    expect(emphases(after, "en", before)).toEqual(["5", " – 7"]);
  });

  it("emphasizes a changed year without bolding the same month or day", () => {
    const before = { ...full, start: "2026-12-05", end: "2026-12-05" };
    const after = { ...full, start: "2027-12-05", end: "2027-12-05" };
    expect(emphases(after, "en", before)).toEqual(["2027"]);
    expect(emphases(before, "zh-CN", after)).toEqual(["2026年"]);
  });

  it("emphasizes changed half-day labels without bolding the same date", () => {
    const sameDay = { start: "2026-12-05", end: "2026-12-05" };
    const before = { ...sameDay, startHalf: "AM", endHalf: "AM" } as const;
    const after = { ...sameDay, startHalf: "PM", endHalf: "PM" } as const;
    expect(emphases(before, "en", after)).toEqual(["AM"]);
    expect(emphases(after, "zh-CN", before)).toEqual(["PM"]);
    expect(emphases({ ...sameDay, ...full }, "en", after)).toEqual([]);
  });
});
