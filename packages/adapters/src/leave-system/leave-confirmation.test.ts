import { describe, expect, it } from "vitest";
import type { LeaveBatchPreviewRow, PreparedLeaveBatch } from "./leave-batch.js";
import { leaveBatchQuestion, readLeaveBatchDecision } from "./leave-confirmation.js";

function plan(overrides: Partial<PreparedLeaveBatch> = {}): PreparedLeaveBatch {
  const rows: LeaveBatchPreviewRow[] = [
    {
      doctorId: "doctor-a",
      corpId: "FAKE001",
      name: "Doctor Example",
      application: {
        type: "L6",
        start: "2027-02-01",
        end: "2027-02-05",
        startHalf: "PM",
        endHalf: "AM",
        excludedDates: ["2027-02-03"],
        additionalReasons: ["Family event"],
        notes: "Fictional note",
      },
      warnings: ["Review the daily limit"],
    },
  ];
  return {
    status: "prepared",
    actorId: "manager",
    spaceId: "clinic",
    revision: 1,
    input: { operationId: "00000000-0000-4000-8000-000000000001", rows },
    payloadHash: "payload",
    basis: "basis",
    rulesVersion: "rules",
    rows,
    legacyMonths: ["2027-02"],
    canApprove: true,
    directIssues: [],
    ...overrides,
  };
}

describe("leave batch confirmation", () => {
  it("shows the complete approved snapshot, warnings and whole-month source switch", () => {
    const question = leaveBatchQuestion(plan());
    expect(question.fields[0]).toMatchObject({
      type: "review",
      name: "decision",
      default: "cancel",
      options: [
        { value: "approved", label: "Direct entry" },
        { value: "pending", label: "Send for review" },
        { value: "cancel", label: "Cancel" },
      ],
    });
    const review = question.fields[0];
    if (review?.type !== "review") throw new Error("Missing review");
    expect(review.details).toContain("Doctor Example (CorpID FAKE001)");
    expect(review.details).toContain("AL (Annual Leave)");
    expect(review.details).toContain("2027-02-01 (PM)");
    expect(review.details).toContain("2027-02-05 (AM)");
    expect(review.details).toContain("Excluded dates: 2027-02-03");
    expect(review.details).toContain("Additional reasons: Family event");
    expect(review.details).toContain("Notes: Fictional note");
    expect(review.details).toContain("Warning: Review the daily limit");
    expect(review.details).toContain("Whole-month leave source switch: 2027-02");
    expect(review.details).toContain(
      "Pending entries can therefore leave existing Excel leave out of the roster",
    );
    expect(question.message).toContain("Either entry option switches");
    expect(question.fields[1]).toMatchObject({
      name: "reviewReason",
      required: false,
      type: "text",
    });
  });

  it("offers no approval when the prepared permissions or validation disallow it", () => {
    const question = leaveBatchQuestion(
      plan({
        canApprove: false,
        directIssues: [{ row: 1, message: "Approved leave already overlaps this entry" }],
      }),
    );
    const review = question.fields[0];
    if (review?.type !== "review") throw new Error("Missing review");
    expect(review.options.map((option) => option.value)).toEqual(["pending", "cancel"]);
    expect(review.details).toContain("Row 1: Approved leave already overlaps this entry");
    expect(question.fields).toHaveLength(1);
    expect(
      readLeaveBatchDecision(question, {
        action: "accept",
        values: { decision: { choice: "approved" } },
      }),
    ).toEqual({ decision: "cancel" });
  });

  it("never silently shortens a large batch", () => {
    const row = plan().rows[0]!;
    const rows = Array.from({ length: 200 }, (_, index) => ({
      ...row,
      name: `Doctor ${index + 1}`,
      application: { ...row.application, notes: "x".repeat(1_200) },
    }));
    expect(() => leaveBatchQuestion(plan({ rows }))).toThrow("Submit smaller batches");
  });

  it("retains the last row and warning of an ordinary two-hundred-row batch", () => {
    const row = plan().rows[0]!;
    const rows = Array.from({ length: 200 }, (_, index) => ({
      ...row,
      name: `Doctor ${index + 1}`,
      warnings: [`Warning ${index + 1}`],
    }));
    const review = leaveBatchQuestion(plan({ rows })).fields[0];
    if (review?.type !== "review") throw new Error("Missing review");
    expect(review.details).toContain("200. Doctor 200");
    expect(review.details).toContain("Warning: Warning 200");
  });

  it("reads only an offered structured decision from the authenticated answer", () => {
    const question = leaveBatchQuestion(plan());
    expect(
      readLeaveBatchDecision(question, {
        action: "accept",
        values: { decision: { choice: "approved" }, reviewReason: " Reviewed exceptions " },
      }),
    ).toEqual({ decision: "approved", reviewReason: "Reviewed exceptions" });
    expect(
      readLeaveBatchDecision(question, {
        action: "accept",
        values: { decision: { choice: "pending" }, reviewReason: "Not an approval" },
      }),
    ).toEqual({ decision: "pending" });
  });

  it("keeps declines, expiry and old-client text values from authorizing a batch", () => {
    const question = leaveBatchQuestion(plan());
    expect(readLeaveBatchDecision(question, { action: "decline" })).toEqual({ decision: "cancel" });
    expect(readLeaveBatchDecision(question, { action: "cancel" })).toEqual({ decision: "cancel" });
    expect(
      readLeaveBatchDecision(question, { action: "accept", values: { decision: "approved" } }),
    ).toEqual({ decision: "cancel" });
    expect(
      readLeaveBatchDecision(question, {
        action: "accept",
        values: { decision: { choice: "cancel" } },
      }),
    ).toEqual({ decision: "cancel" });
  });
});
