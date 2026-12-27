import { createHash } from "node:crypto";
import type { AdapterContext, ToolAsk } from "@rakazo/adapter-kit";
import { contactChatRequest } from "@rakazo/contracts";
import { inspectContactWorkbook } from "@rakazo/core/contact-workbook";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectorRegistry } from "../integrations/connector-registry.js";
import { ContactListConnector } from "./contact-connector.js";
import { doctorsForMonth, HospitalStore, initialState } from "./hospital-store.js";

vi.mock("@rakazo/core/contact-workbook", () => ({ inspectContactWorkbook: vi.fn() }));
const bytes = new Uint8Array([1, 2, 3]);
const upload = {
  id: "file1",
  name: "Doctors.xlsx",
  size: bytes.byteLength,
  storageKey: "private-key",
  hash: createHash("sha256").update(bytes).digest("hex"),
};

const file = {
  kind: "file",
  artifactId: "file1",
  name: "Doctors.xlsx",
  size: 123,
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const accept = { action: "accept", values: {} } as const;
const change = { changes: [{ corpId: "test", resetPassword: true }] };
async function setup() {
  const records = new Map<string, unknown>();
  let locked = false;
  const run = {
    threadId: "thread",
    sourceMessageId: "source",
    branchId: null,
    checkpointGeneration: 0,
    thread: { activeBranchId: null as string | null, checkpointGeneration: 0 },
  };
  const source = {
    id: "source",
    seq: 2,
    blocks: [{ kind: "text", text: "Please update the doctor list" }] as object[],
  };
  const db = {
    hospitalRecord: {
      findUnique: async ({ where }: { where: { spaceId_key: { key: string } } }) =>
        records.get(where.spaceId_key.key),
      upsert: async ({ create }: { create: { key: string } }) => records.set(create.key, create),
      deleteMany: async ({ where }: { where: { key: string } }) => records.delete(where.key),
    },
    spaceMember: {
      findUnique: vi.fn(async () => ({ member: { role: "member" }, organizationId: "org" })),
    },
    teamMemberControl: { findUnique: vi.fn(async () => ({ state: "active" })) },
    run: { findFirst: vi.fn(async () => run) },
    message: {
      findFirst: vi.fn(async () => source),
      findMany: vi.fn(async () => [source, { id: "old", blocks: [file] }]),
    },
    artifact: {
      findFirst: vi.fn(async (): Promise<typeof upload | null> => upload),
    },
    $executeRaw: async () => {
      locked = true;
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      try {
        return await fn(db);
      } finally {
        locked = false;
      }
    },
  };
  const prisma = db as unknown as PrismaClient;
  const context: AdapterContext = {
    operationId: "op",
    traceId: "trace",
    userId: "owner",
    spaceId: "space",
    runId: "run",
    botId: "bot",
    signal: new AbortController().signal,
  };
  const store = new HospitalStore(prisma, "space", "secret");
  const state = initialState();
  state.roles.owner = "manager";
  state.doctors.push({
    id: "d",
    name: "Doctor",
    corpId: "TEST",
    active: true,
    verified: true,
    aliases: [],
    position: "MO",
    specialty: "",
    employee: true,
    senior: false,
    email: "dr@example.org",
  });
  state.months["2027-01"] = {
    d: { team: "A", participation: "In", priority: "P", eligibleCall: "Yes" },
  };
  await store.put("app-installation", { active: true, generation: 3 });
  await store.put("directory", state);
  const artifacts = { get: vi.fn(async () => bytes) };
  const registry = new ConnectorRegistry([new ContactListConnector(prisma, "secret", artifacts)]);
  const discover = () => registry.discoverTools(context);
  const tools = await discover();
  const call = async (
    toolName: string,
    args: Record<string, unknown> = {},
    askPerson?: ToolAsk,
  ) => {
    const tool = tools.find((t) => t.route?.toolName === toolName)!;
    const events = [];
    for await (const ev of registry.execute(
      { tool: tool.name, route: tool.route, executionId: "execution", args },
      { ...context, askPerson },
    ))
      events.push(ev);
    return events[0];
  };
  return {
    tools,
    discover,
    call,
    run,
    source,
    store,
    state,
    db,
    records,
    artifacts,
    locked: () => locked,
  };
}

it("discovers tools without an account and limits regular reads to scheduling data", async () => {
  const { tools, call, db, state, store } = await setup();
  expect(tools.map((t) => t.name)).toEqual(
    [
      "list_doctors",
      "propose_contact_changes",
      "review_doctor_excel",
      "get_contact_email",
      "inspect_doctor_excel_headers",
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
      nextOffset: null,
    },
  });
  expect((await call("list_doctors", { email: true }))?.type).toBe("error");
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
  expect(await discover()).toHaveLength(5);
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
    data: { status: "declined" },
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
