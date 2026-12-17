import { describe, expect, it } from "vitest";
import { rosterActionRequest, rosterRerunRequest, rosterRerunSettings } from "./roster-action.js";

const draft = {
  operation: "request_rerun",
  case: "2027-01",
  duration: { mode: "usual" },
  outputs: ["assignment_draft", "call_list_draft", "roster_document"],
};

describe("roster action contract", () => {
  it("keeps the status action read-only and tied to an optional exact month", () => {
    expect(rosterActionRequest.parse({ operation: "status", case: "2027-01" })).toEqual({
      operation: "status",
      case: "2027-01",
    });
    for (const extra of [
      { case: "all patients" },
      { outputs: ["roster_document"] },
      { restart: true },
    ])
      expect(rosterActionRequest.safeParse({ operation: "status", ...extra }).success).toBe(false);
  });
  it("accepts a typed proposal without embedding permission or job identity", () => {
    expect(rosterRerunRequest.parse(draft)).toEqual(draft);
    expect(
      rosterRerunRequest.parse({
        ...draft,
        case: "2027-01",
        duration: { mode: "explicit", seconds: 600 },
      }),
    ).toMatchObject({ duration: { mode: "explicit", seconds: 600 } });
    expect(
      rosterRerunRequest.parse({ ...draft, duration: { mode: "explicit", seconds: 5 } }),
    ).toMatchObject({ duration: { mode: "explicit", seconds: 5 } });
  });

  it.each([
    { approved: true },
    { command: "run" },
    { jobOut: "workspace/job" },
    { destination: "elsewhere" },
    { case: "workspace/january.rost" },
    { case: "January\nFebruary" },
    { duration: { mode: "usual", seconds: 3600 } },
    { duration: { mode: "explicit", seconds: "600" } },
    { duration: { mode: "explicit", seconds: 0 } },
    { duration: { mode: "explicit", seconds: 86401 } },
    { outputs: [] },
    { outputs: ["call_list_draft", "call_list_draft"] },
    { outputs: ["email_roster"] },
  ])("rejects additional authority, unsupported effects or invalid caps: %j", (change) => {
    expect(rosterRerunRequest.safeParse({ ...draft, ...change }).success).toBe(false);
  });

  it("keeps the preferred time separate from the delegation ceiling", () => {
    expect(
      rosterRerunSettings.safeParse({ preferredSeconds: 600, maximumSeconds: 3600 }).success,
    ).toBe(true);
    expect(
      rosterRerunSettings.safeParse({ preferredSeconds: 3600, maximumSeconds: 600 }).success,
    ).toBe(false);
    expect(rosterRerunSettings.safeParse({ maximumSeconds: 3600 }).success).toBe(false);
    expect(rosterRerunSettings.safeParse({ preferredSeconds: 9, maximumSeconds: 60 }).success).toBe(
      false,
    );
    expect(
      rosterRerunSettings.safeParse({ preferredSeconds: 10, maximumSeconds: 60 }).success,
    ).toBe(true);
  });
});
