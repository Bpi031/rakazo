import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import type { ContactChatRequest, ContactLayout } from "@rakazo/contracts";
import { contactChatRequest, rosterParticipation } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { z } from "zod";
import { contactHeaders } from "./contact-headers.js";
import {
  contactTools,
  excel,
  inspect,
  lookup,
  propose,
  search,
} from "./contact-list.tool-definition.js";
import type { ContactScope } from "./contact-scope.js";
import { contactScope, reviewFile } from "./contact-scope.js";
import { doctorsForMonth, HospitalStore } from "./hospital-store.js";

const id = "contact_list";
const source = "Doctor Contact List";
const receipt = z.object({ updated: z.number(), pending: z.number() });
const accountStatus = z.object({
  login: z
    .object({
      credential: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("initial"), expires: z.number() }),
        z.object({ kind: z.literal("personal") }),
      ]),
    })
    .nullable(),
});

async function withContactServer<T>(
  use: (client: Client) => Promise<T>,
  invoke?: (name: string, args: unknown) => Promise<unknown>,
) {
  const server = new Server({ name: id, version: "1.0.0" }, { capabilities: { tools: {} } });
  const client = new Client({ name: "rakazo", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: contactTools }));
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

function list({ state }: ContactScope, args: unknown) {
  const { corpId, month, offset = 0 } = search.args.parse(args);
  const matches = doctorsForMonth(state, month).filter(
    (d) => d.active && d.verified && (!corpId || d.corpId === corpId),
  );
  const contacts = matches
    .slice(offset, offset + 50)
    .map(({ id, corpId, name, aliases, position }) => {
      const row = month ? state.months[month]?.[id] : undefined;
      return {
        corpId,
        name,
        aliases,
        position,
        team: row?.team,
        priority: row?.priority,
        participation: month ? rosterParticipation(row?.participation) : undefined,
        monthConfirmed: month ? !!row?.participation : undefined,
        eligibleCall: row?.eligibleCall,
      };
    });
  return {
    month,
    contacts,
    nextOffset: offset + contacts.length < matches.length ? offset + contacts.length : null,
  };
}

async function prepare(store: HospitalStore, scope: ContactScope, name: string, args: unknown) {
  const request: ContactChatRequest = {
    owner: scope.userId,
    runId: scope.runId,
    generation: scope.generation,
    revision: scope.state.revision,
  };
  let layout: ContactLayout | undefined;
  if (name === excel.name) {
    const input = excel.args.parse(args);
    const file = await reviewFile(store, scope, input);
    if (!file) return;
    request.artifactId = file.id;
    request.fileName = file.name;
    request.month = input.month;
    layout = input.layout;
  } else if (name === propose.name) {
    const { month, changes } = propose.args.parse(args);
    if (
      new Set(changes.map((c) => c.corpId)).size !== changes.length ||
      changes.some((c) => Object.keys(c).length < 2)
    )
      return;
    if (!month && changes.some((c) => c.team || c.priority || c.eligibleCall || c.participation))
      return;
    request.changes = changes;
    // Profile-only changes still require a month on the directory review.
    request.month = month ?? new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
  } else return;
  const requestId = randomUUID();
  await store.put(
    `contact-chat:${requestId}`,
    contactChatRequest.parse(request),
    new Date(Date.now() + 15 * 60_000),
  );
  return {
    requestId,
    month: request.month,
    artifactId: request.artifactId,
    fileName: request.fileName,
    layout,
  };
}

export class ContactListConnector implements ConnectorProvider {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secret: string,
    private readonly artifacts?: Pick<ArtifactStore, "get">,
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
    const scope = await contactScope(
      new HospitalStore(this.prisma, context.spaceId, this.secret),
      context,
    );
    if (!scope) return [];
    return withContactServer(async (client) =>
      (await client.listTools()).tools
        .filter((tool) => this.artifacts || tool.name !== inspect.name)
        .map((tool) => ({
          name: `mcp__${id}__${tool.name}`,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
          readOnly: true,
          route: { connectorId: id, toolName: tool.name, resourceRevision: scope.generation },
        })),
    );
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    const route = call.route;
    try {
      if (route?.connectorId === id && typeof route.resourceRevision === "number") {
        const generation = route.resourceRevision;
        const result = await withContactServer(
          (client) =>
            client.callTool({ name: route.toolName, arguments: call.args }, undefined, {
              signal: context.signal,
              timeout: 11 * 60_000,
            }),
          (name, args) => this.invoke(context, generation, name, args),
        );
        const block = Array.isArray(result.content) ? result.content[0] : null;
        if (!result.isError && block?.type === "text") {
          yield { type: "result", data: JSON.parse(block.text) };
          return;
        }
      }
    } catch {
      // Storage errors and argument validation details can contain private fields.
    }
    yield { type: "error", message: "Unavailable tool or invalid contact request." };
  }

  private transaction<T>(context: AdapterContext, fn: (store: HospitalStore) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      const store = new HospitalStore(tx, context.spaceId, this.secret);
      await store.lock();
      return fn(store);
    });
  }

  private async invoke(context: AdapterContext, generation: number, name: string, args: unknown) {
    const { askPerson, signal } = context;
    const action = await this.transaction(context, async (store) => {
      const scope = await contactScope(store, context);
      if (scope?.generation !== generation) return;
      if (name === search.name) return { result: list(scope, args) };
      if (!askPerson) return;
      if (name === inspect.name) {
        const input = inspect.args.parse(args);
        const file = await reviewFile(store, scope, input);
        if (!file) return;
        return { file, sheet: input.sheet };
      }
      if (name === lookup.name) {
        const { corpId } = lookup.args.parse(args);
        return { corpId, revision: scope.state.revision };
      }
      return { review: await prepare(store, scope, name, args) };
    });
    if (action?.result) return action.result;
    if (!action || !askPerson) return;
    // Never wait on a human while holding a transaction or the directory lock.
    if (action.file && this.artifacts) {
      const { file, sheet } = action;
      const header = await contactHeaders(this.artifacts, context, file, sheet);
      if (!header) return { status: "select_columns_in_review" };
      const answer = await askPerson(
        {
          source,
          message: `Share column letters and suggested contact fields for row ${header.headerRow} (${header.columns.length} columns) with this bot once? Sheet names, headings and data stay private. The matches may be retained in this chat.`,
          fields: [],
        },
        signal,
      );
      if (answer.action !== "accept") return { status: "declined" };
      return this.transaction(context, async (store) => {
        const scope = await contactScope(store, context);
        if (scope?.generation !== generation) return;
        const current = await reviewFile(store, scope, {
          artifactId: file.id,
          fileName: file.name,
        });
        if (current?.hash !== file.hash || current.storageKey !== file.storageKey) return;
        return header;
      });
    }
    if (action.corpId) {
      const answer = await askPerson(
        {
          source,
          message: `Share the email and sign-in status for Corp ID ${action.corpId} with this bot in this chat once? The result may be retained in the conversation.`,
          fields: [],
        },
        signal,
      );
      if (answer.action !== "accept") return { status: "declined" };
      return this.transaction(context, async (store) => {
        const scope = await contactScope(store, context);
        if (scope?.generation !== generation || scope.state.revision !== action.revision) return;
        const doctor = scope.state.doctors.find(
          (d) => d.corpId === action.corpId && d.verified && d.active,
        );
        if (!doctor) return;
        const credential = (await store.get(`doctor-account:${doctor.id}`, accountStatus))?.login
          ?.credential;
        const signIn = doctor.rotating
          ? "guest"
          : credential?.kind === "initial" && credential.expires <= Date.now()
            ? "expired"
            : (credential?.kind ?? "not_issued");
        return { corpId: doctor.corpId, email: doctor.email, signIn };
      });
    }
    const contactReview = action.review;
    if (!contactReview) return;
    try {
      const answer = await askPerson(
        {
          source,
          message:
            "Review the suggested contact changes. Only the changes you confirm will be applied.",
          fields: [],
          contactReview,
        },
        signal,
      );
      if (answer.action !== "accept") return { status: "declined" };
      return await this.transaction(context, async (store) => {
        if ((await contactScope(store, context))?.generation !== generation) return;
        const result = await store.get(`contact-receipt:${contactReview.requestId}`, receipt);
        return result ? { status: "applied", ...result } : { status: "unconfirmed" };
      });
    } finally {
      await this.transaction(context, (store) =>
        store.remove(`contact-chat:${contactReview.requestId}`),
      );
    }
  }
}
