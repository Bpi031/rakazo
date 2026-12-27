import { createHash } from "node:crypto";
import type {
  HospitalDoctor,
  HospitalInput,
  HospitalResult,
  HospitalWardView,
} from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { HospitalRights } from "./hospital-directory.js";
import { plannedLeave } from "./hospital-planned.js";
import type { HospitalStore } from "./hospital-store.js";
import { initialState } from "./hospital-store.js";
import { wardAction, wardDoctors } from "./hospital-ward.js";

const month = "2027-02";
const person: HospitalDoctor = {
  id: "person",
  corpId: "D1",
  name: "Alex Example",
  aliases: [],
  email: "",
  position: "CON",
  specialty: "Medicine",
  senior: true,
  employee: true,
  verified: true,
  active: true,
};
const entry = {
  start: "2027-02-09",
  end: "2027-02-09",
  startHalf: "AM" as const,
  endHalf: "AM" as const,
  type: "L6",
  notes: "",
  version: 1,
  status: "approved" as const,
  submittedAt: "2026-12-01T00:00:00Z",
};
const rights = { canPublish: true, canDownload: true } as HospitalRights;
const encoded = (value: string) =>
  Buffer.from(`PK\x03\x04xl/workbook.xml ${value}`).toString("base64");
const fileHash = (value: string) =>
  createHash("sha256").update(Buffer.from(value, "base64")).digest("hex");

function fixture(name = "Secretary Example") {
  const state = initialState();
  state.doctors = [{ ...person }];
  const records = new Map<string, unknown>();
  const store = {
    tx: { user: { findUnique: async () => ({ name }) } },
    get: async <T>(key: string, format: z.ZodType<T>) =>
      records.has(key) ? format.parse(records.get(key)) : null,
    put: async (key: string, value: unknown) => {
      records.set(key, structuredClone(value));
    },
    save: async () => {
      state.revision += 1;
    },
  } as unknown as HospitalStore;
  const publish = async (
    name: string,
    acknowledge = true,
    unlocatedDoctors: string[] = [],
    overrides: Partial<HospitalInput<"publish">> = {},
  ) =>
    wardAction(store, state, "secretary", rights, "publish", {
      month,
      revision: state.revision,
      publicationToken: (await view()).publicationToken,
      reviewedFiles: {
        workbookHash: fileHash(encoded(`ward ${name}`)),
        contactsHash: fileHash(encoded(`contacts ${name}`)),
      },
      filename: `${name}.xlsx`,
      workbook: encoded(`ward ${name}`),
      contacts: encoded(`contacts ${name}`),
      acknowledgedUnconfirmed: acknowledge ? [person.corpId] : [],
      unlocatedDoctors,
      ...overrides,
    });
  const view = async () =>
    (await wardAction(store, state, "manager", rights, "ward", { month })) as HospitalWardView;
  const download = async (batchId: string, archive = false) =>
    (await wardAction(store, state, "manager", rights, "download", {
      month,
      batchId,
      archive,
    })) as HospitalResult<"download">;
  return { state, records, store, publish, view, download };
}

describe("ward publication batches", () => {
  it("keeps historical downloads but pauses live handoffs during a missing-doctor review", async () => {
    const { state, records, publish, view, download } = fixture();
    state.months[month] = {
      [person.id]: { team: "A", priority: "1", eligibleCall: "Yes", participation: "In" },
    };
    await publish("A");
    const original = await view();
    const batchId = original.handoff!.batchId;
    const queue = { month, absent: [person.id], reviewed: [] };
    records.set("contact-list-presence", queue);
    const held = await view();
    expect(held.handoff?.stale).toBe(true);
    expect(held.publicationToken).not.toBe(original.publicationToken);
    await expect(download(batchId)).rejects.toThrow(/missing/i);
    await expect(download(batchId, true)).resolves.toMatchObject({ archived: true });
    await expect(publish("B")).rejects.toThrow(/missing/i);
    records.set("contact-list-presence", { ...queue, reviewed: [person.id] });
    await expect(download(batchId)).resolves.toMatchObject({ archived: false });
  });

  it("does not advertise an account identifier as a publisher name", async () => {
    const { publish, view } = fixture("223b334f-5404-497b-8d49-0aefa7bded90");
    await publish("A");
    const result = await view();
    expect(result.handoff?.publisher).toBe("A secretary");
    expect(result.history?.[0]?.publisher).toBe("A secretary");
  });
  it("rejects an old reviewed baseline even when automatic refresh supplies the latest revision", async () => {
    const { state, publish, view } = fixture();
    const oldReview = await view();
    await publish("newer layout");
    const current = await view();
    await expect(
      publish("old layout", true, [], {
        revision: current.revision,
        publicationToken: oldReview.publicationToken,
      }),
    ).rejects.toThrow(/reviewed inputs changed/);
    expect((await view()).history).toHaveLength(1);
    expect((await view()).handoff?.batchId).toBe(current.handoff?.batchId);
    state.months[month] = {
      [person.id]: { team: "", priority: "", eligibleCall: "", participation: "Out1" },
    };
    state.revision++;
    await expect(
      publish("old acknowledgement", true, [], { publicationToken: current.publicationToken }),
    ).rejects.toThrow(/reviewed inputs changed/);
  });
  it("binds the actual published pair to the file hashes captured during review", async () => {
    const { publish, view } = fixture();
    await expect(
      publish("A", true, [], { contacts: encoded("different contents") }),
    ).rejects.toThrow(/files changed after review/);
    expect((await view()).history).toHaveLength(0);
    await publish("A");
    expect((await view()).handoff?.publisher).toBe("Secretary Example");
  });
  it("pins both downloads to the viewed batch and preserves its input and file snapshots", async () => {
    const { state, records, publish, view, download } = fixture();
    await publish("A");
    const a = (await view()).handoff!;
    const first = await download(a.batchId);
    expect(first.filename).toContain(a.batchId.slice(0, 8));
    expect(first.contactsFilename).toContain(a.batchId.slice(0, 8));
    await publish("B");
    const b = (await view()).handoff!;
    expect(b.batchId).not.toBe(a.batchId);
    await expect(download(a.batchId)).rejects.toThrow(/changed/);
    expect((await download(b.batchId)).contacts).toBe(encoded("contacts B"));
    state.doctors[0]!.active = false;
    expect(wardDoctors(state, month)).toEqual([]);
    const archived = await download(a.batchId, true);
    expect(archived).toMatchObject({
      workbook: first.workbook,
      contacts: first.contacts,
      archived: true,
    });
    expect(archived.filename).toMatch(/^Historical - /);
    expect(records.get(`ward-batch:${month}:${a.batchId}`)).toMatchObject({
      doctors: [{ corpId: "D1", name: "Alex Example", participation: "In", monthConfirmed: false }],
      author: "secretary",
    });
    expect((await view()).history).toHaveLength(2);
  });

  it("keeps leave out of the review, publication digest and new handoff snapshots", async () => {
    const { state, records, publish, view, download } = fixture();
    const baseline = await view();
    expect(baseline).not.toHaveProperty("leaveSource");
    expect(baseline.doctors[0]).not.toHaveProperty("leave");
    state.requests.push({ id: "leave", doctorId: person.id, versions: [{ ...entry }] });
    state.revision++;
    await publish("A", true, [], {
      revision: baseline.revision,
      publicationToken: baseline.publicationToken,
    });
    const id = (await view()).handoff!.batchId;
    const saved = records.get(`ward-batch:${month}:${id}`) as {
      doctors: Record<string, unknown>[];
    };
    expect(saved.doctors[0]).not.toHaveProperty("leave");
    state.requests[0]!.versions.push({
      ...entry,
      version: 2,
      status: "pending",
      startHalf: "PM",
      endHalf: "PM",
    });
    await expect(download(id)).resolves.toMatchObject({ batchId: id });
    state.requests[0]!.versions[1]!.status = "approved";
    state.revision++;
    await expect(download(id)).resolves.toMatchObject({ batchId: id });
    expect((await view()).handoff?.stale).toBe(false);
    // Historical snapshots had an extra field. They must remain downloadable.
    saved.doctors[0]!.leave = [{ date: entry.start, part: "AM" }];
    await expect(download(id, true)).resolves.toMatchObject({ archived: true });
    state.doctors[0]!.aliases = ["A Example", "Alex E"];
    const changed = await view();
    expect(changed.doctors[0]).toMatchObject({
      corpId: person.corpId,
      name: person.name,
      aliases: ["A Example", "Alex E"],
    });
    expect(changed.handoff?.stale).toBe(true);
  });

  it("requires explicit confirmation of default monthly settings and missing workbook locations", async () => {
    const { state, publish, records } = fixture();
    await expect(publish("A", false)).rejects.toThrow(/participation/);
    expect(records.size).toBe(0);
    state.months[month] = {
      [person.id]: { team: "A", priority: "1", eligibleCall: "Yes", participation: "In" },
    };
    await expect(publish("B", false, [person.corpId])).rejects.toThrow(/participation/);
    await expect(publish("C", true, [person.corpId])).resolves.toMatchObject({
      ok: true,
      batchId: expect.any(String),
      revision: expect.any(Number),
    });
  });

  it("keeps participation unconfirmed when only the team has been saved", async () => {
    const { state, publish, view } = fixture();
    expect((await view()).doctors[0]).toMatchObject({ participation: "", monthConfirmed: false });
    const row = { team: "A", priority: "", eligibleCall: "", participation: "" } as const;
    state.months[month] = { [person.id]: row };
    expect((await view()).doctors[0]).toMatchObject({ ...row, monthConfirmed: false });
    await expect(publish("partial", false)).rejects.toThrow(/participation/);
    state.months[month][person.id] = { ...row, participation: "In" };
    await expect(publish("confirmed", false)).resolves.toMatchObject({ ok: true });
  });

  it("rejects altered stored files and safely expires a legacy handoff without a batch", async () => {
    const { records, publish, view, download } = fixture();
    records.set(`published:${month}`, {
      filename: "legacy.xlsx",
      updatedAt: "2026-12-01",
      digest: "old",
      author: "secretary",
    });
    expect(await view()).toMatchObject({ handoff: null, legacyHandoff: true });
    await expect(download("legacy")).rejects.toThrow(/changed/);
    await publish("A");
    const id = (await view()).handoff!.batchId;
    const saved = records.get(`ward-batch:${month}:${id}`) as Record<string, unknown>;
    records.set(`ward-batch:${month}:${id}`, { ...saved, contacts: encoded("wrong") });
    await expect(download(id)).rejects.toThrow(/integrity/);
  });
});

describe("monthly official leave source", () => {
  it("honours a workspace cutover even in months with no applications", () => {
    const { state } = fixture();
    state.settings = { ...state.settings, wardLeaveFrom: "2027-03" };
    expect(plannedLeave(state, person.id, "2027-02")).toBeNull();
    expect(plannedLeave(state, person.id, "2027-03")).toEqual([]);
    expect(plannedLeave(state, person.id, "2027-04")).toEqual([]);
  });
  it("uses Excel only before this month has any leave request and treats pending or rejected requests as zero approval", () => {
    const { state } = fixture();
    expect(plannedLeave(state, person.id, month)).toBeNull();
    state.requests.push({
      id: "leave",
      doctorId: "another-person",
      versions: [{ ...entry, status: "pending" }],
    });
    expect(plannedLeave(state, person.id, month)).toEqual([]);
    state.requests[0]!.versions[0]!.status = "declined";
    expect(plannedLeave(state, person.id, month)).toEqual([]);
    expect(plannedLeave(state, person.id, "2027-03")).toBeNull();
  });
});
