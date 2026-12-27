import { z } from "zod";
import type { CallRequestRow } from "./call-requests.js";
import type { DoctorAccountResults, DoctorCredential } from "./doctor-account.js";
import { doctorAccountActions } from "./doctor-account.js";
import { doctorCorpId as corpId, doctorText as text } from "./doctor-fields.js";
import {
  additionalLeaveReasonsSchema,
  leaveDateRange,
  leaveSettingsSchema,
} from "./hospital-leave-rules.js";

const id = z.string().min(1).max(160);
const email = z.email().max(254).toLowerCase();
const month = z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/);
const revision = z.number().int().nonnegative();
const part = z.enum(["AM", "PM", "FULL"]);
export const hospitalDoctorSchema = z.strictObject({
  id: z.string().max(160),
  corpId,
  name: text.min(1),
  aliases: z.array(text.min(1)).max(60),
  position: text,
  specialty: text,
  email: z.union([email, z.literal("")]),
  senior: z.boolean(),
  employee: z.boolean(),
  rotating: z.boolean().optional(),
  verified: z.boolean(),
  active: z.boolean(),
});
export type HospitalDoctor = z.infer<typeof hospitalDoctorSchema>;
const participation = z.enum(["In", "Out1", "Out2"]);
export const monthlyDoctor = z.strictObject({
  team: text,
  priority: text,
  eligibleCall: text,
  participation: participation.or(z.literal("")),
});
export type MonthlyDoctor = z.infer<typeof monthlyDoctor>;
// Only apply this when interpreting a roster. An omitted field in an edit must stay omitted.
export function rosterParticipation(value: MonthlyDoctor["participation"] | undefined) {
  return value || "In";
}
export const emptyMonthlyDoctor: Readonly<MonthlyDoctor> = {
  team: "",
  priority: "",
  eligibleCall: "",
  participation: "",
};
export type HospitalPlannedLeave = null | { date: string; part: "AM" | "PM" | "FULL" }[];
export type HospitalWardDoctor = MonthlyDoctor &
  Pick<HospitalDoctor, "corpId" | "name" | "aliases" | "position" | "specialty" | "senior"> & {
    monthConfirmed?: boolean;
  };
export type HospitalWardBatch = {
  batchId: string;
  filename: string;
  contactsFilename: string;
  updatedAt: string;
  publisher?: string;
};
export type HospitalWardView = {
  publicationToken: string;
  pendingContactCount?: number;
  canPublish: boolean;
  canDownload: boolean;
  doctors: HospitalWardDoctor[];
  handoff: null | (HospitalWardBatch & { stale: boolean });
  history?: HospitalWardBatch[];
  legacyHandoff?: boolean;
  revision: number;
};
const storedEntry = z
  .strictObject({
    type: z.string().regex(/^L([1-9]|1[012])$/),
    start: z.iso.date(),
    end: z.iso.date(),
    startHalf: part,
    endHalf: part,
    excludedDates: z.array(z.iso.date()).max(367).optional(),
    notes: z.string().trim().max(1200),
  })
  .refine(
    (x) =>
      leaveDateRange(x.start, x.end).length > 0 &&
      (!x.excludedDates ||
        (new Set(x.excludedDates).size === x.excludedDates.length &&
          x.excludedDates.every((day) => day >= x.start && day <= x.end))) &&
      (x.type !== "L12" || !!x.notes) &&
      (x.start === x.end ? x.startHalf === x.endHalf : x.startHalf !== "AM" && x.endHalf !== "PM"),
    "Check dates, half days and leave details",
  );
const entry = storedEntry.safeExtend({
  additionalReasons: additionalLeaveReasonsSchema.optional(),
});
export type LeaveEntry = z.infer<typeof entry>;
export type HospitalApprovedLeave = {
  id: string;
  doctorId: string;
  period: Omit<LeaveEntry, "notes" | "additionalReasons">;
};
export type HospitalLeaveCalendarDoctor = Pick<
  HospitalDoctor,
  "id" | "corpId" | "name" | "active" | "position" | "senior"
>;
export type LeaveVersion = LeaveEntry & {
  version: number;
  status: "pending" | "approved" | "declined";
  submittedAt: string;
  reviewedAt?: string;
  reason?: string;
  decisionWarnings?: string[];
  decisionRulesVersion?: string;
};
export type LeaveRequest = { id: string; doctorId: string; versions: LeaveVersion[] };
export const leaveRequestSchema = z.object({
  id,
  doctorId: id,
  versions: z
    .array(
      storedEntry.safeExtend({
        version: z.number().int().positive(),
        status: z.enum(["pending", "approved", "declined"]),
        submittedAt: id,
        reviewedAt: id.optional(),
        reason: z.string().optional(),
        decisionWarnings: z.array(z.string()).optional(),
        decisionRulesVersion: z.string().optional(),
      }),
    )
    .min(1),
});
const spaceId = id;
const session = { spaceId };
const change = {
  entry,
  requestId: id.optional(),
  expectedVersion: z.number().int().positive().optional(),
  operationId: z.uuid(),
};
function hasLeaveTarget(input: { requestId?: string; expectedVersion?: number }) {
  return (input.requestId === undefined) === (input.expectedVersion === undefined);
}
export const guestLeaveApplication = z.strictObject(change).refine(hasLeaveTarget);
const file = z.string().min(4).max(11184812);
export const contactChange = z.strictObject({
  corpId,
  resetPassword: z.literal(true).optional(),
  name: text.min(1).optional(),
  alias: text.min(1).optional(),
  position: text.min(1).optional(),
  specialty: text.min(1).optional(),
  email: email.optional(),
  team: text.min(1).optional(),
  priority: text.min(1).optional(),
  eligibleCall: text.min(1).optional(),
  participation: participation.optional(),
});
export type ContactChange = z.infer<typeof contactChange>;
export const contactChatRequest = z.strictObject({
  owner: id,
  generation: z.number().int().positive(),
  runId: id,
  revision,
  month: month.optional(),
  artifactId: id.optional(),
  fileName: z.string().min(1).max(512).optional(),
  changes: z.array(contactChange).min(1).max(100).optional(),
  repeatPrevious: z.literal(true).optional(),
  // Private worker-to-API record. Older pending requests only carry revision.
  reviewBasis: z.union([z.uuid(), z.hex().length(64)]).optional(),
});
export type ContactChatRequest = z.infer<typeof contactChatRequest>;
export type ContactField = Exclude<keyof ContactChange, "corpId" | "resetPassword">;
export type ContactProposal = {
  draftId: string;
  reviewKey: string;
  source: "excel" | "bot";
  month: string;
  revision: number;
  rows: {
    corpId: string;
    name: string;
    isNew: boolean;
    blocked?: boolean;
    accountOnly?: boolean;
    account?: "guest" | "personal" | "unissued";
    resetPassword?: boolean;
    fields: { field: ContactField; before: string; after: string }[];
  }[];
  monthly?: { status: "record" | "incomplete" | "historical"; repeatFrom?: string };
  missing: { corpId: string; name: string; consecutive?: number; deactivateId?: string }[];
  returned: { corpId: string; name: string }[];
};
const workbook = z.strictObject({
  month,
  revision,
  scope: z.enum(["full", "partial"]).optional(),
  changes: z
    .array(contactChange.omit({ email: true, resetPassword: true }))
    .min(1)
    .max(1000),
  skippedCodes: z.array(corpId).max(1000),
  // Older importers cannot distinguish a clean sheet from rows missing a Corp ID.
  skippedCount: z.number().int().nonnegative().optional(),
});
export const hospitalActions = {
  ...doctorAccountActions,
  prepareContacts: workbook,
  repeatContacts: z.strictObject({ month, revision }),
  chatContacts: z.strictObject({
    requestId: z.uuid(),
    messageId: id,
    workbook: workbook.optional(),
  }),
  confirmContacts: z.strictObject({
    requestId: z.uuid().optional(),
    draftId: z.uuid(),
    reviewKey: z.uuid(),
    deactivate: z.array(id).max(1000).optional(),
    selections: z
      .array(
        z.strictObject({
          corpId,
          fields: z.array(contactChange.omit({ corpId: true, resetPassword: true }).keyof()).max(9),
          resetPassword: z.literal(true).optional(),
          rotating: z.boolean().optional(),
        }),
      )
      .max(1000),
  }),
  resolveAbsent: z.strictObject({
    revision,
    month,
    doctorId: id,
    decision: z.enum(["keep", "Out1", "Out2"]),
  }),
  appStatus: z.strictObject({}),
  installApp: z.strictObject({}),
  uninstallApp: z.strictObject({}),
  logout: z.strictObject(session),
  mine: z.strictObject(session),
  apply: z.strictObject({ ...session, ...change }).refine(hasLeaveTarget),
  permissions: z.strictObject({}),
  directory: z.strictObject({ month }),
  saveDoctor: z.strictObject({
    revision,
    doctor: hospitalDoctorSchema,
    base: hospitalDoctorSchema.optional(),
  }),
  saveMonth: z.strictObject({
    revision,
    month,
    doctorId: id,
    fields: monthlyDoctor,
    explicitParticipation: z.literal(true).optional(),
    base: monthlyDoctor.nullable().optional(),
  }),
  resolve: z.strictObject({ revision, keep: id, other: id, merge: z.boolean() }),
  leave: z.strictObject({ month }),
  plannedLeave: z.strictObject({ month }),
  supplement: z.strictObject({ month }),
  proxy: z.strictObject({ doctorId: id.optional(), corpId, ...change }).refine(hasLeaveTarget),
  proxyDoctors: z.strictObject({}),
  review: z.strictObject({
    id,
    version: z.number().int().positive(),
    decision: z.enum(["approved", "declined"]),
    reason: z.string().max(1200),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  settings: z.strictObject({
    settings: leaveSettingsSchema,
    rulesVersion: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  ward: z.strictObject({ month }),
  publish: z.strictObject({
    month,
    revision,
    publicationToken: z.string().regex(/^[a-f0-9]{64}$/),
    reviewedFiles: z.strictObject({
      workbookHash: z.string().regex(/^[a-f0-9]{64}$/),
      contactsHash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    filename: z
      .string()
      .max(220)
      .regex(/^[^\\/\p{Cc}]+\.xlsx$/iu),
    workbook: file,
    contacts: file,
    acknowledgedUnconfirmed: z.array(corpId).max(10000).optional(),
    unlocatedDoctors: z.array(corpId).max(10000).optional(),
  }),
  download: z.strictObject({ month, batchId: id, archive: z.boolean().optional() }),
  access: z.strictObject({
    revision,
    role: z.enum(["maintainer", "approver", "manager", "secretary", "roster", "none"]),
    userId: id,
  }),
};
export type HospitalAction = keyof typeof hospitalActions;
export type HospitalInput<K extends HospitalAction> = z.input<(typeof hospitalActions)[K]>;
export type HospitalAccess =
  | "maintainer"
  | "approver"
  | "manager"
  | "secretary"
  | "roster"
  | "none";
export type DirectoryView = {
  doctors: HospitalDoctor[];
  plannedLeave: Record<string, HospitalPlannedLeave>;
  monthly: Record<string, MonthlyDoctor>;
  duplicates: [string, string][];
  revision: number;
  spaceId: string;
  canEdit: boolean;
  canSchedule: boolean;
  canManageDirectory?: boolean;
  passwordReviewKeys?: Record<string, string>;
  archivedDoctorIds?: string[];
  missingDoctors?: string[];
  repeatFrom?: string;
  members: { userId: string; name: string; role: HospitalAccess }[];
};
export type HospitalAppStatus = {
  installed: boolean;
  canManage: boolean;
  canManageDutyRequests: boolean;
};
type Results = DoctorAccountResults & {
  supplement: {
    directory: {
      spaceId: string;
      doctors: Pick<
        HospitalDoctor,
        "id" | "corpId" | "name" | "position" | "active" | "verified"
      >[];
      monthly: Record<string, Pick<MonthlyDoctor, "team" | "priority" | "participation">>;
    };
    leave: { spaceId: string; entries: HospitalApprovedLeave[] };
    duty: {
      spaceId: string;
      month: string;
      requests: Pick<CallRequestRow, "corpId" | "date" | "kind" | "identity">[];
    };
  };
  prepareContacts: ContactProposal;
  repeatContacts: ContactProposal;
  chatContacts: ContactProposal;
  confirmContacts: {
    updated: number;
    issued: DoctorCredential[];
    pending: number;
    deactivated?: number;
    monthRecorded?: boolean;
  };
  appStatus: HospitalAppStatus;
  installApp: HospitalAppStatus;
  uninstallApp: HospitalAppStatus;
  mine: { firstStart?: string; doctor: HospitalDoctor; requests: LeaveRequest[] };
  permissions: {
    directory: boolean;
    leave: boolean;
    plannedLeave: boolean;
    ward: boolean;
    canProxy: boolean;
    canReview: boolean;
  };
  directory: DirectoryView;
  proxyDoctors: { doctors: Pick<HospitalDoctor, "id" | "corpId" | "name">[] };
  leave: {
    rulesVersion: string;
    checks: Record<string, string[]>;
    proposalChecks: Record<string, string[]>;
    reviewTokens: Record<string, string>;
    duplicateCount: number;
    canEdit: boolean;
    doctors: HospitalDoctor[];
    requests: LeaveRequest[];
    settings: z.infer<typeof leaveSettingsSchema>;
    spaceId: string;
  };
  plannedLeave: {
    spaceId: string;
    /** Only dates in the requested month, not the private approval settings. */
    holidays?: string[];
    doctors: HospitalLeaveCalendarDoctor[];
    entries: HospitalApprovedLeave[];
  };
  ward: HospitalWardView;
  publish: { ok: true; batchId: string; revision: number };
  download: HospitalWardBatch & {
    workbook: string;
    contacts: string;
    archived: boolean;
  };
};
export type HospitalResult<K extends HospitalAction> = K extends keyof Results
  ? Results[K]
  : { ok: true };
