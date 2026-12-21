import { z } from "zod";
import {
  additionalLeaveReasonsSchema,
  leaveDateRange,
  leaveSettingsSchema,
} from "./hospital-leave-rules.js";

const id = z.string().min(1).max(160);
const text = z
  .string()
  .trim()
  .max(120)
  .regex(/^[^\p{Cc}]*$/u);
const email = z.email().max(254).toLowerCase();
const corpId = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_.-]{1,48}$/);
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
  verified: z.boolean(),
  active: z.boolean(),
});
export type HospitalDoctor = z.infer<typeof hospitalDoctorSchema>;
export const monthlyDoctor = z.strictObject({
  team: text,
  priority: text,
  eligibleCall: text,
  participation: z.enum(["In", "Out1", "Out2"]),
});
export type MonthlyDoctor = z.infer<typeof monthlyDoctor>;
export type HospitalPlannedLeave = null | { date: string; part: "AM" | "PM" | "FULL" }[];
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
export const hospitalActions = {
  sendCode: z.strictObject({ spaceId, email, corpId: corpId.optional() }),
  verifyCode: z.strictObject({ spaceId, email, code: z.string().regex(/^\d{6}$/) }),
  register: z.strictObject({
    spaceId,
    corpId: corpId.optional(),
    alias: text.min(1),
    employee: z.boolean(),
  }),
  logout: z.strictObject(session),
  mine: z.strictObject(session),
  apply: z.strictObject({ ...session, ...change }),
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
    base: monthlyDoctor.nullable().optional(),
  }),
  resolve: z.strictObject({ revision, keep: id, other: id, merge: z.boolean() }),
  leave: z.strictObject({ month }),
  plannedLeave: z.strictObject({ month }),
  proxy: z.strictObject({ corpId, ...change }),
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
  members: { userId: string; name: string; role: HospitalAccess }[];
};
type Results = {
  verifyCode: { ok: true; needsRegistration: boolean };
  mine: { doctor: HospitalDoctor; requests: LeaveRequest[] };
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
};
export type HospitalResult<K extends HospitalAction> = K extends keyof Results
  ? Results[K]
  : { ok: true };
