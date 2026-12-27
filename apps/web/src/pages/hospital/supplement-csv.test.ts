import type { CallRequestRow, HospitalApprovedLeave, HospitalDoctor } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildScheduleSupplement } from "./supplement-csv";

const month = "2031-01";
const spaceId = "clinic";
const header =
  "Corp ID,Doctor Name,Position,Team,Priority,Participation,Planned Leave,Duty Requests";

function doctor(
  id: string,
  corpId: string,
  properties: Partial<HospitalDoctor> = {},
): HospitalDoctor {
  return {
    id,
    corpId,
    name: 'Same "Name", MD',
    position: "RS",
    aliases: ["Wrong name"],
    specialty: "Private field",
    email: "fixture@example.test",
    senior: false,
    employee: true,
    verified: true,
    active: true,
    ...properties,
  };
}
function leave(
  doctorId: string,
  start: string,
  end: string,
  options: Partial<HospitalApprovedLeave["period"]> = {},
): HospitalApprovedLeave {
  return {
    id: start,
    doctorId,
    period: { type: "L6", start, end, startHalf: "FULL", endHalf: "FULL", ...options },
  };
}
function duty(
  id: string,
  day: string,
  kind: CallRequestRow["kind"],
  corpId: string | null,
): CallRequestRow {
  return {
    id,
    corpId,
    name: "Wrong name",
    date: `${month}-${day}`,
    kind,
    submittedAt: "2030-12-16T13:00:00Z",
  };
}

describe("schedule supplement CSV", () => {
  it("joins different doctors with equal names by verified identifiers and aligns the contact and month fields", () => {
    const directory = {
      spaceId,
      doctors: [
        doctor("b", "DR-02"),
        doctor("a", "DR-01"),
        doctor("inactive", "DR-03", { active: false }),
        doctor("unverified", "DR-01", { verified: false }),
      ],
      monthly: {
        a: {
          team: "Alpha",
          priority: "0",
          eligibleCall: "private",
          participation: "Out2" as const,
        },
        inactive: { team: "Old", priority: "", eligibleCall: "", participation: "In" as const },
        unavailable: {
          team: "Archived",
          priority: "",
          eligibleCall: "",
          participation: "In" as const,
        },
      },
    };
    const result = buildScheduleSupplement(
      month,
      directory,
      {
        spaceId,
        entries: [
          leave("a", "2030-12-30", "2031-01-04", { startHalf: "PM" }),
          leave("a", "2031-01-05", "2031-01-05", { startHalf: "AM" }),
          leave("a", "2031-01-06", "2031-01-08"),
          leave("a", "2031-01-09", "2031-01-12", { excludedDates: ["2031-01-09"] }),
          leave("b", "2031-01-05", "2031-01-06", { startHalf: "PM", endHalf: "AM" }),
          leave("inactive", "2031-01-02", "2031-01-03"),
        ],
      },
      {
        spaceId,
        month,
        requests: [
          duty("a-30", "30", "no_round", "DR-01"),
          duty("a-12", "12", "prefer_call", "DR-01"),
          duty("a-29", "29", "prefer_round", "DR-01"),
          duty("a-18", "18", "no_duty", "DR-01"),
          duty("a-12-dup", "12", "prefer_call", "DR-01"),
          duty("a-12-other", "12", "no_call", "DR-01"),
          duty("b-03", "03", "no_call", "DR-02"),
          duty("legacy", "02", "other", "DR-01"),
          duty("unknown", "07", "prefer_call", "UNKNOWN"),
          duty("unmatched", "07", "no_duty", null),
          { ...duty("former-guest", "07", "no_duty", "DR-01"), identity: "missing" },
          { ...duty("inactive", "08", "no_call", "DR-03"), identity: "inactive" },
        ],
      },
    );
    expect(result).toEqual({
      ok: true,
      csv: `${header}\r\nDR-01,"Same ""Name"", MD",RS,Alpha,0,Out2,"1-4, 5am, 6-8, 10-12","12-no-call, 12-prefer-call, 18-no-duty, 29-prefer-round, 30-no-round"\r\nDR-02,"Same ""Name"", MD",RS,,,In,"5pm, 6am",3-no-call`,
      omitted: { contacts: 2, monthly: 2, leave: 1, duty: 5, duplicateDuty: 1 },
      defaulted: [{ id: "b", name: 'Same "Name", MD', corpId: "DR-02" }],
    });
  });

  it("keeps lone halves at month boundaries, joins AM and PM on one day, and leaves a gap for an excluded day", () => {
    const directory = {
      spaceId,
      doctors: [doctor("a", "DR-01", { name: "Fixture" })],
      monthly: {},
    };
    const entries = [
      leave("a", "2031-01-03", "2031-01-03", { startHalf: "AM" }),
      leave("a", "2031-01-03", "2031-01-03", { startHalf: "PM" }),
      leave("a", "2031-01-04", "2031-01-07", { excludedDates: ["2031-01-05"] }),
      leave("a", "2031-01-31", "2031-02-01", { startHalf: "PM", endHalf: "AM" }),
    ];
    expect(
      buildScheduleSupplement(
        month,
        directory,
        { spaceId, entries },
        { spaceId, month, requests: [] },
      ),
    ).toMatchObject({ csv: `${header}\r\nDR-01,Fixture,RS,,,In,"3-4, 6-7, 31pm",` });
    expect(
      buildScheduleSupplement(
        "2031-02",
        directory,
        { spaceId, entries },
        { spaceId, month: "2031-02", requests: [] },
      ),
    ).toMatchObject({ csv: `${header}\r\nDR-01,Fixture,RS,,,In,1am,` });
  });

  it("blocks duplicate verified identities and mixed workspaces rather than writing a misleading CSV", () => {
    const leave = { spaceId, entries: [] };
    const duty = { spaceId, month, requests: [] };
    const directory = {
      spaceId,
      monthly: {},
      doctors: [doctor("a", "DR-01"), doctor("b", "DR-01")],
    };
    expect(buildScheduleSupplement(month, directory, leave, duty)).toEqual({
      ok: false,
      reason: "ambiguous-doctors",
    });
    expect(buildScheduleSupplement(month, directory, { ...leave, spaceId: "wrong" }, duty)).toEqual(
      { ok: false, reason: "scope-mismatch" },
    );
    expect(buildScheduleSupplement(month, directory, leave, { ...duty, month: "2031-02" })).toEqual(
      { ok: false, reason: "scope-mismatch" },
    );
  });

  it("keeps UTF-8, escapes quotes, and prevents formula-looking profile fields without changing schedule notation", () => {
    const directory = {
      spaceId,
      monthly: {},
      doctors: [doctor("a", "DR-01", { name: '＝"林"', position: "@RS" })],
    };
    const entries = [leave("a", "2031-01-01", "2031-01-02")];
    const requests = [duty("x", "12", "no_call", "DR-01")];
    expect(
      buildScheduleSupplement(month, directory, { spaceId, entries }, { spaceId, month, requests }),
    ).toMatchObject({ csv: `${header}\r\nDR-01,"'＝""林""",'@RS,,,In,1-2,12-no-call` });
  });
});
