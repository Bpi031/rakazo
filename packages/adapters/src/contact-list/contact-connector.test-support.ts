import { createHash } from "node:crypto";
import type { AdapterContext, ToolAsk } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { vi } from "vitest";
import { ConnectorRegistry } from "../integrations/connector-registry.js";
import { ContactListConnector } from "./contact-connector.js";
import { HospitalStore, initialState } from "./hospital-store.js";

export const bytes = new Uint8Array([1, 2, 3]);
export const upload = {
  id: "file1",
  name: "Doctors.xlsx",
  size: bytes.byteLength,
  storageKey: "private-key",
  hash: createHash("sha256").update(bytes).digest("hex"),
};

export const file = {
  kind: "file",
  artifactId: "file1",
  name: "Doctors.xlsx",
  size: 123,
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
export const accept = { action: "accept", values: {} } as const;
export const change = { changes: [{ corpId: "test", resetPassword: true }] };
export async function setupContacts() {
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

export async function reusedGuestContacts() {
  const fixture = await setupContacts();
  const { state, store } = fixture;
  state.doctors.push({
    ...state.doctors[0]!,
    id: "former",
    name: "Former Guest",
    email: "former@example.org",
    rotating: true,
  });
  state.history.push({
    action: "guestRegistration",
    actor: "guest",
    detail: "former",
    at: "2020-01-01T00:00:00Z",
  });
  await store.put("directory", state);
  return fixture;
}

// The fixtures use the real registry and in-process MCP server. Only storage
// and the manager's confirmation are simulated here.
export const contactScenarios = [
  "review",
  "archived",
  "correction",
  "partial",
  "directory",
] as const;
export async function contactToolFixture(scenario: (typeof contactScenarios)[number]) {
  const archived = scenario === "archived";
  const directory = scenario === "directory";
  const { tools, store, call } = await (archived ? reusedGuestContacts() : setupContacts());
  const toolName = archived
    ? "get_contact_email"
    : directory
      ? "list_doctors"
      : "review_doctor_excel";
  const tool = tools.find((t) => t.route?.toolName === toolName)!;
  const receipts = {
    correction: {
      month: "2027-01",
      updated: 0,
      pending: 0,
      absencesCleared: 1,
      monthRecorded: false,
    },
    review: {
      month: "2027-03",
      updated: 1,
      pending: 2,
      accountsCreated: 1,
      monthRecorded: true,
    },
    partial: {
      month: "2027-02",
      updated: 1,
      pending: 2,
      incompleteRows: 2,
      skippedRows: 1,
      monthRecorded: false,
    },
  };
  const receipt = archived || directory ? undefined : receipts[scenario];
  const ask = vi.fn<ToolAsk>(async (question) => {
    const requestId = question.contactReview!.requestId;
    await store.put(`contact-receipt:${requestId}`, { ...receipt, password: "mock-private-value" });
    return accept;
  });
  const execute = async (name: string, args: Record<string, unknown>) => {
    if (name !== tool.name) throw new Error("Unexpected tool");
    const result = await call(toolName, args, ask);
    if (result?.type !== "result") throw new Error("No contact review result");
    return result.data;
  };
  const args = archived ? { month: "2020-02", corpId: "TEST" } : { month: "2027-02" };
  if (directory) {
    const expected = {
      scope: "directory_only",
      month: args.month,
      pending: 0,
      defaulted: 1,
      nextOffset: null,
      contacts: [
        {
          corpId: "TEST",
          name: "Doctor",
          aliases: [],
          position: "MO",
          participation: "In",
          monthConfirmed: false,
        },
      ],
    };
    return { tools, tool, ask, execute, expected, args, prompts: 0 };
  }
  const expected = archived
    ? { status: "archived_guest", month: args.month }
    : { status: "applied", ...receipt };
  return { tools, tool, ask, execute, expected, args, prompts: archived ? 0 : 1 };
}
