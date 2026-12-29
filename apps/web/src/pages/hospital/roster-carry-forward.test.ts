import type { HospitalDoctor, MonthlyDoctor } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { planRosterCarryForward, previousRosterMonth } from "./roster-carry-forward";

const confirmed: MonthlyDoctor = {
  team: "Current",
  priority: "0",
  eligibleCall: "",
  participation: "Out2",
};
const prior: MonthlyDoctor = {
  team: "Old",
  priority: "1",
  eligibleCall: "Day",
  participation: "Out1",
};
const explicit: MonthlyDoctor = {
  team: "No",
  priority: "false",
  eligibleCall: "0",
  participation: "In",
};
function doctor(id: string, verified = true, active = true): HospitalDoctor {
  return {
    id,
    verified,
    active,
    name: "Same name",
    aliases: ["Same alias"],
    corpId: id,
    position: "",
    specialty: "",
    email: "",
    senior: false,
    employee: false,
  };
}

describe("carry forward missing monthly roster fields", () => {
  it("uses only the immediate previous month, including the year boundary", () => {
    expect(previousRosterMonth("2031-01")).toBe("2030-12");
    expect(previousRosterMonth("2031-11")).toBe("2031-10");
    expect(previousRosterMonth("2031-03")).toBe("2031-02");
    expect(previousRosterMonth("2000-01")).toBeNull();
    expect(previousRosterMonth("2031-00")).toBeNull();
    expect(previousRosterMonth("2031-13")).toBeNull();
    expect(previousRosterMonth("")).toBeNull();
  });

  it("distinguishes explicit roster choices and nonempty text from blank cells", () => {
    const doctors = [doctor("mixed"), doctor("new"), doctor("explicit"), doctor("no-previous")];
    const monthly = { mixed: confirmed, explicit };
    const previous = { mixed: prior, new: { ...prior, priority: "" }, explicit: prior };
    const changes = planRosterCarryForward({ doctors, monthly }, previous);
    expect(changes).toEqual([
      {
        doctorId: "mixed",
        base: confirmed,
        fields: { ...confirmed, eligibleCall: "Day" },
        fieldCount: 1,
      },
      { doctorId: "new", base: null, fields: previous.new, fieldCount: 3 },
    ]);
    const persisted = {
      ...monthly,
      ...Object.fromEntries(changes.map(({ doctorId, fields }) => [doctorId, fields])),
    };
    expect(planRosterCarryForward({ doctors, monthly: persisted }, previous)).toEqual([]);
  });

  it("does not copy another doctor's data, inactive or unverified records, or absent prior fields", () => {
    const doctors = [
      doctor("new"),
      doctor("inactive", true, false),
      doctor("unverified", false),
      doctor("confirmed"),
    ];
    const monthly = { confirmed };
    const previous = {
      inactive: prior,
      unverified: prior,
      old: prior,
      confirmed: { team: "", priority: "", eligibleCall: "", participation: "In" as const },
    };
    expect(planRosterCarryForward({ doctors, monthly }, previous)).toEqual([]);
  });

  it("counts only a confirmed participation when an entire target row is missing and prior text is blank", () => {
    const doctors = [doctor("missing")];
    const previous: Record<string, MonthlyDoctor> = {
      missing: { team: "", priority: "", eligibleCall: "", participation: "Out2" },
    };
    expect(planRosterCarryForward({ doctors, monthly: {} }, previous)).toEqual([
      { doctorId: "missing", base: null, fields: previous.missing, fieldCount: 1 },
    ]);
  });

  it("copies only confirmed participation into a partially completed month", () => {
    const doctors = [doctor("partial"), doctor("blank")];
    const partial: MonthlyDoctor = { ...confirmed, participation: "" };
    const previous: Record<string, MonthlyDoctor> = {
      partial: { ...prior, eligibleCall: "" },
      blank: { team: "", priority: "", eligibleCall: "", participation: "" },
    };
    expect(planRosterCarryForward({ doctors, monthly: { partial } }, previous)).toEqual([
      {
        doctorId: "partial",
        base: partial,
        fields: { ...partial, participation: "Out1" },
        fieldCount: 1,
      },
    ]);
  });
});
