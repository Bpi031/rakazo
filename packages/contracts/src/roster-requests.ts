import * as z from "zod";
export const rosterMonth = z.string().regex(/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/u);
const rosterDate = z
  .string()
  .regex(/^(19|20|21)\d{2}-\d{2}-\d{2}$/u)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "Choose a valid date");
export const rosterKind = z.enum([
  "no_duty",
  "no_call",
  "no_round",
  "prefer_call",
  "prefer_round",
  "leave",
]);
export const rosterEmailKind = z.enum(["invite", "monthly"]);
export const rosterReviewStatus = z.enum(["unreviewed", "pending", "approved", "declined"]);
export const rosterToken = z.string().regex(/^[a-f0-9]{64}$/);
export const rosterCode = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[A-Za-z0-9_.-]+$/u);
export const rosterId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/u);

export const rosterDoctor = z.strictObject({
  code: rosterCode,
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((name) => !/\p{Cc}/u.test(name)),
  email: z
    .email()
    .max(254)
    .transform((email) => email.toLowerCase()),
});
export const rosterDoctors = z.strictObject({ doctors: z.array(rosterDoctor).min(1).max(500) });
export const rosterWindow = z.strictObject({ month: rosterMonth, closesAt: z.iso.datetime() });
export const rosterMailSelection = z.strictObject({
  month: rosterMonth,
  kind: rosterEmailKind,
  code: rosterCode.optional(),
});
export const rosterMailConfirm = rosterMailSelection.extend({ receipt: rosterToken });
export const rosterReview = z.strictObject({ status: z.enum(["approved", "declined"]) });
export const rosterDoctorAccess = z.strictObject({ active: z.boolean() });
export const rosterRegistration = z.strictObject({
  token: rosterToken,
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9_.-]{2,47}$/u),
  password: z
    .string()
    .min(12)
    .max(128)
    .refine((password) => password.trim().length >= 12),
});
export const rosterPasswordSignIn = z.strictObject({
  username: rosterRegistration.shape.username,
  password: z.string().min(1).max(128),
});
export const rosterCredentials = rosterRegistration.pick({ token: true });
export const ROSTER_MONTHLY_REQUEST_LIMIT = 5;
export const ROSTER_REQUEST_COMMENT_LIMIT = 500;
const rosterRequestDraft = z.strictObject({
  kind: rosterKind,
  date: rosterDate,
  endDate: rosterDate.optional(),
  comment: z
    .string()
    .max(ROSTER_REQUEST_COMMENT_LIMIT)
    .transform((text) => text.replace(/\r\n?/gu, "\n").trim())
    .refine((text) => !/\p{Cc}/u.test(text.replace(/[\n\t]/gu, "")), "Use plain text")
    .optional(),
});
export type RosterRequestDraft = z.infer<typeof rosterRequestDraft>;

function datesInMonth(month: string, { kind, date, endDate }: RosterRequestDraft) {
  return (
    date.startsWith(`${month}-`) &&
    (endDate === undefined ||
      (kind === "leave" && endDate.startsWith(`${month}-`) && endDate >= date))
  );
}

export const rosterSubmission = rosterRequestDraft
  .extend({ month: rosterMonth })
  .refine((input) => datesInMonth(input.month, input), "Choose dates within the selected month");
export const rosterSubmissionBatch = z
  .strictObject({
    month: rosterMonth,
    requests: z.array(rosterRequestDraft).min(1).max(ROSTER_MONTHLY_REQUEST_LIMIT),
  })
  .superRefine(({ month, requests }, ctx) => {
    requests.forEach((request, index) => {
      if (!datesInMonth(month, request))
        ctx.addIssue({
          code: "custom",
          path: ["requests", index, "date"],
          message: "Choose dates within the selected month",
        });
    });
  });

export type RosterMailSelection = z.infer<typeof rosterMailSelection>;
export interface RosterRequestItem {
  id: string;
  doctorCode: string | null;
  name: string;
  kind: z.infer<typeof rosterKind> | "other";
  date: string;
  endDate: string | null;
  status: z.infer<typeof rosterReviewStatus>;
}
export interface RosterPrivateRequestItem extends RosterRequestItem {
  comment: string | null;
}
export type RosterDeclineEmail =
  | "not_requested"
  | "pending"
  | "accepted"
  | "expired"
  | "unavailable";

export interface RosterManagerRequestItem extends RosterPrivateRequestItem {
  rejectionEmail: RosterDeclineEmail;
}
export interface RosterManagerView {
  month: string;
  closesAt: string | null;
  emailEnabled: boolean;
  connectorEnabled: boolean;
  doctors: {
    id: string;
    code: string;
    name: string;
    email: string;
    active: boolean;
    registered: boolean;
    invitation: "not_sent" | "pending" | "sent" | "expired";
    monthlyLink: "not_sent" | "pending" | "sent" | "expired";
    requests: number;
    approved: number;
  }[];
  requests: RosterManagerRequestItem[];
  conflicts: { doctorCode: string; requestIds: [string, string] }[];
  batches: { id: string; count: number; sent: boolean; canRetry: boolean }[];
}
export interface RosterDoctorView {
  name: string;
  windows: { month: string; closesAt: string }[];
  requests: RosterPrivateRequestItem[];
  onCallCounts: { date: string; count: number }[];
}
export interface RosterMailPreview {
  receipt: string;
  recipients: { code: string; name: string; email: string }[];
  expiresAt: string;
  moreEligible: boolean;
}
