import { randomUUID } from "node:crypto";
import type { ToolAsk } from "@rakazo/adapter-kit";
import { contactChatRequest } from "@rakazo/contracts";
import { inspectContactWorkbook } from "@rakazo/core/contact-workbook";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createApprovedEffectReplayQueue } from "../approvals/approval-effect.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { resolveToolRequest } from "../runs/tools/run-tool-request.js";
import { serializeToolResult } from "../runtime/pi/tools/pi-runtime-tools.js";
import {
  accept,
  bytes,
  change,
  file,
  reusedGuestContacts,
  setupContacts as setup,
  upload,
} from "./contact-connector.test-support.js";
import { directoryKey, registrationKey } from "./contact-months.js";
import { doctorsForMonth } from "./hospital-store.js";

vi.mock("@rakazo/core/contact-workbook", () => ({ inspectContactWorkbook: vi.fn() }));

it("discovers tools without an account and limits regular reads to scheduling data", async () => {
  const { tools, call, db, state, store } = await setup();
  expect(tools.map((t) => t.name)).toEqual(
    [
      "list_doctors",
      "propose_contact_changes",
      "review_doctor_excel",
      "get_contact_email",
      "inspect_doctor_excel_headers",
      "review_unchanged_contacts",
    ].map((n) => `mcp__contact_list__${n}`),
  );
  expect(db.run.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: "run",
        userId: "owner",
        spaceId: "space",
        botId: "bot",
        status: "running",
        thread: expect.objectContaining({ groupId: null, externalConversationId: null }),
      }),
    }),
  );
  state.doctors.push({ ...state.doctors[0]!, id: "hidden", corpId: "INACTIVE", active: false });
  await store.put("directory", state);
  expect(await call("list_doctors", { month: "2027-01" })).toEqual({
    type: "result",
    data: {
      scope: "directory_only",
      defaulted: 0,
      contacts: [
        {
          corpId: "TEST",
          aliases: [],
          position: "MO",
          name: "Doctor",
          team: "A",
          priority: "P",
          participation: "In",
          monthConfirmed: true,
          eligibleCall: "Yes",
        },
      ],
      month: "2027-01",
      pending: 0,
      nextOffset: null,
    },
  });
  expect((await call("list_doctors", { email: true }))?.type).toBe("error");
});

it("withholds scheduling participation while a missing doctor awaits manager review", async () => {
  const { store, call } = await setup();
  const month = "2027-01";
  const queue = { month, absent: ["d"], reviewed: [] };
  await store.put("contact-list-presence", queue);
  const pending = await call("list_doctors", { month });
  expect(pending).toMatchObject({
    type: "result",
    data: { contacts: [{ corpId: "TEST", missingReviewRequired: true, monthConfirmed: false }] },
  });
  expect(pending).not.toHaveProperty("data.contacts.0.participation");
  expect(await call("list_doctors", { month: "2027-02" })).toMatchObject({
    data: { contacts: [{ participation: "In", monthConfirmed: false }] },
  });
  await store.put("contact-list-presence", { ...queue, reviewed: ["d"] });
  expect(await call("list_doctors", { month })).toMatchObject({
    data: { contacts: [{ participation: "In", monthConfirmed: true }] },
  });
});

async function pagedDirectory() {
  const fixture = await setup();
  const { store, state } = fixture;
  for (let i = 1; i <= 50; i++)
    state.doctors.push({ ...state.doctors[0]!, id: String(i), corpId: `D${i}` });
  await store.put("directory", state);
  return fixture;
}

it("reports outstanding monthly reviews outside the current page or search", async () => {
  const { store, call } = await pagedDirectory();
  const month = "2027-01";
  await store.put("contact-list-presence", { month, absent: ["50"], reviewed: [] });
  expect(await call("list_doctors", { month })).toMatchObject({
    data: { nextOffset: 50, pending: 1, defaulted: 49 },
  });
  expect(await call("list_doctors", { month, corpId: "TEST" })).toMatchObject({
    data: { nextOffset: null, pending: 1, defaulted: 49, contacts: [{ corpId: "TEST" }] },
  });
});

it("distinguishes a directory default from confirmed participation and approved leave", async () => {
  const { store, state, call, tools } = await setup();
  expect(tools.find((t) => t.route?.toolName === "list_doctors")?.description).toContain(
    "Export All Supplement",
  );
  const month = "2027-02";
  state.requests.push({
    id: "leave",
    doctorId: "d",
    versions: [
      {
        version: 1,
        status: "approved",
        type: "L6",
        start: "2027-02-03",
        end: "2027-02-04",
        startHalf: "FULL",
        endHalf: "FULL",
        submittedAt: "2027-01-05T00:00:00Z",
        notes: "Private reason",
      },
    ],
  });
  await store.put("directory", state);
  const result = await call("list_doctors", { month });
  expect(result).toMatchObject({
    data: {
      scope: "directory_only",
      pending: 0,
      defaulted: 1,
      contacts: [{ participation: "In", monthConfirmed: false }],
    },
  });
  expect(JSON.stringify(result)).not.toMatch(/Private reason|2027-02-03/);
  await store.put("contact-list-presence", { month, absent: ["d"], reviewed: [] });
  expect(await call("list_doctors", { month })).toMatchObject({
    data: { pending: 1, defaulted: 0 },
  });
  expect(await call("list_doctors")).not.toHaveProperty("data.defaulted");
});

it("does not combine contact pages from different monthly rosters", async () => {
  const { store, state, call } = await pagedDirectory();
  const month = "2027-01";
  const first = await call("list_doctors", { month });
  if (first?.type !== "result") throw new Error("Missing first page");
  const { pageVersion, nextOffset: offset } = z
    .object({ pageVersion: z.string(), nextOffset: z.literal(50) })
    .parse(first.data);
  const next = () => call("list_doctors", { month, offset, pageVersion });
  expect(await call("list_doctors", { month, offset })).toMatchObject({
    data: { status: "page_version_required" },
  });
  expect(await call("list_doctors", { month: "2027-02", offset, pageVersion })).toMatchObject({
    data: { status: "directory_changed" },
  });
  state.revision++;
  await store.put("directory", state);
  expect(await next()).toMatchObject({
    data: { contacts: [{ corpId: "D50" }], nextOffset: null },
  });
  state.doctors[0]!.active = false;
  await store.put("directory", state);
  expect(await next()).toEqual({ type: "result", data: { status: "directory_changed" } });
});

it("keeps large contact pages intact through Rakazo's model-facing serializer", async () => {
  const { store, state, call } = await pagedDirectory();
  state.doctors.splice(40);
  for (const doctor of state.doctors) doctor.aliases = ["a".repeat(120), "b".repeat(120)];
  await store.put("directory", state);
  const month = "2027-01";
  const ids: string[] = [];
  let args: Record<string, unknown> = { month };
  for (let i = 0; i < state.doctors.length; i++) {
    const event = await call("list_doctors", args);
    if (event?.type !== "result") throw new Error("Contact page failed");
    const text = serializeToolResult(
      event.data,
      "current",
      "mcp__contact_list__list_doctors",
      args,
    );
    const page = z
      .object({
        contacts: z.array(z.object({ corpId: z.string() })).min(1),
        nextOffset: z.number().nullable(),
        pageVersion: z.string().optional(),
      })
      .parse(JSON.parse(text));
    ids.push(...page.contacts.map((d) => d.corpId));
    if (page.nextOffset === null) break;
    expect(page.nextOffset).toBe(ids.length);
    expect(page.pageVersion).toBeTruthy();
    args = { month, offset: page.nextOffset, pageVersion: page.pageVersion };
  }
  expect(ids).toEqual(state.doctors.map((d) => d.corpId));
});

it("retains the doctor's scheduling fields when their aliases alone exceed one page", async () => {
  const { store, state, call } = await setup();
  state.doctors[0]!.aliases = Array.from({ length: 60 }, (_, i) => String(i) + '"'.repeat(115));
  await store.put("directory", state);
  const event = await call("list_doctors", { month: "2027-01" });
  expect(event).toMatchObject({
    data: {
      contacts: [{ corpId: "TEST", aliasesOmitted: true, participation: "In", team: "A" }],
      nextOffset: null,
    },
  });
  expect(event).not.toHaveProperty("data.contacts.0.aliases");
});

it("keeps partial roster fields visible to the bot without confirming participation for legacy readers", async () => {
  const { store, state, call } = await setup();
  const month = "2027-02";
  const partial = { team: "A", priority: "0", eligibleCall: "", participation: "" } as const;
  state.months[month] = { d: partial };
  await store.save(state, "owner", "saveMonth", "");
  const directory = await store.get(
    "directory",
    z.object({ months: z.record(z.string(), z.record(z.string(), z.unknown())) }),
  );
  expect(directory?.months[month]).toEqual({});
  expect(await call("list_doctors", { month })).toMatchObject({
    type: "result",
    data: {
      contacts: [{ corpId: "TEST", ...partial, participation: "In", monthConfirmed: false }],
    },
  });
  expect(await call("list_doctors", { month: "2027-03" })).toMatchObject({
    data: { contacts: [{ corpId: "TEST", participation: "In", monthConfirmed: false }] },
  });
  expect((await store.read()).months[month]?.d).toEqual(partial);

  // An older writer cannot see the previous priority while selecting Out1 and changing team.
  state.months[month] = { d: { team: "B", priority: "", eligibleCall: "", participation: "Out1" } };
  await store.put("directory", state);
  const refreshed = await store.read();
  expect(refreshed.months[month]?.d).toEqual({ ...partial, team: "B", participation: "Out1" });
  expect(await call("list_doctors", { month })).toMatchObject({
    data: { contacts: [{ corpId: "TEST", participation: "Out1", monthConfirmed: true }] },
  });
  refreshed.months[month]!.d!.priority = "";
  await store.save(refreshed, "owner", "saveMonth", "");
  expect((await store.read()).months[month]?.d?.priority).toBe("");
});

it("never attaches stale roster fields to a replacement profile after a legacy merge", async () => {
  const { store, state } = await setup();
  const month = "2027-02";
  state.months[month] = { d: { team: "A", priority: "", eligibleCall: "", participation: "" } };
  await store.save(state, "owner", "saveMonth", "");
  state.doctors[0]!.id = "replacement";
  state.months = {};
  await store.put("directory", state);
  expect((await store.read()).months).toEqual({});
});

it("rechecks membership, manager role, active branch, and installation generation on calls", async () => {
  const { call, store, discover, run, state, db } = await setup();
  state.roles.owner = "none";
  await store.put("directory", state);
  expect(await discover()).toEqual([]);
  expect((await call("list_doctors"))?.type).toBe("error");
  db.spaceMember.findUnique.mockResolvedValue({ member: { role: "admin" }, organizationId: "org" });
  expect(await discover()).toHaveLength(6);
  db.teamMemberControl.findUnique.mockResolvedValueOnce({ state: "suspended" });
  expect((await call("list_doctors"))?.type).toBe("error");
  run.thread.activeBranchId = "new";
  expect(await discover()).toEqual([]);
  run.thread.activeBranchId = null;
  await store.put("app-installation", { active: false, generation: 3 });
  expect(await discover()).toEqual([]);
  await store.put("app-installation", { active: true, generation: 4 });
  expect((await call("list_doctors"))?.type).toBe("error");
});

it("selects a previous owner upload in this branch and leaves an unspecified month blank", async () => {
  const { call, source, db, store, locked, records, discover } = await setup();
  const ask = vi.fn<ToolAsk>(async (question) => {
    expect(locked()).toBe(false);
    const review = question.contactReview!;
    expect(review).toMatchObject({ artifactId: file.artifactId, fileName: file.name });
    expect(review.month).toBeUndefined();
    expect(await store.get(`contact-chat:${review.requestId}`, contactChatRequest)).toEqual({
      owner: "owner",
      generation: 3,
      runId: "run",
      revision: 0,
      artifactId: file.artifactId,
      fileName: file.name,
    });
    return { action: "cancel" };
  });
  expect(await call("review_doctor_excel", {}, ask)).toEqual({
    type: "result",
    data: { status: "unconfirmed" },
  });
  expect(db.message.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        threadId: "thread",
        authorUserId: "owner",
        branchId: null,
        role: "user",
        seq: { lte: 2 },
      },
    }),
  );
  expect(db.artifact.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        runId: null,
        userId: "owner",
        spaceId: "space",
        botId: "bot",
        branchId: null,
        checkpointHidden: false,
        standalone: false,
      }),
    }),
  );
  expect([...records.keys()].some((key) => key.startsWith("contact-chat:"))).toBe(false);
  source.blocks = [file];
  expect(await discover()).toEqual([]);
  source.blocks.push({ kind: "text", text: "Review" }, { ...file, artifactId: "file2" });
  expect((await call("review_doctor_excel", {}, ask))?.type).toBe("error");
  db.artifact.findFirst.mockResolvedValueOnce(null);
  expect((await call("review_doctor_excel", { artifactId: "file1" }, ask))?.type).toBe("error");
  expect(ask).toHaveBeenCalledTimes(1);
});

it("never guesses an older workbook when the newest attachment cannot be imported", async () => {
  const { call, source, artifacts } = await setup();
  const ask = vi.fn<ToolAsk>(async () => ({ action: "decline" }));
  source.blocks.push({
    ...file,
    artifactId: "new",
    name: "April.xls",
    mimeType: "application/vnd.ms-excel",
  });
  expect((await call("review_doctor_excel", {}, ask))?.type).toBe("error");
  expect((await call("inspect_doctor_excel_headers", {}, ask))?.type).toBe("error");
  expect(artifacts.get).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
  await call("review_doctor_excel", { fileName: file.name }, ask);
  expect(ask.mock.calls[0]?.[0].contactReview?.artifactId).toBe(file.artifactId);
});

it("passes explicit layout suggestions straight to the review card without inspecting headers", async () => {
  const { call, artifacts } = await setup();
  const layout = { sheet: "Doctors", headerRow: 5, columns: { name: "B", corpId: "Custom code" } };
  const ask = vi.fn<ToolAsk>(async () => ({ action: "decline" }));
  await call("review_doctor_excel", { layout }, ask);
  expect(ask.mock.calls[0]?.[0].contactReview).toMatchObject({
    layout,
    artifactId: file.artifactId,
  });
  expect(artifacts.get).not.toHaveBeenCalled();
});

const detected = {
  sheet: "Doctors",
  headerRow: 2,
  columns: [
    { letter: "A", label: "Name" },
    { letter: "B", label: "CMS Code" },
    { letter: "C", label: "Local alias" },
  ],
  mapping: { name: "A", corpId: "B" },
};
const inspection = {
  ...detected,
  standard: false,
  ambiguous: [],
  sheets: ["Doctors", "Private"],
  rows: [["Private", "P12345"]],
};
const inspect = "inspect_doctor_excel_headers";
it("shares one automatically detected header only after consent and rechecking file access", async () => {
  const { call, db, locked, artifacts } = await setup();
  vi.mocked(inspectContactWorkbook).mockReturnValue(inspection);
  const decline = vi.fn<ToolAsk>(async () => ({ action: "decline" }));
  expect(await call(inspect, { sheet: "Doctors" }, decline)).toEqual({
    type: "result",
    data: { status: "declined" },
  });
  expect(artifacts.get).toHaveBeenCalledWith(
    upload.storageKey,
    expect.objectContaining({ userId: "owner", botId: "bot", spaceId: "space" }),
  );
  expect(inspectContactWorkbook).toHaveBeenCalledWith(
    bytes,
    { sheet: "Doctors" },
    expect.objectContaining({ parseFromString: expect.any(Function) }),
  );
  expect(decline.mock.calls[0]?.[0].message).toContain("row 2");
  expect(JSON.stringify(decline.mock.calls)).not.toMatch(/Private|Local alias|CMS Code/);
  expect(
    await call(inspect, {}, async () => {
      expect(locked()).toBe(false);
      return accept;
    }),
  ).toEqual({
    type: "result",
    data: { headerRow: 2, columns: ["A", "B", "C"], mapping: detected.mapping },
  });
  expect(
    (
      await call(inspect, {}, async () => {
        db.artifact.findFirst.mockResolvedValueOnce(null);
        return accept;
      })
    )?.type,
  ).toBe("error");
  expect(
    (
      await call(inspect, {}, async () => {
        db.teamMemberControl.findUnique.mockResolvedValueOnce({ state: "suspended" });
        return accept;
      })
    )?.type,
  ).toBe("error");
});

it("rejects arbitrary rows and skips ambiguous, risky or weakly matched headers", async () => {
  const { call, artifacts } = await setup();
  const ask = vi.fn<ToolAsk>(async () => accept);
  expect((await call(inspect, { headerRow: 9 }, ask))?.type).toBe("error");
  expect((await call(inspect))?.type).toBe("error");
  expect(artifacts.get).not.toHaveBeenCalled();
  for (const candidate of [
    { ...inspection, headerRow: 0 },
    { ...inspection, mapping: { name: "A" } },
    { ...inspection, columns: [...inspection.columns, { letter: "D", label: "Local Alias" }] },
    { ...inspection, columns: [...inspection.columns, { letter: "D", label: "Tel 1234 5678" }] },
    { ...inspection, ambiguous: ["corpId" as const] },
    { ...inspection, columns: [...inspection.columns, { letter: "D", label: "dr@example.org" }] },
    { ...inspection, columns: Array(33).fill(inspection.columns[0]) },
  ]) {
    vi.mocked(inspectContactWorkbook).mockReturnValueOnce(candidate);
    expect(await call(inspect, {}, ask)).toEqual({
      type: "result",
      data: { status: "select_columns_in_review" },
    });
  }
  expect(ask).not.toHaveBeenCalled();
});

it("can ask to repeat membership but cannot select accounts or read credentials", async () => {
  const { call, store } = await setup();
  const tool = "review_unchanged_contacts";
  const ask = vi.fn<ToolAsk>(async (question) => {
    const { requestId } = question.contactReview!;
    const request = await store.get(`contact-chat:${requestId}`, contactChatRequest);
    expect(request).toMatchObject({
      month: "2027-02",
      repeatPrevious: true,
      reviewBasis: confirmed.version,
    });
    expect(JSON.stringify(question)).not.toContain(confirmed.version);
    await store.put(`contact-receipt:${requestId}`, {
      updated: 0,
      pending: 1,
      monthRecorded: true,
      accountsCreated: 0,
      deactivated: 1,
      issued: ["secret"],
    });
    return accept;
  });
  for (const args of [{}, { month: "2027-13" }, { month: "2027-02", deactivate: ["one"] }])
    expect((await call(tool, args, ask))?.type).toBe("error");
  const unavailable = {
    type: "result",
    data: { status: "complete_workbook_required", month: "2027-02" },
  };
  expect(await call(tool, { month: "2027-02" }, ask)).toEqual(unavailable);
  const confirmed = {
    generation: 3,
    version: randomUUID(),
    directory: directoryKey(await store.read()),
    codes: ["TEST"],
    months: [{ month: "2027-01", absent: [] }],
  };
  await store.put("contact-list-months", { ...confirmed, generation: 2 });
  expect(await call(tool, { month: "2027-02" }, ask)).toEqual(unavailable);
  await store.put("contact-list-months", { ...confirmed, directory: "outdated" });
  expect(await call(tool, { month: "2027-02" }, ask)).toEqual(unavailable);
  expect(ask).not.toHaveBeenCalled();
  await store.put("contact-list-months", confirmed);
  expect(await call(tool, { month: "2027-02" }, ask)).toEqual({
    type: "result",
    data: {
      status: "applied",
      updated: 0,
      pending: 1,
      monthRecorded: true,
      accountsCreated: 0,
      deactivated: 1,
    },
  });
});

it("binds a Rakazo tool approval to the discovered installation, including on resume", async () => {
  const { tools, store, discover } = await setup();
  const name = tools.find((t) => t.route?.toolName === "list_doctors")!.name;
  const resolve = (offered: typeof tools, approved?: unknown) =>
    resolveToolRequest(
      {
        deps: {},
        tools: {
          connector: new Map(offered.map((t) => [t.name, t])),
          approvedReplays: createApprovedEffectReplayQueue(
            approved ? [{ kind: name, request: approved, idempotencyKey: "reviewed" }] : [],
          ),
        },
      } as unknown as RunContext,
      name,
      { month: "2027-02" },
      "test",
    );
  const first = await resolve(tools);
  if ("error" in first) throw new Error(first.error);
  const approved = JSON.parse(JSON.stringify(first.effectRequest));
  expect(await resolve(tools, approved)).toMatchObject({
    approvedEffectKey: "reviewed",
    args: { month: "2027-02" },
  });
  await store.put("app-installation", { active: true, generation: 4 });
  expect(await resolve(await discover(), approved)).toMatchObject({
    error: expect.stringMatching(/different connector resource/i),
  });
});

it("does not mistake a cancelled wait for a manager decline or lose a committed review", async () => {
  const { call, store } = await setup();
  const cancel: ToolAsk = async () => ({ action: "cancel" });
  expect(await call("get_contact_email", { corpId: "TEST" }, cancel)).toEqual({
    type: "result",
    data: { status: "cancelled" },
  });
  expect(await call("review_doctor_excel", {}, cancel)).toEqual({
    type: "result",
    data: { status: "unconfirmed" },
  });
  const confirmed = {
    updated: 1,
    pending: 2,
    month: "2027-03",
    monthRecorded: true,
    accountsCreated: 1,
    deactivated: 0,
  };
  expect(
    await call("review_doctor_excel", { month: "2027-02" }, async (q) => {
      await store.put(`contact-receipt:${q.contactReview!.requestId}`, {
        ...confirmed,
        password: "never-return-this",
      });
      return { action: "cancel" };
    }),
  ).toEqual({ type: "result", data: { status: "applied", ...confirmed } });
});

it("recovers a committed review when the question event stream fails after the save", async () => {
  const { call, store, records } = await setup();
  const saved = { month: "2027-02", updated: 1, pending: 0 };
  const ask = vi.fn<ToolAsk>(async (q) => {
    await store.put(`contact-receipt:${q.contactReview!.requestId}`, {
      ...saved,
      issued: ["private"],
    });
    throw new Error("Question stream interrupted");
  });
  expect(await call("review_doctor_excel", {}, ask)).toEqual({
    type: "result",
    data: { status: "applied", ...saved },
  });
  expect(ask).toHaveBeenCalledTimes(1);
  expect([...records.keys()].some((k) => k.startsWith("contact-chat:"))).toBe(false);
});

it("reports an interrupted wait without a receipt as unconfirmed and closes the request", async () => {
  const { call, records } = await setup();
  expect(
    await call("propose_contact_changes", change, async () => {
      throw new Error("Question stream interrupted");
    }),
  ).toEqual({ type: "result", data: { status: "unconfirmed" } });
  expect([...records.keys()].some((k) => k.startsWith("contact-chat:"))).toBe(false);
});

it("requires a valid proposal and uses only the native card's receipt to report completion", async () => {
  const { call, store, locked } = await setup();
  const ask = vi.fn<ToolAsk>(async (question) => {
    expect(locked()).toBe(false);
    const { requestId } = question.contactReview!;
    const request = await store.get(`contact-chat:${requestId}`, contactChatRequest);
    expect(request?.changes).toEqual([{ corpId: "TEST", resetPassword: true }]);
    await store.put(`contact-receipt:${requestId}`, { updated: 1, pending: 0, password: "secret" });
    return accept;
  });
  for (const changes of [
    [{ corpId: "TEST", team: "A" }],
    [{ corpId: "TEST" }],
    [...change.changes, ...change.changes],
    [{ corpId: "TEST", password: "forbidden" }],
  ]) {
    expect((await call("propose_contact_changes", { changes }, ask))?.type).toBe("error");
  }
  expect(ask).not.toHaveBeenCalled();
  expect((await call("propose_contact_changes", change))?.type).toBe("error");
  expect(await call("propose_contact_changes", change, async () => accept)).toEqual({
    type: "result",
    data: { status: "unconfirmed" },
  });
  expect(await call("propose_contact_changes", change, ask)).toEqual({
    type: "result",
    data: { status: "applied", updated: 1, pending: 0 },
  });
});

it("binds a chat edit to the Guest registration, not just a reused Corp ID", async () => {
  const { call, store, state } = await setup();
  const doctor = state.doctors[0]!;
  doctor.rotating = true;
  await store.put("directory", state);
  const changes = [{ corpId: doctor.corpId, team: "B" }];
  const original = registrationKey(state, changes);
  const result = await call(
    "propose_contact_changes",
    { month: "2027-01", changes },
    async (question) => {
      const key = `contact-chat:${question.contactReview!.requestId}`;
      expect((await store.get(key, contactChatRequest))?.reviewBasis).toBe(original);
      expect(JSON.stringify(question)).not.toContain(original);
      return { action: "decline" };
    },
  );
  expect(result).toEqual({ type: "result", data: { status: "declined" } });
  state.doctors[0] = { ...doctor, id: "replacement" };
  expect(registrationKey(state, changes)).not.toBe(original);
});

it("does not turn a historical Guest lookup or edit into an action on a new registration", async () => {
  const { call } = await reusedGuestContacts();
  const ask = vi.fn<ToolAsk>(async () => accept);
  const month = "2020-02";
  const corpId = "TEST";
  const listed = await call("list_doctors", { month, corpId });
  expect(listed).toMatchObject({
    data: { contacts: [{ corpId, name: "Former Guest", archivedGuest: true }] },
  });
  expect(JSON.stringify(listed)).not.toContain("@example.org");
  for (const [name, args] of [
    ["get_contact_email", { corpId }],
    ["propose_contact_changes", change],
  ] as const) {
    expect(await call(name, args, ask)).toEqual({
      type: "result",
      data: { status: "month_required" },
    });
    expect(await call(name, { ...args, month }, ask)).toEqual({
      type: "result",
      data: { status: "archived_guest", month },
    });
  }
  expect(ask).not.toHaveBeenCalled();
  expect(await call("get_contact_email", { corpId, month: "2027-01" }, ask)).toMatchObject({
    data: { corpId, email: "dr@example.org" },
  });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0]![0].message).toContain("2027-01");
});

it("requires fresh consent for each private lookup and refuses stale authorization", async () => {
  const { call, store, state, locked } = await setup();
  await store.put("doctor-account:d", {
    login: { credential: { kind: "personal", digest: "secret", salt: "secret" } },
  });
  const lookup = (ask?: ToolAsk) => call("get_contact_email", { corpId: "test" }, ask);
  expect((await lookup())?.type).toBe("error");
  expect(await lookup(async () => ({ action: "decline" }))).toEqual({
    type: "result",
    data: { status: "declined" },
  });
  expect(
    await lookup(async (q) => {
      expect(locked()).toBe(false);
      expect(q.message).toContain("TEST");
      return accept;
    }),
  ).toEqual({
    type: "result",
    data: { corpId: "TEST", email: "dr@example.org", signIn: "personal" },
  });
  expect(
    (
      await lookup(async () => {
        state.revision++;
        await store.put("directory", state);
        return accept;
      })
    )?.type,
  ).toBe("error");
});

it("archives all Guest enrolment paths at three calendar months without losing old identities or leave", async () => {
  const { store, state } = await setup();
  const enrolled = "2027-01-31T12:00:00.000Z";
  const profile = state.doctors[0]!;
  for (const id of ["self", "manual", "excel", "recent"]) {
    const doctor = { ...profile, id, corpId: id.toUpperCase(), rotating: true, email: "" };
    state.doctors.push(doctor);
    state.history.push({
      actor: "manager",
      at: enrolled,
      action:
        id === "manual" ? "saveDoctor" : id === "excel" ? "confirmContacts" : "guestRegistration",
      detail:
        id === "manual"
          ? JSON.stringify({ doctorId: id, before: null, after: doctor })
          : id === "excel"
            ? JSON.stringify({ history: [{ doctorId: id, created: true, rotating: true }] })
            : id,
    });
  }
  state.requests.push({
    id: "leave",
    doctorId: "recent",
    versions: [
      {
        version: 1,
        type: "L6",
        start: "2027-03-10",
        end: "2027-03-10",
        startHalf: "FULL",
        endHalf: "FULL",
        status: "approved",
        notes: "",
        submittedAt: "2027-03-01T12:00:00.000Z",
      },
    ],
  });
  state.months["2027-03"] = {
    recent: { team: "A", eligibleCall: "", priority: "", participation: "In" },
  };
  await store.put("directory", state);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2027-04-30T11:59:59Z"));
    expect((await store.read()).doctors).toHaveLength(5);
    vi.setSystemTime(new Date("2027-04-30T12:00:00Z"));
    const april = await store.read();
    expect(april.doctors.map((d) => d.id)).toEqual(["d", "recent"]);
    expect(doctorsForMonth(april, "2027-03")).toHaveLength(5);
    april.settings = { ...april.settings, deadlineDay: 15 };
    await store.save(april, "owner", "settings", "");
    vi.setSystemTime(new Date("2027-06-01T12:00:00Z"));
    const june = await store.read();
    expect(june.settings.deadlineDay).toBe(15);
    expect(june.doctors.map((d) => d.id)).toEqual(["d"]);
    expect(doctorsForMonth(june, "2027-05").map((d) => d.id)).toEqual(["d", "recent"]);
    expect(june.requests).toEqual(state.requests);
    expect(june.months["2027-03"]).toEqual(state.months["2027-03"]);
    june.doctors.push({
      ...profile,
      id: "return",
      corpId: "RECENT",
      rotating: true,
      verified: false,
      email: "",
    });
    await store.save(june, "guest", "guestRegistration", "return");
    const again = await store.read();
    expect(doctorsForMonth(again, "2027-05").map((d) => d.id)).toEqual(["d", "recent"]);
    expect(again.doctors.map((d) => d.id)).toEqual(["d", "return"]);
    expect(again.requests[0]?.doctorId).toBe("recent");
    delete again.settings.deadlineDay;
    await store.save(again, "owner", "settings", "");
    expect((await store.read()).settings.deadlineDay).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
