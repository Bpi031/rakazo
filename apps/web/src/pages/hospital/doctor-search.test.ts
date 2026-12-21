import { describe, expect, it } from "vitest";
import { matchesDoctor, matchesDoctorFilter } from "./doctor-search";

const first = { id: "first", corpId: "DR-01", name: "Mira Test", aliases: ["Test 北"] };
const second = { id: "second", corpId: "DR-02", name: "Mira Test" };

describe("doctor choices", () => {
  it("matches aliases, name fragments and full-width Corp ID text together", () => {
    expect(matchesDoctor(first, "北   ＤＲ－０１")).toBe(true);
    expect(matchesDoctor(second, "北   ＤＲ－０１")).toBe(false);
  });

  it("selects only the chosen identity when two doctors have the same name", () => {
    const keyOf = (doctor: typeof first | typeof second) => doctor.id;
    const filter = { query: "Mira Test (DR-02)", key: second.id };
    expect(matchesDoctorFilter(first, filter, keyOf)).toBe(false);
    expect(matchesDoctorFilter(second, filter, keyOf)).toBe(true);
  });
});
