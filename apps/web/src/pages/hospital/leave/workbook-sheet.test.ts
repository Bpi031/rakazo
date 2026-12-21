import type { HospitalLeaveCalendarDoctor, LeaveEntry } from "@rakazo/contracts";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { layoutLeaveCalendar } from "./calendar";
import { leaveWorkbook } from "./workbook";
import { relNs } from "./workbook-sheet";

const people: HospitalLeaveCalendarDoctor[] = [
  {
    id: "alpha",
    corpId: "TEST001",
    name: "Fictional Alpha",
    active: true,
    position: "CON",
    senior: true,
  },
  {
    id: "beta",
    corpId: "TEST002",
    name: "=Beta & <test>",
    active: true,
    position: "RS",
    senior: false,
  },
];
const period = (start: string, end: string, type: "L6" | "L3" = "L6"): LeaveEntry => ({
  start,
  end,
  type,
  startHalf: "FULL",
  endHalf: "FULL",
  notes: "Never export an application note",
});
const events = [
  {
    id: "half",
    doctorId: "alpha",
    period: {
      ...period("2028-02-02", "2028-02-02"),
      startHalf: "PM",
      endHalf: "PM",
    } as const,
  },
  {
    id: "carry",
    doctorId: "beta",
    period: {
      ...period("2028-01-29", "2028-03-02", "L3"),
      excludedDates: ["2028-02-05"],
      additionalReasons: ["Manager category"],
    },
  },
];
const extract = (annual = false, authorizedReasons = false) =>
  unzipSync(
    leaveWorkbook(layoutLeaveCalendar("2028-02", people, events, annual, authorizedReasons), [
      "2028-02-10",
    ]),
  );
const path = {
  sheet: "xl/worksheets/sheet1.xml",
  drawing: "xl/drawings/drawing1.xml",
  book: "xl/workbook.xml",
};
function anchors(xml: string) {
  return Array.from(xml.matchAll(/<xdr:twoCellAnchor>(.*?)<\/xdr:twoCellAnchor>/gs), (m) => m[1]!);
}
function edge(shape: string, name: "from" | "to") {
  const s = shape.match(new RegExp(`<xdr:${name}>(.*?)</xdr:${name}>`))![1]!;
  return Array.from(s.matchAll(/>(\d+)</g), (x) => Number(x[1]));
}

describe("Reference leave plan workbook", () => {
  it("matches the February page: weekdays then days, two-column month title, vertical grades, Misc last, Sundays gray, configured holidays yellow, landscape", () => {
    const parts = extract(),
      sheet = strFromU8(parts[path.sheet]!);
    expect(strFromU8(parts[path.book]!)).toContain('sheet name="February 2028"');
    expect(sheet).toMatch(/r="A1"[^<]*><is><t[^>]*>February</);
    expect(sheet).toContain('<mergeCell ref="A1:B1"/>');
    expect(sheet).toMatch(/r="C1"[^<]*><is><t[^>]*>Tue</);
    expect(sheet).toMatch(/r="C2"[^<]*><v>1</);
    expect(sheet).toMatch(/r="AE2"[^<]*><v>29</);
    expect(sheet).not.toContain('r="AF2"');
    expect(sheet).toContain('<c r="H3" s="14"/>'); // Feb 6: Sunday
    expect(sheet).toContain('<c r="L3" s="15"/>'); // Feb 10: holiday
    expect(sheet).toContain('<c r="H4" s="11"/>'); // whole column, not just header
    expect(sheet).toContain('<mergeCell ref="A3:A12"/>');
    expect(sheet).toContain('<mergeCell ref="B11:B12"/>');
    expect(sheet).toContain('<mergeCell ref="A13:A27"/>');
    expect(sheet).toContain('<mergeCell ref="B26:B27"/>');
    expect(sheet).toContain('paperSize="8" scale="80" orientation="landscape"');
    expect(sheet).toContain('<pageSetUpPr fitToPage="1"/>');
    expect(sheet).toContain('showGridLines="1" zoomScale="85"');
    expect(sheet).toContain('pane="bottomRight" activeCell="C3" sqref="C3"');
    expect(strFromU8(parts["xl/styles.xml"]!)).toContain('textRotation="90"');
  });
  it("places text above its true AM/PM endpoints and optional reasons below; leaves cross-month cuts open and splits exclusions", () => {
    const parts = extract(),
      drawing = strFromU8(parts[path.drawing]!),
      objects = anchors(drawing);
    const names = objects.filter((o) => o.includes('name="Doctor ')),
      lines = objects.filter((o) => o.includes('name="Leave span '));
    expect(lines).toHaveLength(3);
    expect(names).toHaveLength(3);
    const alpha = names.find((o) => o.includes("Fictional Alpha PM"))!;
    const half = lines[0]!;
    expect(edge(half, "from").slice(0, 2)).toEqual([3, 292894]); // Feb 2, noon = exactly half a column
    expect(edge(half, "to").slice(0, 2)).toEqual([4, 0]);
    expect(edge(alpha, "to")[3]).toBeLessThan(edge(half, "from")[3]!);
    expect(half).toContain('<a:prstDash val="lgDash"/>');
    expect(lines[1]).not.toContain("<a:prstDash");
    expect(half).toContain('headEnd type="triangle"');
    expect(half).toContain('tailEnd type="triangle"');
    expect(lines[1]).toContain('headEnd type="none"');
    expect(lines[1]).toContain('tailEnd type="triangle"');
    expect(lines[2]).toContain('headEnd type="triangle"');
    expect(lines[2]).toContain('tailEnd type="none"');
    const reasons = objects.filter((o) => o.includes('name="Leave type '));
    expect(reasons).toHaveLength(2);
    expect(edge(reasons[0]!, "from")[3]!).toBeGreaterThan(edge(lines[1]!, "to")[3]!);
    expect(drawing).toContain("=Beta &amp; &lt;test&gt;");
    expect(drawing).not.toContain("Manager category");
    expect(strFromU8(extract(false, true)[path.drawing]!)).toContain("Manager category");
  });
  it.each([
    ["March / touching", "2026-03", "FULL", "07", false],
    ["March / free morning", "2026-03", "PM", "07", true],
    ["August / a whole day", "2026-08", "FULL", "08", true],
  ] as const)("keeps name boxes clear in Excel: %s", (_, month, nextHalf, nextDay, shareTrack) => {
    const staff = people.map((p, i) => ({
      ...p,
      name: i === 0 ? "P" : "Q",
      position: "CON",
    }));
    const requests = [
      {
        id: "one",
        doctorId: "alpha",
        period: period(`${month}-03`, `${month}-06`),
      },
      {
        id: "two",
        doctorId: "beta",
        period: {
          ...period(`${month}-${nextDay}`, `${month}-12`),
          startHalf: nextHalf,
        },
      },
    ];
    const z = unzipSync(leaveWorkbook(layoutLeaveCalendar(month, staff, requests)));
    const items = anchors(strFromU8(z[path.drawing]!));
    const spans = items.filter((s) => s.includes('name="Leave span '));
    const names = items.filter((s) => s.includes('name="Doctor '));
    expect(edge(spans[0]!, "from")[2] === edge(spans[1]!, "from")[2]).toBe(shareTrack);
    if (shareTrack) {
      const [rightCol, rightOffset] = edge(names[0]!, "to");
      const [leftCol, leftOffset] = edge(names[1]!, "from");
      expect(rightCol! < leftCol! || (rightCol === leftCol && rightOffset! <= leftOffset!)).toBe(
        true,
      );
    }
  });

  it("does not reserve several day columns for short unrelated labels", () => {
    const staff = people.map((p, i) => ({
      ...p,
      name: i ? "J. Reed" : "A. Starr",
      position: "CON",
    }));
    const requests = [
      {
        id: "a",
        doctorId: "alpha",
        period: period("2026-08-03", "2026-08-03"),
      },
      { id: "b", doctorId: "beta", period: period("2026-08-05", "2026-08-05") },
    ];
    const zip = unzipSync(leaveWorkbook(layoutLeaveCalendar("2026-08", staff, requests)));
    const items = anchors(strFromU8(zip[path.drawing]!));
    const arrows = items.filter((o) => o.includes('name="Leave span '));
    const names = items.filter((o) => o.includes('name="Doctor '));
    expect(edge(arrows[0]!, "from")[2]).toBe(edge(arrows[1]!, "from")[2]);
    expect(edge(names[0]!, "from").slice(0, 2)).not.toEqual(edge(arrows[0]!, "from").slice(0, 2));
    expect(edge(names[0]!, "from")[0]).toBeGreaterThanOrEqual(3);
  });

  it("packs and wraps long notes without clipping edge captions or stretching every row", () => {
    const staff = [{ ...people[0]!, name: "Theodora Experimental-MacMillan Tang" }];
    const reasons = [
      "Training session from the regional teaching team",
      "Acting for the specialist service",
      "A long independently approved workshop",
    ];
    const calendar = layoutLeaveCalendar(
      "2026-08",
      staff,
      [
        {
          doctorId: "alpha",
          id: "edge",
          period: {
            ...period("2026-08-31", "2026-08-31", "L3"),
            additionalReasons: reasons,
          },
        },
      ],
      false,
      true,
    );
    const zip = unzipSync(leaveWorkbook(calendar));
    const items = anchors(strFromU8(zip[path.drawing]!));
    const note = items.find((o) => o.includes('name="Leave type '))!;
    expect(note.match(/<a:p>/g)?.length).toBeGreaterThan(1);
    expect(edge(note, "to")[0]).toBeLessThanOrEqual(33);
    const rows = strFromU8(zip[path.sheet]!).match(/<row r="\d+" ht="[3-9]\d"/g);
    expect(rows).toHaveLength(1);
    const renderedNote = Array.from(note.matchAll(/<a:t>(.*?)<\/a:t>/g), (m) => m[1]).join(" ");
    expect(renderedNote).toContain(reasons[0]);
  });

  it("adds a plain till cell outside the last date for an approved cross-year segment, including AM", () => {
    const nextYear = period("2026-12-28", "2027-01-02");
    const calendar = layoutLeaveCalendar(
      "2026-12",
      people,
      [
        { id: "till", doctorId: "alpha", period: { ...nextYear, endHalf: "AM" } },
        { id: "same-month", doctorId: "alpha", period: period("2026-12-07", "2026-12-09") },
        {
          id: "filtered",
          doctorId: "beta",
          period: { ...nextYear, type: "L3", end: "2027-01-03" },
        },
      ],
      true,
    );
    const z = unzipSync(leaveWorkbook(calendar));
    const sheet = strFromU8(z[path.sheet]!);
    expect(sheet).toMatch(/r="AH\d+" s="33"[^>]*><is><t[^>]*>till 2\.1\.27 AM</);
    expect(sheet).not.toContain("till 3.1.27");
    expect(sheet.match(/>till /g)).toHaveLength(1);
    expect(sheet).toMatch(/r="AG2"[^>]*><v>31</);
    expect(sheet).not.toMatch(/r="AH[12]"/);
    expect(strFromU8(z[path.book]!)).toMatch(/_xlnm\.Print_Area[^>]*>[^<]*\$AH\$/);

    const withinMonth = unzipSync(
      leaveWorkbook(
        layoutLeaveCalendar("2026-12", people, [
          { id: "within", doctorId: "alpha", period: period("2026-12-28", "2026-12-31") },
        ]),
      ),
    );
    expect(strFromU8(withinMonth[path.sheet]!)).not.toContain("till ");
    expect(strFromU8(withinMonth[path.book]!)).toMatch(/_xlnm\.Print_Area[^>]*>[^<]*\$AG\$/);
  });

  it("exports only the calendar, preserving the scope and safe literal text, including on empty months", () => {
    const parts = extract(true),
      drawing = strFromU8(parts[path.drawing]!),
      sheet = strFromU8(parts[path.sheet]!),
      book = strFromU8(parts[path.book]!),
      rels = strFromU8(parts["xl/_rels/workbook.xml.rels"]!);
    expect(drawing).toContain("Fictional Alpha");
    expect(drawing).not.toContain("Beta");
    expect(drawing).not.toContain('name="Leave type ');
    expect(book.match(/<sheet /g)).toHaveLength(1);
    expect(book).toContain('sheet name="February 2028" sheetId="1" r:id="rId1"');
    expect(rels).toContain(
      'Id="rId1" Type="' + relNs + '/worksheet" Target="worksheets/sheet1.xml"',
    );
    expect(rels).toContain('Id="rId2" Type="' + relNs + '/styles" Target="styles.xml"');
    expect(rels).not.toMatch(/sheet2|Id="rId3"/);
    expect(parts["xl/worksheets/sheet2.xml"]).toBeUndefined();
    expect(strFromU8(parts["[Content_Types].xml"]!)).not.toContain("sheet2");
    expect(sheet).not.toContain("<f>");
    expect(sheet + drawing).not.toContain("Never export an application note");
    expect(sheet + drawing).not.toContain("2028-03");
    const empty = unzipSync(leaveWorkbook(layoutLeaveCalendar("2029-02", [], [])));
    expect(strFromU8(empty[path.sheet]!)).toContain("<v>28</v>");
    expect(empty[path.drawing]).toBeUndefined();
    expect(strFromU8(empty[path.sheet]!)).not.toContain("<drawing ");
    expect(strFromU8(empty[path.book]!).match(/<sheet /g)).toHaveLength(1);
  });
});
