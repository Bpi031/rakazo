import type { LeaveEntry } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  changeLeaveDates,
  changeLeavePart,
  isFullLeaveCancellation,
  requestDraftChanged,
  requestEditorDraft,
} from "./request-editor";

const entry: LeaveEntry = {
  start: "2031-03-14",
  end: "2031-03-14",
  startHalf: "AM",
  endHalf: "AM",
  type: "L6",
  notes: "",
};

describe("Leave date editing", () => {
  const start = entry.start;
  const mid = "2031-03-15";
  const end = "2031-03-16";
  it("keeps both the edited and original ranges independent of edit order", () => {
    const blank = requestEditorDraft({ ...entry, startHalf: "FULL", endHalf: "FULL" }, "D1");
    const expanded = changeLeaveDates(blank, start, end);
    const datesFirst = changeLeavePart(changeLeaveDates(expanded, mid, end), "AM", true);
    const timeFirst = changeLeaveDates(changeLeavePart(expanded, "AM", true), mid, end);
    expect(timeFirst.entry).toEqual(datesFirst.entry);
    const original = requestEditorDraft({ ...entry, end, startHalf: "FULL" }, "D1", 1);
    const changed = changeLeaveDates(original, mid, end);
    for (const draft of [datesFirst, timeFirst, changed]) {
      const shortened = changeLeaveDates(draft, mid, mid);
      expect(changeLeaveDates(shortened, mid, end).entry).toEqual(draft.entry);
      const pm = changeLeavePart(shortened, "PM");
      expect(changeLeaveDates(pm, mid, end).entry).toMatchObject({
        startHalf: "PM",
        endHalf: "AM",
      });
      const full = changeLeavePart(draft, "FULL", true);
      expect(changeLeaveDates(changeLeaveDates(full, mid, mid), mid, end).entry.endHalf).toBe(
        "FULL",
      );
    }
    const moved = changeLeaveDates(changeLeaveDates(changed, mid, mid), start, start);
    expect(changeLeaveDates(moved, start, end).entry).toEqual(original.entry);
  });

  it("restores the visible range after up to five mixed date and duration edits", () => {
    const days = [start, mid, end];
    let checked = 0;
    const errors = { first: 0, last: 0, clear: 0 };
    function visit(draft: ReturnType<typeof requestEditorDraft>, depth: number) {
      const { start: from, end: to, startHalf, endHalf } = draft.entry;
      if (from < to) {
        checked++;
        const first = changeLeaveDates(draft, from, from);
        const last = changeLeaveDates(draft, to, to);
        const clear = changeLeaveDates(draft, from, "");
        if (requestDraftChanged(changeLeaveDates(first, from, to), draft)) errors.first++;
        if (
          requestDraftChanged(changeLeaveDates(changeLeaveDates(last, from, from), from, to), draft)
        )
          errors.last++;
        if (requestDraftChanged(changeLeaveDates(clear, from, to), draft)) errors.clear++;
      }
      if (depth === 5) return;
      for (const target of days) {
        if (target !== from)
          visit(
            changeLeaveDates(draft, target, from === to || target > to ? target : to),
            depth + 1,
          );
        if (target !== to && target >= from)
          visit(changeLeaveDates(draft, from, target), depth + 1);
      }
      for (const part of ["AM", "PM", "FULL"] as const) {
        if (part !== startHalf && (from === to || part !== "AM"))
          visit(changeLeavePart(draft, part), depth + 1);
        if (from !== to && part !== endHalf && part !== "PM")
          visit(changeLeavePart(draft, part, true), depth + 1);
      }
    }
    for (const from of days) {
      for (const to of days.filter((day) => day >= from)) {
        for (const first of ["AM", "PM", "FULL"] as const) {
          if (from !== to && first === "AM") continue;
          for (const last of from === to ? [first] : (["FULL", "AM"] as const))
            visit(
              requestEditorDraft(
                { ...entry, start: from, end: to, startHalf: first, endHalf: last },
                "D1",
                1,
              ),
              0,
            );
        }
      }
    }
    expect(checked).toBe(36_487);
    expect(errors).toEqual({ first: 0, last: 0, clear: 0 });
  });
  it.each([
    ["2026-12-14", "2026-12-15", "2026-12-16"],
    ["2026-12-14", "2026-12-16", "2026-12-17"],
    ["2026-12-31", "2027-01-01", "2027-01-04"],
    ["2027-01-30", "2027-02-02", "2027-02-03"],
    ["2028-02-28", "2028-02-29", "2028-03-01"],
    ["2028-02-29", "2028-03-01", "2028-03-02"],
  ] as const)("keeps the chosen endpoint when shortening %s to %s and moving to %s", (a, b, c) => {
    for (const initial of ["AM", "PM", "FULL"] as const) {
      const base = requestEditorDraft(
        { ...entry, start: a, end: a, startHalf: initial, endHalf: initial },
        "D1",
      );
      const morning = changeLeavePart(changeLeaveDates(base, a, b), "AM", true);
      for (const last of ["AM", "FULL"] as const) {
        const edited = changeLeavePart(morning, last, true);
        const firstOnly = changeLeaveDates(edited, a, a);
        const lastOnly = changeLeaveDates(edited, b, b);
        expect(firstOnly.entry).toEqual(base.entry);
        expect(lastOnly.entry).toMatchObject({ startHalf: last, endHalf: last });
        expect(changeLeaveDates(firstOnly, a, b).entry).toEqual(edited.entry);
      }
    }
    for (const startHalf of ["FULL", "PM"] as const)
      for (const endHalf of ["FULL", "AM"] as const) {
        const saved = requestEditorDraft(
          { ...entry, start: a, end: b, startHalf, endHalf },
          "D1",
          2,
        );
        const kept = changeLeaveDates(saved, b, b);
        const moved = changeLeaveDates(kept, c, c);
        expect(moved.entry).toMatchObject({ startHalf: endHalf, endHalf });
        const preview = changeLeaveDates(kept, b, c);
        expect(changeLeaveDates(preview, b, b).entry).toEqual(kept.entry);
        expect(changeLeaveDates(moved, a, b).entry).toEqual(saved.entry);
      }
  });
  it("does not let toggling the first day change the choice on the last day", () => {
    const full = requestEditorDraft({ ...entry, startHalf: "FULL", endHalf: "FULL" }, "D1");
    const morning = changeLeavePart(changeLeaveDates(full, start, mid), "AM", true);
    const toggled = changeLeavePart(changeLeavePart(morning, "PM"), "FULL");
    for (const draft of [morning, toggled]) {
      const cleared = changeLeaveDates(draft, "", mid);
      const kept = changeLeaveDates(cleared, mid, mid);
      expect(kept.entry.startHalf).toBe("AM");
      const pm = changeLeavePart(kept, "PM");
      expect(changeLeaveDates(pm, mid, end).entry.startHalf).toBe("PM");
      expect(changeLeaveDates(pm, end, end).entry).toMatchObject({
        startHalf: "PM",
        endHalf: "PM",
      });
    }
  });
  it("preserves the original period on every date-only round trip of up to five edits", () => {
    const days = [start, mid, end];
    const errors = { single: 0, multi: 0 };
    const checked = { single: 0, multi: 0 };
    function check(original: LeaveEntry) {
      const kind = original.start === original.end ? "single" : "multi";
      const base = requestEditorDraft(original, "D1", 1);
      function visit(draft: typeof base, depth: number) {
        const { start: from, end: to } = draft.entry;
        if (depth && from === original.start && to === original.end) {
          checked[kind]++;
          if (requestDraftChanged(draft, base)) errors[kind]++;
        }
        if (depth === 5) return;
        for (const date of days) {
          if (date !== from)
            visit(changeLeaveDates(draft, date, from === to || date > to ? date : to), depth + 1);
          if (date !== to && date >= from) visit(changeLeaveDates(draft, from, date), depth + 1);
        }
      }
      visit(base, 0);
    }
    for (const from of days) {
      for (const part of ["AM", "PM", "FULL"] as const)
        check({
          ...entry,
          start: from,
          end: from,
          startHalf: part,
          endHalf: part,
          excludedDates: [],
        });
      for (const to of days.filter((d) => d > from)) {
        const period = days.filter((d) => d >= from && d <= to);
        for (const startHalf of ["FULL", "PM"] as const)
          for (const endHalf of ["FULL", "AM"] as const)
            for (let mask = 0; mask < 2 ** period.length - 1; mask++)
              check({
                ...entry,
                start: from,
                end: to,
                startHalf,
                endHalf,
                excludedDates: period.filter((_, i) => mask & (1 << i)),
              });
      }
    }
    expect(checked).toEqual({ single: 873, multi: 3412 });
    expect(errors).toEqual({ single: 0, multi: 0 });
  });
  it("moves the selected duration after a range preview and respects an explicit change", () => {
    const original = requestEditorDraft(entry, "D1", 1);
    const moved = changeLeaveDates(original, mid, mid);
    const collapsed = changeLeaveDates(changeLeaveDates(moved, mid, end), mid, mid);
    expect(changeLeaveDates(collapsed, start, start).entry).toEqual(entry);
    const full = changeLeavePart(collapsed, "FULL");
    expect(changeLeaveDates(full, start, start).entry).toEqual({
      ...entry,
      startHalf: "FULL",
      endHalf: "FULL",
    });
  });
  for (const startHalf of ["FULL", "PM"] as const)
    for (const endHalf of ["FULL", "AM"] as const)
      for (const skip of [false, true]) {
        const initial = requestEditorDraft(
          { ...entry, end, startHalf, endHalf, excludedDates: skip ? [mid] : [] },
          "D1",
          1,
        );
        it.each([
          ["clear end", start, ""],
          ["collapse to first day", start, start],
          ["collapse to last day", end, end],
          ["extend", start, "2031-03-17"],
          ["clear start", "", end],
        ] as const)(`%s and restore ${startHalf}–${endHalf}, skip=${skip}`, (_, from, to) => {
          let draft = changeLeaveDates(initial, from, to);
          if (from === end) draft = changeLeaveDates(draft, start, start);
          const restored = changeLeaveDates(draft, start, end);
          expect(restored.entry).toEqual(initial.entry);
          expect(requestDraftChanged(restored, initial)).toBe(false);
        });
      }
  it("keeps only in-range exclusions in the payload and honours explicit edits after restoring", () => {
    const initial = requestEditorDraft(
      { ...entry, end, startHalf: "PM", excludedDates: [mid] },
      "D1",
      1,
    );
    const short = changeLeaveDates(initial, start, start);
    expect(short.entry.excludedDates).toEqual([]);
    const restored = changeLeaveDates(changeLeavePart(short, "FULL"), start, end);
    expect(restored.entry).toMatchObject({
      excludedDates: [mid],
      startHalf: "FULL",
      endHalf: "AM",
    });
    const edited = changeLeavePart(
      { ...restored, entry: { ...restored.entry, excludedDates: [] } },
      "FULL",
      true,
    );
    const again = changeLeaveDates(changeLeaveDates(edited, start, ""), start, end);
    expect(again.entry).toEqual(edited.entry);
  });
  it("keeps the morning selected after moving a single day before extending it", () => {
    const moved = changeLeaveDates(requestEditorDraft(entry, "D1"), mid, mid);
    const extended = changeLeaveDates(moved, mid, end);
    expect(extended.adjustedDate).toBe(mid);
    expect(changeLeaveDates(extended, mid, mid).entry).toEqual(moved.entry);
  });
  it("restores a single morning after trying a multi-day period and announces the temporary change", () => {
    const original = requestEditorDraft(entry, "D1", 2);
    const extended = changeLeaveDates(original, entry.start, "2031-03-15");
    expect(extended.entry).toMatchObject({ startHalf: "FULL", endHalf: "FULL" });
    expect(extended.adjustedDate).toBe(entry.start);
    const refreshed = changeLeavePart(extended, "FULL", true);
    const restored = changeLeaveDates(refreshed, entry.start, entry.start);
    expect(restored.entry).toMatchObject({ startHalf: "AM", endHalf: "AM" });
    expect(restored.adjustedDate).toBeUndefined();
    expect(requestDraftChanged(restored, original)).toBe(false);
  });
  it("uses an explicitly changed multi-day period when returning to the single date", () => {
    const extended = changeLeaveDates(requestEditorDraft(entry, "D1"), entry.start, "2031-03-15");
    const afternoon = changeLeavePart(extended, "PM");
    expect(changeLeaveDates(afternoon, entry.start, entry.start).entry).toMatchObject({
      startHalf: "PM",
      endHalf: "PM",
    });
    expect(afternoon.adjustedDate).toBeUndefined();
  });
  it("recognises only explicit removal of every date as a whole cancellation", () => {
    expect(isFullLeaveCancellation({ ...entry, excludedDates: [entry.start] })).toBe(true);
    expect(
      isFullLeaveCancellation({ ...entry, end: "2031-03-15", excludedDates: [entry.start] }),
    ).toBe(false);
    expect(isFullLeaveCancellation(entry)).toBe(false);
  });
});
