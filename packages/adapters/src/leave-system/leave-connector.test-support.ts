import { randomUUID } from "node:crypto";
import type { AdapterContext, ConnectorCall, ToolAsk } from "@rakazo/adapter-kit";
import type { LeaveEntry } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { vi } from "vitest";
import { HospitalStore, initialState } from "../contact-list/hospital-store.js";
import { ConnectorRegistry } from "../integrations/connector-registry.js";
import { LeaveSystemConnector } from "./leave-connector.js";

export const application: LeaveEntry = {
  type: "L6",
  start: "2027-04-06",
  end: "2027-04-06",
  startHalf: "FULL",
  endHalf: "FULL",
  notes: "",
};

export function leaveBatch(changes: Partial<LeaveEntry> = {}) {
  return {
    operationId: randomUUID(),
    rows: [{ doctorId: "doctor", corpId: "D1", application: { ...application, ...changes } }],
  };
}

export const choose =
  (decision: "approved" | "pending" | "cancel"): ToolAsk =>
  async () => ({ action: "accept", values: { decision: { choice: decision } } });

// The connector, MCP transport, encrypted hospital store, and domain logic are real.
// Only the database and human answer are synthetic; failed transactions restore all records.
export async function setupLeaves() {
  type RecordRow = { spaceId: string; key: string; value: Uint8Array; expiresAt: Date | null };
  const records = new Map<string, RecordRow>();
  const keyOf = ({ spaceId, key }: { spaceId: string; key: string }) => `${spaceId}:${key}`;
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
    blocks: [{ kind: "text", text: "Please record these leave applications" }] as object[],
  };
  const db = {
    hospitalRecord: {
      findUnique: vi.fn(
        async ({ where }: { where: { spaceId_key: { spaceId: string; key: string } } }) =>
          records.get(keyOf(where.spaceId_key)) ?? null,
      ),
      upsert: vi.fn(async ({ create }: { create: RecordRow }) => {
        records.set(keyOf(create), structuredClone(create));
        return create;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { spaceId: string; key: string } }) => ({
        count: Number(records.delete(keyOf(where))),
      })),
    },
    spaceMember: {
      findUnique: vi.fn(
        async (): Promise<{ member: { role: string }; organizationId: string } | null> => ({
          member: { role: "member" },
          organizationId: "org",
        }),
      ),
    },
    teamMemberControl: { findUnique: vi.fn(async () => ({ state: "active" })) },
    run: { findFirst: vi.fn(async (): Promise<typeof run | null> => run) },
    message: { findFirst: vi.fn(async (): Promise<typeof source | null> => source) },
    $executeRaw: vi.fn(async (_query: TemplateStringsArray, ..._parameters: unknown[]) => {
      locked = true;
      return 0;
    }),
    $queryRaw: vi.fn(async (_query: TemplateStringsArray, ..._parameters: unknown[]) => []),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const before = structuredClone(records);
      const wasLocked = locked;
      try {
        return await fn(db);
      } catch (error) {
        records.clear();
        for (const [key, value] of before) records.set(key, value);
        throw error;
      } finally {
        locked = wasLocked;
      }
    },
  };
  const prisma = db as unknown as PrismaClient;
  const abort = new AbortController();
  const context: AdapterContext = {
    operationId: "operation",
    traceId: "trace",
    userId: "owner",
    spaceId: "space",
    runId: "run",
    botId: "bot",
    signal: abort.signal,
  };
  const store = new HospitalStore(prisma, context.spaceId, "synthetic-secret");
  const state = initialState();
  state.roles.owner = "manager";
  state.doctors.push({
    id: "doctor",
    corpId: "D1",
    name: "Example Doctor",
    aliases: [],
    email: "doctor@example.test",
    active: true,
    verified: true,
    employee: true,
    senior: false,
    position: "RS",
    specialty: "",
  });
  state.months["2027-04"] = {
    doctor: { team: "A", participation: "In", priority: "P", eligibleCall: "Yes" },
  };
  await store.put("app-installation", { active: true, generation: 3 });
  await store.put("directory", state);
  db.hospitalRecord.upsert.mockClear();
  const registry = new ConnectorRegistry([new LeaveSystemConnector(prisma, "synthetic-secret")]);
  const discover = (overrides: Partial<AdapterContext> = {}) =>
    registry.discoverTools({ ...context, ...overrides });
  const tools = await discover();
  const call = async (
    toolName: string,
    args: Record<string, unknown> = {},
    askPerson?: ToolAsk,
    overrides: Partial<AdapterContext> = {},
    route?: ConnectorCall["route"],
  ) => {
    const tool = tools.find((t) => t.route?.toolName === toolName);
    if (!tool) throw new Error(`Missing synthetic tool ${toolName}`);
    const events = [];
    for await (const event of registry.execute(
      { tool: tool.name, route: route ?? tool.route, executionId: "execution", args },
      { ...context, askPerson, ...overrides },
    ))
      events.push(event);
    return events[0];
  };
  const transaction = <T>(work: (txStore: HospitalStore) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
      const txStore = new HospitalStore(tx, context.spaceId, "synthetic-secret");
      await txStore.lock();
      return work(txStore);
    });
  return {
    prisma,
    db,
    records,
    store,
    state,
    context,
    abort,
    run,
    source,
    tools,
    discover,
    call,
    transaction,
    locked: () => locked,
  };
}
