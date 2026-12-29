import { createHash, randomUUID } from "node:crypto";
import type { HospitalAction, HospitalWardDoctor } from "@rakazo/contracts";
import {
  emptyMonthlyDoctor,
  hospitalActions,
  hospitalDoctorSchema,
  monthlyDoctor,
} from "@rakazo/contracts";
import { z } from "zod";
import { missingForMonth, requireReviewedContacts } from "./contact-list/absence.js";
import type { HospitalRights } from "./hospital-directory.js";
import { guard } from "./hospital-directory.js";
import type { HospitalState, HospitalStore } from "./hospital-store.js";
import { doctorsForMonth } from "./hospital-store.js";

const meta = z.object({
  batchId: z.string().optional(),
  filename: z.string(),
  contactsFilename: z.string().optional(),
  updatedAt: z.string(),
  digest: z.string(),
  author: z.string(),
  publisher: z.string().optional(),
});
const batchMeta = meta.extend({ batchId: z.string(), contactsFilename: z.string() });
const doctorSnapshot = monthlyDoctor.extend({
  ...hospitalDoctorSchema.pick({
    corpId: true,
    name: true,
    aliases: true,
    position: true,
    specialty: true,
    senior: true,
  }).shape,
  monthConfirmed: z.boolean(),
  // Read pre-cutover snapshots, but never include leave in new ward batches or their digest.
  leave: z
    .array(z.object({ date: z.string(), part: z.enum(["FULL", "AM", "PM"]) }))
    .nullable()
    .optional(),
});
const batch = batchMeta.extend({
  workbook: z.string(),
  contacts: z.string(),
  workbookHash: z.string(),
  contactsHash: z.string(),
  doctors: z.array(doctorSnapshot),
  acknowledgedUnconfirmed: z.array(z.string()),
  unlocatedDoctors: z.array(z.string()),
});
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function publisherName({ publisher, author }: z.infer<typeof meta>) {
  const name = publisher?.trim();
  return name && name !== author && !z.uuid().safeParse(name).success ? name : "A secretary";
}

export function wardDoctors(state: HospitalState, month: string): HospitalWardDoctor[] {
  return doctorsForMonth(state, month)
    .filter((d) => d.verified && d.active)
    .map((d) => {
      const { corpId, name, aliases, position, specialty, senior } = d;
      const monthly = state.months[month]?.[d.id] ?? emptyMonthlyDoctor;
      return {
        corpId,
        name,
        aliases,
        position,
        specialty,
        senior,
        ...monthly,
        monthConfirmed: !!monthly.participation,
      };
    });
}

export async function wardAction(
  store: HospitalStore,
  state: HospitalState,
  actor: string,
  rights: HospitalRights,
  action: HospitalAction,
  input: unknown,
) {
  const { canPublish, canDownload } = rights;
  guard(canPublish || canDownload);
  const { month } =
    action === "publish"
      ? hospitalActions.publish.parse(input)
      : action === "download"
        ? hospitalActions.download.parse(input)
        : hospitalActions.ward.parse(input);
  const doctors = wardDoctors(state, month);
  const pending = await missingForMonth(store, state, month);
  const digest = hash(JSON.stringify(doctors));
  const handoff = await store.get(`published:${month}`, meta);
  const publicationToken = hash(
    JSON.stringify([
      month,
      digest,
      handoff?.batchId ?? null,
      handoff?.updatedAt ?? null,
      ...pending,
    ]),
  );
  const history = (await store.get(`ward-history:${month}`, z.array(batchMeta))) ?? [];
  if (action === "ward")
    return {
      doctors,
      ...(pending.length && { pendingContactCount: pending.length }),
      publicationToken,
      revision: state.revision,
      canPublish,
      canDownload,
      legacyHandoff: !!handoff && !handoff.batchId,
      history: history.map((entry) => ({
        batchId: entry.batchId,
        filename: entry.filename,
        contactsFilename: entry.contactsFilename,
        updatedAt: entry.updatedAt,
        publisher: publisherName(entry),
      })),
      handoff:
        handoff?.batchId && handoff.contactsFilename
          ? {
              batchId: handoff.batchId,
              filename: handoff.filename,
              contactsFilename: handoff.contactsFilename,
              updatedAt: handoff.updatedAt,
              publisher: publisherName(handoff),
              stale: pending.length > 0 || handoff.digest !== digest,
            }
          : null,
    };
  if (action === "download") {
    guard(canDownload);
    const { batchId, archive = false } = hospitalActions.download.parse(input);
    if (!archive) {
      requireReviewedContacts(pending, month);
      guard(
        handoff?.batchId === batchId && handoff.digest === digest,
        "This handoff changed. Refresh and download the complete pair again.",
        409,
      );
    }
    const saved = await store.get(`ward-batch:${month}:${batchId}`, batch);
    guard(saved, "This handoff is unavailable. Ask the secretary to publish a new pair.", 404);
    guard(
      hash(Buffer.from(saved.workbook, "base64")) === saved.workbookHash &&
        hash(Buffer.from(saved.contacts, "base64")) === saved.contactsHash,
      "The saved files failed their integrity check. Contact the administrator.",
      409,
    );
    const prefix = archive ? "Historical - " : "";
    return {
      batchId: saved.batchId,
      updatedAt: saved.updatedAt,
      filename: prefix + saved.filename,
      contactsFilename: prefix + saved.contactsFilename,
      workbook: saved.workbook,
      contacts: saved.contacts,
      archived: archive,
    };
  }
  guard(canPublish);
  requireReviewedContacts(pending, month);
  const {
    revision,
    filename,
    workbook,
    contacts,
    acknowledgedUnconfirmed = [],
    unlocatedDoctors = [],
    reviewedFiles,
    publicationToken: confirmedToken,
  } = hospitalActions.publish.parse(input);
  guard(
    confirmedToken === publicationToken,
    "The published handoff or reviewed inputs changed. Review the latest changes before publishing.",
    409,
  );
  // The token covers the current month's complete inputs and previous publication.
  // The shared directory revision also advances for unrelated months and pending requests.
  guard(revision <= state.revision, "Refresh the monthly handoff before publishing.", 409);
  guard(doctors.length, "Register doctors before publishing", 400);
  const codes = new Set(doctors.map((d) => d.corpId));
  guard(
    [...acknowledgedUnconfirmed, ...unlocatedDoctors].every((code) => codes.has(code)),
    "Refresh the doctor list before sharing.",
    409,
  );
  const acknowledged = new Set(acknowledgedUnconfirmed);
  guard(
    doctors.filter((d) => !d.monthConfirmed).every((d) => acknowledged.has(d.corpId)) &&
      unlocatedDoctors.every((code) => acknowledged.has(code)),
    "Confirm monthly participation for doctors without monthly settings or workbook locations.",
    409,
  );
  for (const content of [workbook, contacts]) {
    const bytes = Buffer.from(content, "base64");
    guard(
      bytes.length >= 4 &&
        bytes.length <= 8388608 &&
        bytes.readUInt32LE(0) === 0x04034b50 &&
        bytes.includes(Buffer.from("xl/workbook.xml")) &&
        !bytes.includes(Buffer.from("vbaProject.bin")),
      "Choose a macro-free XLSX up to 8 MiB",
      400,
    );
  }
  const workbookHash = hash(Buffer.from(workbook, "base64"));
  const contactsHash = hash(Buffer.from(contacts, "base64"));
  guard(
    reviewedFiles.workbookHash === workbookHash && reviewedFiles.contactsHash === contactsHash,
    "The files changed after review. Review the pair again before publishing.",
    409,
  );
  const publisher =
    (await store.tx.user.findUnique({ where: { id: actor }, select: { name: true } }))?.name ??
    "A secretary";
  const batchId = randomUUID();
  const suffix = `${month} - ${batchId.slice(0, 8)}`;
  const metadata = {
    batchId,
    filename: `${filename.replace(/\.xlsx$/i, "")} - ${suffix}.xlsx`,
    contactsFilename: `Doctor locations - ${suffix}.xlsx`,
    digest,
    author: actor,
    publisher,
    updatedAt: new Date().toISOString(),
  };
  await store.put(`ward-batch:${month}:${batchId}`, {
    ...metadata,
    workbook,
    contacts,
    workbookHash,
    contactsHash,
    // Legacy archive readers encode an unset choice as In with monthConfirmed=false.
    // The live roster and review digest retain the blank. The handoff uses the same default as the archive.
    doctors: doctors.map((d) =>
      d.participation ? d : { ...d, participation: "In", monthConfirmed: false },
    ),
    acknowledgedUnconfirmed,
    unlocatedDoctors,
  });
  await store.put(`ward-history:${month}`, [...history, metadata]);
  await store.put(`published:${month}`, metadata);
  await store.save(state, actor, "publish", `${month}:${batchId}`);
  return { ok: true, batchId, revision: state.revision };
}
