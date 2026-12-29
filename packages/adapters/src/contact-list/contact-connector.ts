import { createHash, randomUUID } from "node:crypto";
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
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import { contactHeaders } from "./contact-headers.js";
import {
  contactTools,
  excel,
  inspect,
  lookup,
  propose,
  search,
  unchanged,
} from "./contact-list.tool-definition.js";
import * as contactMonths from "./contact-months.js";
import type { ContactScope } from "./contact-scope.js";
import { contactScope, reviewFile } from "./contact-scope.js";
import type { HospitalState } from "./hospital-store.js";
import { doctorsForMonth, HospitalStore, pendingContactIds } from "./hospital-store.js";

export { contactReviewRun } from "./contact-scope.js";
export { contactMonths };

const id = "contact_list";
const source = "Doctor Contact List";
const receipt = z.object({
  month: z
    .string()
    .regex(/^20\d\d-(0[1-9]|1[0-2])$/)
    .optional(),
  updated: z.number(),
  incompleteRows: z.number().int().nonnegative().optional(),
  skippedRows: z.number().int().nonnegative().optional(),
  absencesCleared: z.number().int().nonnegative().optional(),
  pending: z.number(),
  accountsCreated: z.number().optional(),
  credentialsReissued: z.number().optional(),
  deactivated: z.number().optional(),
  monthRecorded: z.boolean().optional(),
});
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

async function list(store: HospitalStore, { state, generation }: ContactScope, args: unknown) {
  const { corpId, month, offset = 0, pageVersion } = search.args.parse(args);
  if (offset > 0 && !pageVersion) return { status: "page_version_required" };
  const pending = month ? await pendingContactIds(store, state, month) : undefined;
  const directory = doctorsForMonth(state, month).filter((d) => d.active && d.verified);
  // The manual supplement asks the manager to confirm blank participation.
  // Keep that signal across MCP pages and filtered searches, separate from omissions.
  const defaulted = month
    ? directory.filter((d) => !pending?.has(d.id) && !state.months[month]?.[d.id]?.participation)
        .length
    : undefined;
  const matches = corpId ? directory.filter((d) => d.corpId === corpId) : directory;
  const archived = new Set(state.pastGuests?.map((p) => p.doctor.id));
  const rows = matches.map(({ id, corpId, name, aliases, position }) => {
    const row = month ? state.months[month]?.[id] : undefined;
    return {
      corpId,
      name,
      aliases,
      position,
      ...(archived.has(id) ? { archivedGuest: true } : {}),
      team: row?.team,
      priority: row?.priority,
      ...(pending?.has(id)
        ? { missingReviewRequired: true, monthConfirmed: false }
        : {
            participation: month ? rosterParticipation(row?.participation) : undefined,
            monthConfirmed: month ? !!row?.participation : undefined,
          }),
      eligibleCall: row?.eligibleCall,
    };
  });
  // Reserve space for the JSON envelope, including the continuation fields.
  let remaining = TOOL_RESULT_TEXT_LIMIT - 256;
  const contacts = [];
  for (const row of rows.slice(offset, offset + 50)) {
    const size = JSON.stringify(row).length + 1;
    if (size > remaining) {
      if (contacts.length) break;
      // Only aliases can exceed a whole page under the doctor's field limits.
      contacts.push({ ...row, aliases: undefined, aliasesOmitted: true });
      break;
    }
    contacts.push(row);
    remaining -= size;
  }
  const end = offset + contacts.length;
  const nextOffset = end < rows.length ? end : null;
  // Leave submissions also increment the directory revision. Only a changed
  // roster or identity should force a manager's agent to start paging again.
  const version =
    nextOffset !== null || pageVersion
      ? createHash("sha256")
          .update(
            JSON.stringify([
              generation,
              month,
              corpId,
              pending?.size,
              defaulted,
              matches.map((d) => d.id),
              rows,
            ]),
          )
          .digest("base64url")
      : undefined;
  if (pageVersion && pageVersion !== version) return { status: "directory_changed" };
  return {
    scope: "directory_only",
    month,
    pending: pending?.size,
    defaulted,
    nextOffset,
    pageVersion: version,
    contacts,
  };
}

// A scheduling row may be a past registration. Never silently substitute
// the current profile when an agent follows up with an account operation.
function registrationIssue(state: HospitalState, corpIds: string[], month?: string) {
  const codes = new Set(corpIds);
  const past = state.pastGuests?.filter((p) => codes.has(p.doctor.corpId));
  if (!past?.length) return;
  if (!month) return { status: "month_required" };
  const visible = new Set(doctorsForMonth(state, month).map((d) => d.id));
  if (past.some((p) => visible.has(p.doctor.id))) return { status: "archived_guest", month };
  if (state.doctors.some((d) => codes.has(d.corpId) && !visible.has(d.id)))
    return { status: "not_available", month };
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
  } else if (name === unchanged.name) {
    const { month } = unchanged.args.parse(args);
    const prior = await contactMonths.repeatSource(store, scope.state, month, scope.generation);
    if (!prior) return { status: "complete_workbook_required", month };
    request.month = month;
    request.repeatPrevious = true;
    request.reviewBasis = prior.version;
  } else if (name === propose.name) {
    const { month, changes } = propose.args.parse(args);
    const issue = registrationIssue(
      scope.state,
      changes.map((c) => c.corpId),
      month,
    );
    if (issue) return issue;
    if (
      new Set(changes.map((c) => c.corpId)).size !== changes.length ||
      changes.some((c) => Object.keys(c).length < 2)
    )
      return;
    if (!month && changes.some((c) => c.team || c.priority || c.eligibleCall || c.participation))
      return;
    request.changes = changes;
    request.reviewBasis = contactMonths.registrationKey(scope.state, changes);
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
          // Rakazo only binds a saved tool approval to its revision when a resource is named.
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
      if (name === search.name) return { result: await list(store, scope, args) };
      if (!askPerson) return;
      if (name === inspect.name) {
        const input = inspect.args.parse(args);
        const file = await reviewFile(store, scope, input);
        if (!file) return;
        return { file, sheet: input.sheet };
      }
      if (name === lookup.name) {
        const { corpId, month } = lookup.args.parse(args);
        const issue = registrationIssue(scope.state, [corpId], month);
        if (issue) return { result: issue };
        const doctor = scope.state.doctors.find(
          (d) => d.corpId === corpId && d.verified && d.active,
        );
        if (!doctor) return { result: { status: "not_available", month } };
        return { corpId, month, doctorId: doctor.id, revision: scope.state.revision };
      }
      const review = await prepare(store, scope, name, args);
      if (review && "status" in review) return { result: review };
      return { review };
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
      if (answer.action !== "accept")
        return { status: answer.action === "decline" ? "declined" : "cancelled" };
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
      const period = action.month ? ` (${action.month})` : "";
      const answer = await askPerson(
        {
          source,
          message: `Share the email and sign-in status for Corp ID ${action.corpId}${period} with this bot in this chat once? The result may be retained in the conversation.`,
          fields: [],
        },
        signal,
      );
      if (answer.action !== "accept")
        return { status: answer.action === "decline" ? "declined" : "cancelled" };
      return this.transaction(context, async (store) => {
        const scope = await contactScope(store, context);
        if (scope?.generation !== generation || scope.state.revision !== action.revision) return;
        if (registrationIssue(scope.state, [action.corpId], action.month)) return;
        const doctor = scope.state.doctors.find(
          (d) => d.id === action.doctorId && d.corpId === action.corpId && d.verified && d.active,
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
    let declined = false;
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
      declined = answer.action === "decline";
    } catch {
      // A notification can fail after the manager's transaction committed.
      if (!signal.aborted)
        getLogger().warn("contact.review_wait_interrupted", { "run.id": context.runId });
    }
    // Close under the same lock as the receipt read so a late save cannot
    // commit between an unconfirmed result and removal of the request.
    return this.transaction(context, async (store) => {
      await store.remove(`contact-chat:${contactReview.requestId}`);
      if ((await contactScope(store, context))?.generation !== generation) return;
      const result = await store.get(`contact-receipt:${contactReview.requestId}`, receipt);
      if (result) return { status: "applied", ...result };
      return { status: declined ? "declined" : "unconfirmed" };
    });
  }
}
