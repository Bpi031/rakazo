import * as z from "zod";
import { doctorCorpId, doctorText } from "./doctor-fields.js";
import type { HospitalDoctor, LeaveRequest } from "./hospital.js";

export const callRequestMonth = z.string().regex(/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/);
export const callRequestDate = z
  .string()
  .regex(/^(19|20|21)\d{2}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "Choose a valid date");

export const callRequestKind = z.enum([
  "no_duty",
  "no_call",
  "no_round",
  "prefer_call",
  "prefer_round",
]);
export type CallRequestKind = z.infer<typeof callRequestKind>;

export const callRequestInput = z.strictObject({
  operationId: z.uuid(),
  corpId: doctorCorpId,
  confirmedName: doctorText.min(1),
  date: callRequestDate,
  kind: callRequestKind,
});
export type CallRequestInput = z.infer<typeof callRequestInput>;

export const callRequestGuestInput = z.strictObject({
  corpId: doctorCorpId,
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  confirmedName: doctorText.min(1),
});
export type CallRequestGuestView = {
  state: "registered" | "unverified";
  corpId: string;
  name: string;
};
export type GuestLeaveView = {
  firstStart?: string;
  doctor: Pick<HospitalDoctor, "id" | "name" | "corpId" | "active" | "verified">;
  requests: LeaveRequest[];
  updatedByManager?: { id: string; submittedAt: string }[];
};

export const callRequestRemovalInput = z.strictObject({
  expectedName: z.string().max(4096),
  expectedGroupIds: z
    .array(z.string().regex(/^[A-Za-z0-9_-]{1,160}$/))
    .min(1)
    .max(1000)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type CallRequestRemovalInput = z.infer<typeof callRequestRemovalInput>;

export const callRequestWithdrawalInput = z.strictObject({
  withdrawalToken: z.string().regex(/^[0-9a-f]{64}$/),
});

const portalUsername = z
  .string()
  .max(160)
  .transform((name) => name.normalize("NFKC").trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(80)
      .refine((name) => !/\p{Cc}/u.test(name)),
  );

const portalPassword = z
  .string()
  .min(12)
  .max(128)
  .refine((password) => !!password.trim());

export const callRequestPortalInput = z.strictObject({ username: portalUsername });
export const callRequestPortalSignInInput = z.strictObject({
  username: portalUsername,
  password: z.string().min(1).max(128),
});
export const callRequestPortalPasswordInput = z.strictObject({
  password: portalPassword.optional(),
});

export interface CallRequestPortal {
  id: string;
  spaceName?: string;
  spaceId: string;
  username: string;
}

export interface CallRequestPortalView {
  portal: CallRequestPortal | null;
}

export interface CallRequestPortalPassword {
  password: string;
}

export interface CallRequestPortalSignIn {
  sessionToken: string;
}

/** The shared portal never receives a roster identifier or the contents of a prior request. */
export interface CallRequestPublicRow {
  name: string;
  submittedAt: string;
}

export interface CallRequestDoctorView {
  state: "registered" | "unverified" | "inactive" | "missing" | "personal" | "conflict";
  name?: string;
}

export interface CallRequestPublicView {
  spaceId: string;
  requests: CallRequestPublicRow[];
}

export interface CallRequestSubmitted {
  request: CallRequestPublicRow & { id: string; date: string; kind: CallRequestKind };
  withdrawalToken: string;
  withdrawn?: boolean;
}

export interface CallRequestRow extends CallRequestPublicRow {
  id: string;
  corpId: string | null;
  date: string;
  kind: CallRequestKind | "other";
  identity?: "inactive" | "unverified" | "missing";
  submittedName?: string;
  legacy?: { shift: string; text: string };
}

export interface CallRequestManagerView {
  spaceId: string;
  month: string;
  requests: CallRequestRow[];
}
