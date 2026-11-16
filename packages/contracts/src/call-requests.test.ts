import { describe, expect, it } from "vitest";
import { callRequestDate, callRequestInput, callRequestWithdrawalInput } from "./call-requests.js";

describe("call request input", () => {
  const input = { name: "Ada Chan", date: "2026-11-30", kind: "no_call" };

  it("accepts the five request types with a target date and normalized display name", () => {
    for (const kind of ["no_duty", "no_call", "no_round", "prefer_call", "prefer_round"]) {
      expect(callRequestInput.parse({ ...input, name: "　Ａｄａ　 Chan ", kind })).toEqual({
        ...input,
        kind,
      });
    }
  });

  it("rejects nonexistent dates, blank names, an old kind, or old edit and authentication fields", () => {
    expect(callRequestDate.safeParse("2026-02-29").success).toBe(false);
    expect(callRequestDate.safeParse("2028-02-29").success).toBe(true);
    for (const invalid of [
      { ...input, name: " " },
      { ...input, name: "A\u0000a" },
      { ...input, name: "a".repeat(121) },
      { ...input, kind: "other" },
      { ...input, id: "existing" },
      { ...input, email: "doctor@example.test" },
    ])
      expect(callRequestInput.safeParse(invalid).success).toBe(false);
  });

  it("requires the withdrawal capability", () => {
    expect(callRequestWithdrawalInput.safeParse({}).success).toBe(false);
    expect(callRequestWithdrawalInput.safeParse({ withdrawalToken: "a".repeat(64) }).success).toBe(
      true,
    );
  });
});
