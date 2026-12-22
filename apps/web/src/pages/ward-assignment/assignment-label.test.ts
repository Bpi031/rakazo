import { describe, expect, it } from "vitest";
import {
  displayDoctorName,
  formatAssignmentLabel,
  hasResponsibilityMarker,
  readDoctorQualifiers,
  resolveAssignmentLabel,
  setDoctorQualifier,
  setResponsibilityMarker,
  splitAssignmentLabel,
} from "./assignment-label";

const doctor = { corpId: "DEMO-101", name: "Avery North", aliases: ["A. North"] };

describe("assignment labels", () => {
  it("resolves aliases and Corp IDs, keeping placement annotations with the cell", () => {
    expect(resolveAssignmentLabel([doctor], "A. North (ICU) #")).toEqual({
      corpId: doctor.corpId,
      suffix: "(ICU) #",
    });
    expect(resolveAssignmentLabel([doctor], "DEMO-101（HHH）＊")).toEqual({
      corpId: doctor.corpId,
      suffix: "（HHH）＊",
    });
    expect(formatAssignmentLabel(doctor.name, { suffix: "(ICU) #" })).toBe("Avery North (ICU) #");
  });

  it("keeps exact contact names intact and leaves ambiguous names for review", () => {
    const alternate = { ...doctor, corpId: "DEMO-102", name: "Alan North (ICU)" };
    expect(resolveAssignmentLabel([doctor, alternate], alternate.name)).toMatchObject({
      corpId: alternate.corpId,
    });
    expect(resolveAssignmentLabel([doctor, alternate], "A. North #")).toBeNull();
    expect(resolveAssignmentLabel([doctor], "Avrey North #")).toBeNull();
    expect(splitAssignmentLabel("(ICU)")).toEqual({ name: "(ICU)" });
  });

  it("changes only the designated marker and preserves notes and the other symbol", () => {
    expect(hasResponsibilityMarker("(ICU #)", "#")).toBe(false);
    expect(hasResponsibilityMarker("（ICU）＃", "#")).toBe(true);
    expect(setResponsibilityMarker("(ICU #) ＃ *", "#", false)).toBe("(ICU #) *");
    expect(setResponsibilityMarker("(ICU) #", "*", true)).toBe("(ICU) # *");
  });

  it("shows every parenthetical note as a tag and preserves separate markers", () => {
    const qualifier = readDoctorQualifiers("（icu） (HHH) (ICU #) (FMI) (FM1) (A&E) （OLMH） #");
    expect([...qualifier.tags]).toEqual(["ICU", "HHH", "ICU #", "FMI", "FM1", "A&E", "OLMH"]);
    expect(qualifier.remaining).toBe("#");
    expect(setDoctorQualifier("(HHH) (ICU) #", "ICU", false)).toBe("(HHH) #");
  });

  it("displays trailing notes embedded in imported names while preserving their stored text", () => {
    const name = "Avery North (FM1)（A&E） (OLMH) *";
    const display = displayDoctorName(name);
    expect(display.name).toBe("Avery North *");
    expect([...display.tags]).toEqual(["FM1", "A&E", "OLMH"]);
    expect(formatAssignmentLabel(name)).toBe(name);
  });

  it("keeps unparsed lists of names together with their original annotations", () => {
    const name = "Avery North / Robin West (A&E)";
    expect(displayDoctorName(name)).toEqual({ name, tags: new Set() });
  });
});
