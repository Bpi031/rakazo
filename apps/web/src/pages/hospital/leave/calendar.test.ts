import type { HospitalDoctor, LeaveRequest, LeaveVersion } from "@rakazo/contracts";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildLeaveCalendar, hasEffectiveLeaveInMonth } from "./calendar";
import { approvedLeaveCsv } from "./csv";
import { layoutSheetRows } from "./sheet-layout";
import { leaveWorkbook } from "./workbook";

function person(id: string, position: string, senior = false): HospitalDoctor {
  return {
    id,
    corpId: `D${id}`,
    position,
    senior,
    name: "=A & B",
    verified: true,
    specialty: "",
    aliases: [],
    active: true,
    email: "",
    employee: true,
  };
}
function leave(doctorId: string, changes: Partial<LeaveVersion> = {}): LeaveRequest {
  return {
    id: `leave-${doctorId}`,
    doctorId,
    versions: [
      {
        start: "2026-12-29",
        end: "2026-12-31",
        startHalf: "PM",
        endHalf: "AM",
        type: "L6",
        version: 1,
        status: "approved",
        submittedAt: "2026-11-01T00:00:00Z",
        notes: "Private reason",
        ...changes,
      },
    ],
  };
}

describe("Approved leave calendar", () => {
  it("keeps only approved days in the selected month when an amendment crosses months", () => {
    const request = leave("1", { end: "2027-01-01", excludedDates: ["2027-01-01"] });
    request.versions.push({
      ...request.versions[0]!,
      version: 2,
      status: "pending",
      excludedDates: [],
    });
    expect(hasEffectiveLeaveInMonth(request, "2026-12")).toBe(true);
    expect(hasEffectiveLeaveInMonth(request, "2027-01")).toBe(false);
    request.versions[1]!.status = "approved";
    expect(hasEffectiveLeaveInMonth(request, "2027-01")).toBe(true);
  });
  it("puts overlapping staff on separate lanes and places unknown grades in the right Misc band", () => {
    const doctors = [
      person("1", "CON"),
      person("2", "SMO"),
      person("3", "Other", true),
      person("4", "Junior AC"),
      person("5", ""),
      person("6", "RT"),
    ];
    const calendar = buildLeaveCalendar(
      "2026-12",
      doctors,
      doctors.map((d) => leave(d.id)),
    );
    expect(calendar.bands.map((b) => b.lanes.length)).toEqual([2, 1, 2, 1]);
    expect(calendar.bands[1]?.lanes[0]?.[0]?.id).toBe("leave-3");
    expect(calendar.bands[3]?.lanes[0]?.[0]?.id).toBe("leave-5");
  });
  it("clips overnight periods, keeps the old approval and excludes unapproved and non-annual requests", () => {
    const doctors = [person("1", "AC"), person("2", "AC"), person("3", "AC")];
    const amended = leave("1", { end: "2027-01-01" });
    amended.versions.push({
      ...amended.versions[0]!,
      start: "2026-12-30",
      version: 2,
      status: "pending",
    });
    const requests = [amended, leave("2", { status: "pending" }), leave("3", { type: "L3" })];
    const calendar = buildLeaveCalendar("2026-12", doctors, requests, true);
    const entries = calendar.bands.flatMap((b) => b.lanes.flat());
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      start: 28,
      end: 30,
      label: "=A & B (D1) PM",
      from: "2026-12-29 PM",
      to: "2027-01-01 AM",
    });
  });
  it("splits a leave period around removed days and omits cancellations", () => {
    const calendar = buildLeaveCalendar(
      "2026-12",
      [person("1", "CON"), person("2", "RS")],
      [
        leave("1", { excludedDates: ["2026-12-30"] }),
        leave("2", { excludedDates: ["2026-12-29", "2026-12-30", "2026-12-31"] }),
      ],
    );
    expect(calendar.bands.flatMap((b) => b.lanes.flat()).map((i) => [i.from, i.to])).toEqual([
      ["2026-12-29 PM", "2026-12-29 PM"],
      ["2026-12-31 AM", "2026-12-31 AM"],
    ]);
  });
  it("exports full dates and half days with safe literal names and no application notes", () => {
    const bytes = leaveWorkbook(buildLeaveCalendar("2026-12", [person("1", "RS")], [leave("1")]));
    const parts = unzipSync(bytes);
    const grid = strFromU8(parts["xl/worksheets/sheet1.xml"]!);
    expect(grid).toContain('<drawing r:id="rId1"/>');
    const drawing = strFromU8(parts["xl/drawings/drawing1.xml"]!);
    expect(drawing).toContain("=A &amp; B PM – AM");
    expect(drawing).toContain('<a:prstGeom prst="line">');
    expect(drawing).toContain("<xdr:from><xdr:col>30</xdr:col><xdr:colOff>292894</xdr:colOff>"); // Dec 29 PM
    expect(drawing).toContain("<xdr:to><xdr:col>32</xdr:col><xdr:colOff>292894</xdr:colOff>"); // Dec 31 AM
    expect(drawing).not.toContain("Private reason");
    expect(grid).not.toContain("<f>");
  });
  it("exports the same selected leave scope, preserves gaps and half days, and omits notes", () => {
    const doctors = [{ ...person("1", "CON"), name: 'Chan, "Ming"' }, person("2", "RS")];
    const requests = [leave("1", { excludedDates: ["2026-12-30"] }), leave("2", { type: "L3" })];
    const annual = approvedLeaveCsv(buildLeaveCalendar("2026-12", doctors, requests, true));
    expect(annual).toBe(
      [
        "Grade,Doctor (Corp ID),Leave type,From,To",
        'CON / SMO / AC,"Chan, ""Ming"" (D1)",L6,2026-12-29 PM,2026-12-29 PM',
        'CON / SMO / AC,"Chan, ""Ming"" (D1)",L6,2026-12-31 AM,2026-12-31 AM',
      ].join("\r\n"),
    );
    const all = approvedLeaveCsv(buildLeaveCalendar("2026-12", doctors, requests));
    expect(all).toContain(",'=A & B (D2),L3,2026-12-29 PM,2026-12-31 AM");
    expect(all).not.toContain("Private reason");
  });
  it("mirrors short, overlapping and continued ranges without moving the date endpoints", () => {
    const doctors = [person("1", "CON"), person("2", "CON"), person("3", "CON")];
    doctors[0]!.name = "A fictitious longer doctor name";
    const calendar = buildLeaveCalendar("2026-12", doctors, [
      leave("1", { start: "2026-12-01", end: "2026-12-01", startHalf: "AM", endHalf: "AM" }),
      leave("2", { start: "2026-12-02", end: "2026-12-02", startHalf: "PM", endHalf: "PM" }),
      leave("3", { start: "2026-11-29", end: "2027-01-02" }),
    ]);
    const rows = layoutSheetRows(calendar.bands[0]!, calendar.dates.length);
    const cells = rows.flat();
    expect(cells).toHaveLength(3);
    expect(rows).toHaveLength(3); // adjacent captions can also collide
    const am = cells.find(({ interval }) => interval.id === "leave-1")!;
    expect(am.first).toBe(0);
    expect(am.last).toBeGreaterThan(am.interval.end);
    expect(am.interval).toMatchObject({
      lineStart: 0,
      lineEnd: 0.5,
      continuesFrom: false,
      continuesTo: false,
    });
    expect(cells.find(({ interval }) => interval.id === "leave-2")?.interval).toMatchObject({
      lineStart: 1.5,
      lineEnd: 2,
    });
    expect(cells.find(({ interval }) => interval.id === "leave-3")?.interval).toMatchObject({
      startsRequest: false,
      endsRequest: false,
      lineStart: 0,
      lineEnd: 31,
      continuesFrom: true,
      continuesTo: true,
    });
    expect(cells.every(({ first, last }) => first >= 0 && last < calendar.dates.length)).toBe(true);
  });
  it.each([
    {
      boundary: "touching adjacent days",
      endHalf: "FULL",
      next: "2026-12-07",
      nextHalf: "FULL",
      gap: 0,
    },
    { boundary: "one free morning", endHalf: "FULL", next: "2026-12-07", nextHalf: "PM", gap: 0.5 },
    {
      boundary: "one free afternoon",
      endHalf: "AM",
      next: "2026-12-07",
      nextHalf: "FULL",
      gap: 0.5,
    },
    { boundary: "one free day", endHalf: "FULL", next: "2026-12-08", nextHalf: "FULL", gap: 1 },
    {
      boundary: "touching same-day halves",
      endHalf: "AM",
      next: "2026-12-06",
      nextHalf: "PM",
      gap: 0,
    },
    { boundary: "overlapping", endHalf: "FULL", next: "2026-12-06", nextHalf: "FULL", gap: -1 },
  ] as const)(
    "separates arrows with $boundary without changing the export",
    ({ endHalf, next, nextHalf, gap }) => {
      const doctors = [
        { ...person("1", "CON"), name: "Li" },
        { ...person("2", "SMO"), name: "Park" },
      ];
      const calendar = buildLeaveCalendar("2026-12", doctors, [
        leave("1", { start: "2026-12-03", end: "2026-12-06", startHalf: "FULL", endHalf }),
        leave("2", { start: next, end: "2026-12-12", startHalf: nextHalf, endHalf: "FULL" }),
      ]);
      const sheet = layoutSheetRows(calendar.bands[0]!, calendar.dates.length);
      expect(sheet).toHaveLength(gap >= 0.5 ? 1 : 2);
      const spans = sheet.flat().map(({ interval }) => [interval.lineStart, interval.lineEnd]);
      expect(spans[1]![0]! - spans[0]![1]!).toBe(gap);
      // This is presentation only, not a change to approved dates or exported fields.
      expect(approvedLeaveCsv(calendar)).toContain(
        `Li (D1),L6,2026-12-03,2026-12-06${endHalf === "AM" ? " AM" : ""}`,
      );
      expect(approvedLeaveCsv(calendar)).toContain(
        `Park (D2),L6,${next}${nextHalf !== "FULL" ? ` ${nextHalf}` : ""},2026-12-12`,
      );
    },
  );
  it("does not expose exclusion gaps as true request endpoints", () => {
    const calendar = buildLeaveCalendar(
      "2026-12",
      [person("1", "CON")],
      [leave("1", { excludedDates: ["2026-12-30"] })],
    );
    const intervals = calendar.bands[0]!.lanes.flat();
    expect(intervals.map(({ startsRequest, endsRequest }) => [startsRequest, endsRequest])).toEqual(
      [
        [true, false],
        [false, true],
      ],
    );
  });
  it("labels inactive history and the export scope explicitly", () => {
    const doctor = { ...person("1", "CON"), active: false };
    const calendar = buildLeaveCalendar("2026-12", [doctor], [leave("1")], true);
    expect(calendar.bands[0]?.lanes[0]?.[0]?.label).toContain("[Inactive]");
    const parts = unzipSync(leaveWorkbook(calendar));
    expect(strFromU8(parts["xl/worksheets/sheet1.xml"]!)).toContain("Annual leave only");
    expect(strFromU8(parts["xl/drawings/drawing1.xml"]!)).toContain("[Inactive]");
  });
});
