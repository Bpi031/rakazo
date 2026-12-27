import { createHash, randomUUID } from "node:crypto";
import { contactMonths, contactReviewRun } from "@rakazo/adapters";
import type {
  Actor,
  ContactField,
  ContactProposal,
  HospitalDoctor,
  HospitalInput,
} from "@rakazo/contracts";
import {
  contactChange,
  contactChatRequest,
  emptyMonthlyDoctor,
  hospitalActions,
  hospitalDoctorSchema,
  hospitalPositionSenior,
  monthlyDoctor,
} from "@rakazo/contracts";
import { acceptContactReview, storedMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { doctorAccount, provisionDoctorAccounts, revokeDoctorAccount } from "../doctor-account.js";
import { guard } from "../hospital-directory.js";
import { hospitalGeneration } from "../hospital-installation.js";
import type { HospitalState, HospitalStore } from "../hospital-store.js";
import { doctorsForMonth } from "../hospital-store.js";
import { markMissing, missingForMonth, removeReturned, resolveAbsent } from "./absence.js";
import { clearOmissions, correctedDoctors, recordMonth, reviewMonth } from "./monthly.js";

const proposal = z.strictObject({
  reviewKey: z.uuid(),
  snapshot: z.string().optional(),
  chat: z.strictObject({ requestId: z.uuid(), messageId: z.string() }).optional(),
  owner: z.string(),
  generation: z.number().int().positive(),
  source: z.enum(["bot", "excel"]),
  scope: hospitalActions.prepareContacts.shape.scope,
  month: hospitalActions.directory.shape.month,
  revision: z.number().int(),
  changes: z.array(contactChange).max(1000),
  repeatPrevious: z.literal(true).optional(),
  skippedCount: hospitalActions.prepareContacts.shape.skippedCount,
  skippedCodes: hospitalActions.prepareContacts.shape.skippedCodes,
});
type Draft = z.infer<typeof proposal>;
const draftKey = (id: string) => `contact-proposal:${id}`;
const fields: ContactField[] = [
  "name",
  "alias",
  "position",
  "specialty",
  "email",
  "team",
  "priority",
  "eligibleCall",
  "participation",
];
function isMonthlyField(field: ContactField) {
  return (
    field === "team" ||
    field === "priority" ||
    field === "eligibleCall" ||
    field === "participation"
  );
}
const listed = (draft: Draft) =>
  new Set([...draft.skippedCodes, ...draft.changes.map((row) => row.corpId)]);

// A skipped code prevents a false omission on older imports, but is not a
// verified return. Only positively identified rows may reset a streak.
function matchedCodes(draft: Draft, rows: ContactProposal["rows"]) {
  const excluded = new Set(draft.skippedCodes);
  for (const row of rows) if (row.blocked) excluded.add(row.corpId);
  return new Set(draft.changes.map((row) => row.corpId).filter((code) => !excluded.has(code)));
}

async function prepare(store: HospitalStore, state: HospitalState, draft: Draft) {
  guard(
    new Set(draft.changes.map((row) => row.corpId)).size === draft.changes.length,
    "Each Corp ID must appear only once.",
    400,
  );
  const draftId = randomUUID();
  const { preview, snapshot } = await review(store, state, draft, draftId);
  await store.put(draftKey(draftId), { ...draft, snapshot }, new Date(Date.now() + 15 * 60_000));
  return preview;
}

async function chatRequest(
  store: HospitalStore,
  state: HospitalState,
  owner: string,
  generation: number,
  chat: NonNullable<Draft["chat"]>,
) {
  const { requestId, messageId } = chat;
  const request = await store.get(`contact-chat:${requestId}`, contactChatRequest);
  guard(
    request && request.owner === owner && request.generation === generation,
    "Review no longer available.",
    404,
  );
  if (request.changes || request.repeatPrevious) {
    const basis = request.changes
      ? contactMonths.registrationKey(state, request.changes)
      : (await contactMonths.read(store, generation))?.version;
    guard(
      request.reviewBasis ? request.reviewBasis === basis : request.revision === state.revision,
      "The contact list changed. Ask the bot for a new review.",
      409,
    );
  }
  const run = await contactReviewRun(store, request.runId, owner);
  guard(run, "This conversation has changed.", 409);
  const message = await store.tx.message.findFirst({
    where: {
      id: messageId,
      runId: request.runId,
      threadId: run.threadId,
      branchId: run.branchId,
      role: "bot",
    },
    select: { id: true, blocks: true },
  });
  guard(
    message &&
      storedMessageBlocks(message).some(
        (b) =>
          b.kind === "tool_question" &&
          b.status === "pending" &&
          Date.parse(b.expiresAt) > Date.now() &&
          b.question.contactReview?.requestId === requestId &&
          b.question.contactReview.artifactId === request.artifactId,
      ),
    "This question is no longer open.",
    409,
  );
  return { request, threadId: run.threadId };
}

async function review(store: HospitalStore, state: HospitalState, draft: Draft, draftId: string) {
  const { month, changes, source, revision, scope } = draft;
  const roster = new Map(doctorsForMonth(state, month).map((d) => [d.corpId, d]));
  const existing = new Map<string, HospitalDoctor[]>();
  for (const d of state.doctors) existing.set(d.corpId, [...(existing.get(d.corpId) ?? []), d]);
  const rows: ContactProposal["rows"] = [];
  const targets: [string, boolean, string | boolean][] = [];
  for (const change of changes) {
    const { corpId } = change;
    const group = existing.get(corpId) ?? [];
    const d = group[0];
    const visible = roster.get(corpId);
    const monthly = d && state.months[month]?.[d.id];
    const row: ContactProposal["rows"][number] = {
      corpId,
      name: visible?.name ?? change.name ?? "",
      isNew: !d,
      fields: [],
    };
    // A Corp ID may refer to an archived Guest or no registration in this month.
    // Only a matching current record (or a genuinely new doctor) can be edited.
    if (
      visible?.id !== d?.id ||
      group.length > 1 ||
      (d && (!d.active || !d.verified)) ||
      (!d && !change.name) ||
      (change.resetPassword && (!d || d.rotating || source !== "bot"))
    ) {
      rows.push({ ...row, blocked: true });
      continue;
    }
    for (const field of fields) {
      const value = change[field];
      if (!value) continue;
      const before =
        field === "alias"
          ? d?.aliases.join(", ")
          : isMonthlyField(field)
            ? monthly?.[field]
            : d?.[field];
      if (field === "alias") {
        if (d?.aliases.includes(value) || value === (change.name ?? d?.name)) continue;
      } else if (before === value) continue;
      row.fields.push({ field, before: before ?? "", after: value });
    }
    if (change.resetPassword) row.resetPassword = true;
    const account = d && !d.rotating ? await doctorAccount(store, d.id) : null;
    if (!row.fields.length && !row.resetPassword) {
      if (scope !== "full" || !d || d.rotating || account?.login) continue;
      row.accountOnly = true;
    }
    if (d) row.account = d.rotating ? "guest" : account?.login ? "personal" : "unissued";
    rows.push(row);
    if (d) {
      const credentials = change.resetPassword || row.fields.some((f) => f.field === "email");
      targets.push([d.id, !!d.rotating, credentials ? (account?.version ?? "") : !!account?.login]);
    }
  }
  const complete =
    draft.skippedCount === 0 && !draft.skippedCodes.length && !rows.some((r) => r.blocked);
  const evidence =
    source === "excel" && scope === "full"
      ? await reviewMonth(store, state, draft, listed(draft), complete)
      : undefined;
  const { monthly, missing = [], returned = [] } = evidence ?? {};
  const correction =
    source === "excel" && draft.skippedCount !== undefined && monthly?.status !== "record";
  const returnedIds: string[] = [];
  if (correction) {
    const matches = matchedCodes(draft, rows);
    for (const d of await correctedDoctors(store, state, draft.generation, month, matches)) {
      returned.push({ name: d.name, corpId: d.corpId });
      returnedIds.push(d.id);
    }
  }
  // Leave submissions and approvals share the directory revision. Only the reviewed changes,
  // their target identities and the account actions they imply must still match under the lock.
  const snapshot = createHash("sha256")
    .update(
      JSON.stringify({
        scope,
        rows,
        targets,
        missing,
        returned,
        returnedIds,
        monthly,
        version: evidence?.version,
        accounts: evidence?.targets,
        months: evidence?.months,
      }),
    )
    .digest("hex");
  const preview: ContactProposal = {
    draftId,
    reviewKey: draft.reviewKey,
    month,
    revision,
    source,
    rows,
    missing,
    returned,
    monthly,
  };
  return { preview, snapshot, evidence, correction, returnedIds };
}

async function apply(
  store: HospitalStore,
  state: HospitalState,
  userId: string,
  draft: Draft,
  { preview, evidence, correction, returnedIds }: Awaited<ReturnType<typeof review>>,
  input: HospitalInput<"confirmContacts">,
) {
  const { selections, draftId, deactivate = [] } = input;
  const record = evidence?.monthly.status === "record";
  guard(
    selections.length || preview.missing.length || preview.returned.length || record,
    "No changes selected.",
    400,
  );
  const { month, source } = draft;
  const eligible = new Set(preview.missing.map((d) => d.deactivateId).filter(Boolean));
  guard(
    new Set(deactivate).size === deactivate.length &&
      deactivate.every((id) => record && eligible.has(id)),
    "Only reviewed accounts missing for three consecutive months can be deactivated.",
    400,
  );
  guard(
    new Set(selections.map((s) => s.corpId)).size === selections.length,
    "Duplicate selection.",
    400,
  );
  const changed: string[] = [];
  const history = [];
  const byCode = new Map(preview.rows.map((row) => [row.corpId, row]));
  for (const selection of selections) {
    const { corpId } = selection;
    const row = byCode.get(corpId);
    guard(
      row &&
        !row.blocked &&
        (!selection.resetPassword || row.resetPassword) &&
        (selection.fields.length > 0 || row.accountOnly || selection.resetPassword) &&
        selection.fields.every((field) => row.fields.some((f) => f.field === field)),
      "Review the selected fields.",
      400,
    );
    const existing = state.doctors.find((d) => d.corpId === corpId);
    guard(
      !existing || selection.rotating === undefined,
      "Edit existing account types separately.",
      400,
    );
    guard(existing || selection.fields.includes("name"), "Select a name for each new doctor.", 400);
    const doctor: HospitalDoctor = existing ?? {
      id: randomUUID(),
      corpId,
      name: "",
      aliases: [],
      email: "",
      position: "",
      specialty: "",
      employee: true,
      senior: false,
      verified: true,
      active: true,
      rotating: selection.rotating ?? false,
    };
    const before = { ...doctor, aliases: [...doctor.aliases] };
    const monthly = state.months[month]?.[doctor.id];
    const current = { ...(monthly ?? emptyMonthlyDoctor) };
    let schedule = false;
    for (const { field, after } of row.fields) {
      if (!selection.fields.includes(field)) continue;
      if (field === "alias") doctor.aliases.push(after);
      else if (isMonthlyField(field)) {
        Object.assign(current, { [field]: after });
        schedule = true;
      } else doctor[field] = after;
    }
    doctor.senior = hospitalPositionSenior(doctor.position) ?? doctor.senior;
    hospitalDoctorSchema.parse(doctor);
    if (doctor.email && doctor.email !== before.email) {
      guard(
        !state.doctors.some((d) => d.id !== doctor.id && d.email === doctor.email),
        "This email already belongs to another doctor.",
        409,
      );
      delete state.bindings[doctor.id];
    }
    if (selection.resetPassword || (doctor.email && doctor.email !== before.email)) {
      await revokeDoctorAccount(store, doctor.id);
    }
    if (schedule) {
      state.months[month] ??= {};
      state.months[month][doctor.id] = monthlyDoctor.parse(current);
    }
    if (!existing) state.doctors.push(doctor);
    changed.push(doctor.id);
    history.push({
      doctorId: doctor.id,
      fields: row.fields.filter((f) => selection.fields.includes(f.field)),
      created: !existing,
      resetPassword: selection.resetPassword,
      rotating: doctor.rotating,
    });
  }
  for (const id of deactivate) {
    const doctor = state.doctors.find((d) => d.id === id);
    guard(doctor?.active && doctor.verified && !doctor.rotating, "Review this account again.", 409);
    doctor.active = false;
    delete state.bindings[id];
    await revokeDoctorAccount(store, id);
  }
  if (evidence && (record || draft.skippedCount === undefined))
    await markMissing(store, state, month, evidence.codes);
  const issued = await provisionDoctorAccounts(store, state, changed);
  if (record && evidence) await recordMonth(store, state, draft.generation, evidence);
  else if (source === "excel") {
    await clearOmissions(store, state, draft.generation, month, matchedCodes(draft, preview.rows));
    if (correction) await removeReturned(store, month, new Set(returnedIds));
  }
  // Targeted edits can leave earlier absences open even when no new ones were added.
  const pending = await missingForMonth(store, state, month);
  await store.save(
    state,
    userId,
    "confirmContacts",
    JSON.stringify({
      source,
      scope: draft.scope,
      draftId,
      month,
      history,
      pending,
      monthly: preview.monthly,
      returnedIds,
      deactivated: deactivate,
      issued: issued.length,
    }),
  );
  await store.remove(draftKey(draftId));
  return {
    updated: changed.length,
    issued,
    pending: pending.length,
    ...(deactivate.length ? { deactivated: deactivate.length } : {}),
    ...(draft.skippedCount !== undefined ? { monthRecorded: !!record } : {}),
  };
}

function repeated(month: string) {
  return {
    month,
    scope: "full" as const,
    repeatPrevious: true as const,
    changes: [],
    skippedCodes: [],
    skippedCount: 0,
  };
}

export async function contactAction(
  store: HospitalStore,
  state: HospitalState,
  actor: Actor,
  action:
    | "prepareContacts"
    | "repeatContacts"
    | "chatContacts"
    | "confirmContacts"
    | "resolveAbsent",
  input: unknown,
  notify: (threadId: string, seq: number) => void,
) {
  const { userId } = actor;
  if (action === "resolveAbsent")
    return resolveAbsent(store, state, userId, hospitalActions.resolveAbsent.parse(input));
  const generation = await hospitalGeneration(store);
  guard(generation);
  if (action === "prepareContacts" || action === "repeatContacts") {
    const data =
      action === "repeatContacts"
        ? repeated(hospitalActions.repeatContacts.parse(input).month)
        : hospitalActions.prepareContacts.parse(input);
    const draft: Draft = {
      ...data,
      revision: state.revision,
      source: "excel",
      owner: userId,
      generation,
      reviewKey: randomUUID(),
    };
    return prepare(store, state, draft);
  }
  if (action === "chatContacts") {
    const { workbook, ...chat } = hospitalActions.chatContacts.parse(input);
    const { request } = await chatRequest(store, state, userId, generation, chat);
    guard(!!request.artifactId === !!workbook, "Review the attached workbook.", 400);
    const draft = proposal.parse({
      ...(request.repeatPrevious && request.month
        ? repeated(request.month)
        : (workbook ?? { month: request.month, changes: request.changes, skippedCodes: [] })),
      chat,
      source: workbook || request.repeatPrevious ? "excel" : "bot",
      owner: userId,
      generation,
      reviewKey: randomUUID(),
      revision: state.revision,
    });
    return prepare(store, state, draft);
  }
  const confirmation = hospitalActions.confirmContacts.parse(input);
  const { draftId } = confirmation;
  const draft = await store.get(draftKey(draftId), proposal);
  guard(
    draft && draft.owner === userId && draft.generation === generation,
    "This draft expired or is unavailable.",
    404,
  );
  guard(
    confirmation.reviewKey === draft.reviewKey && confirmation.requestId === draft.chat?.requestId,
    "Review the proposed changes before confirming.",
  );
  guard(draft.chat || draft.source === "excel");
  const current = await review(store, state, draft, draftId);
  guard(
    current.snapshot === draft.snapshot,
    "The contact list changed. Reload the review before confirming.",
    409,
  );
  if (!draft.chat) return apply(store, state, userId, draft, current, confirmation);
  const { request, threadId } = await chatRequest(store, state, userId, generation, draft.chat);
  const { requestId, messageId } = draft.chat;
  const seq = await acceptContactReview(store.tx, {
    threadId,
    spaceId: store.spaceId,
    userId,
    messageId,
    requestId,
    runId: request.runId,
  });
  guard(seq !== undefined, "This review has closed.", 409);
  const result = await apply(store, state, userId, draft, current, confirmation);
  const priorAccounts = new Set(
    current.preview.rows.filter((row) => row.account === "personal").map((row) => row.corpId),
  );
  const credentialsReissued = result.issued.filter((item) => priorAccounts.has(item.corpId)).length;
  // A saved row can still have unchecked edits. Report counts only, never the selections.
  const selected = new Map(confirmation.selections.map((s) => [s.corpId, s]));
  const incompleteRows = current.preview.rows.filter((row) => {
    const choice = selected.get(row.corpId);
    return (
      !choice ||
      (row.resetPassword && !choice.resetPassword) ||
      row.fields.some(({ field }) => !choice.fields.includes(field))
    );
  }).length;
  await store.put(
    `contact-receipt:${requestId}`,
    {
      month: draft.month,
      updated: result.updated,
      incompleteRows: incompleteRows || undefined,
      skippedRows: draft.skippedCount || undefined,
      absencesCleared: current.returnedIds.length || undefined,
      pending: result.pending,
      accountsCreated: result.issued.length - credentialsReissued,
      credentialsReissued,
      deactivated: result.deactivated ?? 0,
      monthRecorded: result.monthRecorded,
    },
    new Date(Date.now() + 15 * 60_000),
  );
  await store.remove(`contact-chat:${requestId}`);
  notify(threadId, seq);
  return result;
}
