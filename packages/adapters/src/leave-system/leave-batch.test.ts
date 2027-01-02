import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { applyLeaveBatch, leaveBatchInputSchema, previewLeaveBatch } from "./leave-batch.js";
import { application, leaveBatch, setupLeaves } from "./leave-connector.test-support.js";
import { saveLeaveReasons, withReasons } from "./leave-domain.js";

async function fixture() {
  const fixture = await setupLeaves();
  const preview = (input: unknown) =>
    fixture.transaction(async (store) => {
      const result = await previewLeaveBatch(store, await store.read(), "owner", input);
      if (result.status !== "prepared") throw new Error("Expected a fresh synthetic preview");
      return result;
    });
  const apply = (
    prepared: Awaited<ReturnType<typeof preview>>,
    decision: "approved" | "pending",
    reason?: string,
  ) =>
    fixture.transaction(async (store) =>
      applyLeaveBatch(store, await store.read(), "owner", prepared, decision, reason),
    );
  return { ...fixture, preview, apply };
}

describe("Leave batches", () => {
  it("previews without writing and applies every row with the selected status", async () => {
    const { store, state, db, preview, apply } = await fixture();
    state.doctors.push({ ...state.doctors[0]!, id: "second", corpId: "D2", name: "Second Doctor" });
    await store.put("directory", state);
    const input = leaveBatch();
    input.rows.push({ ...input.rows[0]!, doctorId: "second", corpId: "D2" });
    db.hospitalRecord.upsert.mockClear();
    const prepared = await preview(input);
    expect(db.hospitalRecord.upsert).not.toHaveBeenCalled();
    expect(prepared.rows).toHaveLength(2);
    expect(prepared.directIssues).toEqual([]);
    const receipt = await apply(prepared, "approved");
    expect(receipt).toMatchObject({
      operationId: input.operationId,
      decision: "approved",
      replayed: false,
    });
    expect(receipt.requests).toHaveLength(2);
    const saved = await store.read();
    expect(saved.requests.map((r) => r.versions.at(-1)?.status)).toEqual(["approved", "approved"]);
    expect(saved.requests.map((r) => r.doctorId)).toEqual(["doctor", "second"]);
  });

  it("identifies every Excel-owned month before a cross-month pending batch takes over", async () => {
    const { store, preview, apply } = await fixture();
    const prepared = await preview(leaveBatch({ start: "2027-04-30", end: "2027-05-02" }));
    expect(prepared.legacyMonths).toEqual(["2027-04", "2027-05"]);
    expect((await store.read()).requests).toEqual([]);
    await apply(prepared, "pending");
    const saved = await store.read();
    expect(saved.requests[0]!.versions[0]!.status).toBe("pending");
    expect(saved.settings.wardLeaveFrom).toBeUndefined();
    expect(
      (await preview(leaveBatch({ start: "2027-05-04", end: "2027-05-04" }))).legacyMonths,
    ).toEqual([]);
  });

  it("does not warn that an explicitly cut-over month still takes leave from Excel", async () => {
    const { state, store, preview } = await fixture();
    state.settings = { ...state.settings, wardLeaveFrom: "2027-04" };
    await store.put("directory", state);
    expect((await preview(leaveBatch())).legacyMonths).toEqual([]);
  });

  it("replays a committed batch but rejects reuse of its operation id for different rows", async () => {
    const { store, preview, apply, db, transaction } = await fixture();
    const input = leaveBatch();
    const prepared = await preview(input);
    const first = await apply(prepared, "pending");
    db.hospitalRecord.upsert.mockClear();
    const replay = await transaction(async (store) =>
      previewLeaveBatch(store, await store.read(), "owner", input),
    );
    expect(replay).toMatchObject({
      status: "completed",
      receipt: {
        operationId: first.operationId,
        decision: "pending",
        requests: first.requests,
      },
    });
    expect(db.hospitalRecord.upsert).not.toHaveBeenCalled();
    await expect(
      preview({
        ...input,
        rows: [{ ...input.rows[0]!, application: { ...application, notes: "Changed intent" } }],
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await store.read()).requests).toHaveLength(1);
  });

  it("rejects a batch's duplicate rows before writing even its first application", async () => {
    const { preview, store, db } = await fixture();
    const input = leaveBatch();
    input.rows.push(structuredClone(input.rows[0]!));
    await expect(preview(input)).rejects.toMatchObject({ status: 409 });
    expect(db.hospitalRecord.upsert).not.toHaveBeenCalled();
    expect((await store.read()).requests).toEqual([]);
  });

  it("keeps overlapping rows pending but refuses to directly approve any part of that batch", async () => {
    const { preview, apply, store, db } = await fixture();
    const input = leaveBatch();
    input.rows.push({ ...input.rows[0]!, application: { ...application, type: "L5" } });
    const prepared = await preview(input);
    expect(prepared.directIssues.length).toBeGreaterThan(0);
    await expect(apply(prepared, "approved", "Coverage checked")).rejects.toMatchObject({
      status: 409,
    });
    expect(db.hospitalRecord.upsert).not.toHaveBeenCalled();
    expect((await store.read()).requests).toEqual([]);
    await apply(prepared, "pending");
    expect((await store.read()).requests.map((r) => r.versions[0]!.status)).toEqual([
      "pending",
      "pending",
    ]);
  });

  it("refuses a later conflicting row without approving earlier valid rows", async () => {
    const { store, state, preview, apply, db } = await fixture();
    state.requests.push({
      id: "existing",
      doctorId: "doctor",
      versions: [
        {
          ...application,
          version: 1,
          status: "approved",
          submittedAt: "2027-01-01T00:00:00Z",
        },
      ],
    });
    await store.put("directory", state);
    const input = leaveBatch({ start: "2027-04-07", end: "2027-04-07" });
    input.rows.push({ ...input.rows[0]!, application: { ...application, type: "L5" } });
    const prepared = await preview(input);
    expect(prepared.directIssues).toEqual(
      expect.arrayContaining([expect.objectContaining({ row: 2 })]),
    );
    db.hospitalRecord.upsert.mockClear();
    await expect(apply(prepared, "approved", "Coverage checked")).rejects.toMatchObject({
      status: 409,
    });
    expect(db.hospitalRecord.upsert).not.toHaveBeenCalled();
    expect((await store.read()).requests.map((r) => r.id)).toEqual(["existing"]);
  });

  it("does not carry a stale human review across a changed state revision", async () => {
    const { store, preview, apply } = await fixture();
    const prepared = await preview(leaveBatch());
    const state = await store.read();
    await store.save(state, "other-manager", "saveMonth", "synthetic update");
    await expect(apply(prepared, "pending")).rejects.toMatchObject({ status: 409 });
    expect((await store.read()).requests).toEqual([]);
  });

  it("rechecks the registration even if an old writer did not advance the revision", async () => {
    const { store, preview, apply } = await fixture();
    const prepared = await preview(leaveBatch());
    const state = await store.read();
    state.doctors[0]!.id = "replacement";
    await store.put("directory", state);
    await expect(apply(prepared, "pending")).rejects.toMatchObject({ status: 409 });
    expect((await store.read()).requests).toEqual([]);
  });

  it("requires the person's reason for warning overrides and saves it with each decision", async () => {
    const { state, store, preview, apply } = await fixture();
    state.settings = { ...state.settings, dailyJunior: 0 };
    await store.put("directory", state);
    const prepared = await preview(leaveBatch());
    expect(prepared.rows[0]!.warnings.length).toBeGreaterThan(0);
    await expect(apply(prepared, "approved")).rejects.toMatchObject({ status: 400 });
    expect((await store.read()).requests).toEqual([]);
    const reason = "Replacement coverage confirmed";
    await apply(prepared, "approved", reason);
    expect((await store.read()).requests[0]!.versions[0]).toMatchObject({
      status: "approved",
      reason,
      decisionWarnings: prepared.rows[0]!.warnings,
    });
  });

  it("keeps excluded months in the legacy-source warning because stored intervals switch them too", async () => {
    const { preview } = await fixture();
    const excludedDates = Array.from(
      { length: 30 },
      (_, index) => `2027-04-${String(index + 1).padStart(2, "0")}`,
    );
    const prepared = await preview(
      leaveBatch({ start: "2027-03-31", end: "2027-05-01", excludedDates }),
    );
    expect(prepared.legacyMonths).toEqual(["2027-03", "2027-04", "2027-05"]);
  });

  it("preserves supplementary reasons and records the batch decision for existing leave readers", async () => {
    const { state, store, preview, apply } = await fixture();
    state.requests.push({
      id: "prior",
      doctorId: "doctor",
      versions: [
        {
          ...application,
          start: "2027-04-07",
          end: "2027-04-07",
          version: 1,
          status: "pending",
          submittedAt: "2027-01-01T00:00:00Z",
        },
      ],
    });
    await store.put("directory", state);
    await saveLeaveReasons(store, [
      { requestId: "prior", version: 1, additionalReasons: ["Earlier context"] },
    ]);
    const tags = ["Additional context", "Second reason"];
    const input = leaveBatch({ additionalReasons: tags });
    const prepared = await preview(input);
    const receipt = await apply(prepared, "approved");
    const saved = await store.read();
    const requestId = receipt.requests[0]!.requestId;
    expect(saved.requests.find((r) => r.id === requestId)?.versions[0]).not.toHaveProperty(
      "additionalReasons",
    );
    const visible = await withReasons(store, saved.requests);
    expect(visible.find((r) => r.id === "prior")?.versions[0]?.additionalReasons).toEqual([
      "Earlier context",
    ]);
    expect(visible.find((r) => r.id === requestId)?.versions[0]?.additionalReasons).toEqual(tags);
    const audit = saved.history.at(-1)!;
    expect(audit).toMatchObject({ actor: "owner", action: "leaveBatch" });
    expect(JSON.parse(audit.detail)).toMatchObject({
      operationId: input.operationId,
      requests: [
        {
          id: requestId,
          doctorId: "doctor",
          version: 1,
          decision: "approved",
          reason: "",
          warnings: prepared.rows[0]!.warnings,
          rulesVersion: prepared.rulesVersion,
        },
      ],
    });
  });
  it("previews and persists the full supported batch instead of truncating its rows", async () => {
    const { store, state, preview, apply } = await fixture();
    const first = state.doctors[0]!;
    state.doctors = Array.from({ length: 200 }, (_, index) => ({
      ...first,
      id: `doctor-${index}`,
      corpId: `D${index}`,
      name: `Example Doctor ${index}`,
    }));
    await store.put("directory", state);
    const input = {
      operationId: randomUUID(),
      rows: state.doctors.map((doctor) => ({
        doctorId: doctor.id,
        corpId: doctor.corpId,
        application,
      })),
    };
    const prepared = await preview(input);
    expect(prepared.rows).toHaveLength(200);
    expect(prepared.rows.at(-1)?.doctorId).toBe("doctor-199");
    const receipt = await apply(prepared, "pending");
    expect(receipt.requests).toHaveLength(200);
    expect((await store.read()).requests.map((request) => request.doctorId)).toEqual(
      state.doctors.map((doctor) => doctor.id),
    );
  });
  it("does not accept caller-selected status or invalid dates as a structured batch", () => {
    const input = leaveBatch();
    expect(leaveBatchInputSchema.safeParse({ ...input, decision: "approved" }).success).toBe(false);
    expect(
      leaveBatchInputSchema.safeParse({
        ...input,
        rows: [{ ...input.rows[0]!, application: { ...application, status: "approved" } }],
      }).success,
    ).toBe(false);
    expect(
      leaveBatchInputSchema.safeParse(leaveBatch({ start: "2027-02-30", end: "2027-02-30" }))
        .success,
    ).toBe(false);
    expect(leaveBatchInputSchema.safeParse({ operationId: randomUUID(), rows: [] }).success).toBe(
      false,
    );
  });
});
