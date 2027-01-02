import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { doctorsForMonth, HospitalError, HospitalStore } from "../contact-list/hospital-store.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import { leaveTools, listLeaveDoctors, submitLeaveBatch } from "./leave.tool-definition.js";
import { applyLeaveBatch, previewLeaveBatch } from "./leave-batch.js";
import { leaveBatchQuestion, readLeaveBatchDecision } from "./leave-confirmation.js";
import type { LeaveScope } from "./leave-scope.js";
import { leaveScope } from "./leave-scope.js";

const id = "leave_system";

async function withLeaveServer<T>(
  use: (client: Client) => Promise<T>,
  invoke?: (name: string, args: unknown) => Promise<unknown>,
) {
  const server = new Server({ name: id, version: "1.0.0" }, { capabilities: { tools: {} } });
  const client = new Client({ name: "rakazo", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: leaveTools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const result = await invoke?.(params.name, params.arguments);
    return result
      ? { content: [{ type: "text", text: JSON.stringify(result) }] }
      : { isError: true, content: [] };
  });
  try {
    await server.connect(a);
    await client.connect(b);
    return await use(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function list(scope: LeaveScope, args: unknown) {
  const { month, corpId, offset = 0, pageVersion } = listLeaveDoctors.args.parse(args);
  if (offset > 0 && !pageVersion) return { status: "page_version_required" };
  const monthly = new Set(doctorsForMonth(scope.state, month).map((doctor) => doctor.id));
  const rows = scope.state.doctors
    .filter(
      (doctor) =>
        doctor.active &&
        doctor.verified &&
        monthly.has(doctor.id) &&
        (!corpId || doctor.corpId === corpId),
    )
    .map((doctor) => ({ doctorId: doctor.id, corpId: doctor.corpId, name: doctor.name }));
  const version = createHash("sha256")
    .update(JSON.stringify([scope.generation, month, corpId, rows]))
    .digest("base64url");
  if (pageVersion && pageVersion !== version) return { status: "directory_changed" };
  let remaining = TOOL_RESULT_TEXT_LIMIT - 512;
  const doctors = [];
  for (const row of rows.slice(offset, offset + 50)) {
    const length = JSON.stringify(row).length + 1;
    if (length > remaining) break;
    doctors.push(row);
    remaining -= length;
  }
  const end = offset + doctors.length;
  return {
    scope: "leave_doctors",
    month,
    doctors,
    nextOffset: end < rows.length ? end : null,
    pageVersion: version,
  };
}

function sameConversation(before: LeaveScope, after: LeaveScope) {
  return (
    before.generation === after.generation &&
    before.threadId === after.threadId &&
    before.branchId === after.branchId &&
    before.checkpointGeneration === after.checkpointGeneration &&
    before.sourceMessageId === after.sourceMessageId
  );
}

function result(receipt: Awaited<ReturnType<typeof applyLeaveBatch>>) {
  return {
    status: "applied",
    operationId: receipt.operationId,
    decision: receipt.decision,
    count: receipt.requests.length,
    replayed: receipt.replayed,
  };
}

export class LeaveSystemConnector implements ConnectorProvider {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secret: string,
  ) {}

  describe() {
    return {
      id,
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { discover: true, oauth: false, secretsBrokered: false },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const scope = await leaveScope(
      new HospitalStore(this.prisma, context.spaceId, this.secret),
      context,
    );
    if (!scope) return [];
    return withLeaveServer(async (client) =>
      (await client.listTools()).tools.map((tool) => ({
        name: `mcp__${id}__${tool.name}`,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        readOnly: tool.annotations?.readOnlyHint === true,
        route: {
          connectorId: id,
          toolName: tool.name,
          resourceId: scope.spaceId,
          resourceRevision: scope.generation,
        },
      })),
    );
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    const route = call.route;
    try {
      if (
        route?.connectorId === id &&
        route.resourceId === context.spaceId &&
        typeof route.resourceRevision === "number"
      ) {
        const generation = route.resourceRevision;
        const answer = await withLeaveServer(
          (client) =>
            client.callTool({ name: route.toolName, arguments: call.args }, undefined, {
              signal: context.signal,
              timeout: 11 * 60_000,
            }),
          async (name, args) => {
            try {
              return await this.invoke(context, generation, name, args);
            } catch (error) {
              if (error instanceof HospitalError)
                return { status: "rejected", reason: error.message };
              throw error;
            }
          },
        );
        const block = Array.isArray(answer.content) ? answer.content[0] : null;
        if (!answer.isError && block?.type === "text") {
          yield { type: "result", data: JSON.parse(block.text) };
          return;
        }
      }
    } catch {
      // Storage errors and argument validation details can contain private fields.
    }
    yield { type: "error", message: "Unavailable tool or invalid leave request." };
  }

  private transaction<T>(context: AdapterContext, fn: (store: HospitalStore) => Promise<T>) {
    return this.prisma.$transaction(
      async (tx) => {
        const store = new HospitalStore(tx, context.spaceId, this.secret);
        await store.lock();
        return fn(store);
      },
      { timeout: 20_000 },
    );
  }

  private async invoke(context: AdapterContext, generation: number, name: string, args: unknown) {
    const action = await this.transaction(context, async (store) => {
      const scope = await leaveScope(store, context);
      if (scope?.generation !== generation) return;
      if (name === listLeaveDoctors.name) return { result: list(scope, args) };
      if (name !== submitLeaveBatch.name) return;
      const prepared = await previewLeaveBatch(
        store,
        scope.state,
        scope.userId,
        submitLeaveBatch.args.parse(args),
      );
      if (prepared.status === "completed") return { result: result(prepared.receipt) };
      return { prepared, scope };
    });
    if (action?.result) return action.result;
    if (!action?.prepared || !context.askPerson) return;
    const question = leaveBatchQuestion(action.prepared);
    let decision: ReturnType<typeof readLeaveBatchDecision>;
    try {
      // The person sees the whole batch outside the hospital transaction and lock.
      const answer = await context.askPerson(question, context.signal);
      decision = readLeaveBatchDecision(question, answer);
    } catch {
      if (!context.signal.aborted)
        getLogger().warn("leave.batch_wait_interrupted", { "run.id": context.runId });
      return { status: "unconfirmed" };
    }
    if (decision.decision === "cancel") return { status: "cancelled" };
    return this.transaction(context, async (store) => {
      // Fence clear/restore/cancel and bot archival until the confirmed batch commits.
      await store.tx
        .$queryRaw`SELECT id FROM threads WHERE id = ${action.scope.threadId} FOR UPDATE`;
      await store.tx.$queryRaw`SELECT id FROM runs WHERE id = ${action.scope.runId} FOR UPDATE`;
      await store.tx.$queryRaw`SELECT id FROM bots WHERE id = ${action.scope.botId} FOR SHARE`;
      const scope = await leaveScope(store, context);
      if (!scope || !sameConversation(action.scope, scope) || context.signal.aborted) return;
      return result(
        await applyLeaveBatch(
          store,
          scope.state,
          scope.userId,
          action.prepared,
          decision.decision,
          decision.reviewReason,
        ),
      );
    });
  }
}
