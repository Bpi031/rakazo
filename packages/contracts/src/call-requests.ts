import * as z from "zod";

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
  name: z
    .string()
    .max(240)
    .transform((name) => name.normalize("NFKC").trim().replace(/\s+/gu, " "))
    .pipe(
      z
        .string()
        .min(1)
        .max(120)
        .refine((name) => {
          for (const character of name) {
            const code = character.codePointAt(0)!;
            if (code < 32 || (code >= 127 && code <= 159)) return false;
          }
          return true;
        }),
    ),
  date: callRequestDate,
  kind: callRequestKind,
});
export type CallRequestInput = z.infer<typeof callRequestInput>;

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

/** Opaque row ID is for display correlation only; it grants no access to the request. */
export interface CallRequestPublicRow {
  id: string;
  name: string;
  submittedAt: string;
}

export interface CallRequestPublicView {
  requests: CallRequestPublicRow[];
}

export interface CallRequestSubmitted {
  request: CallRequestPublicRow & { date: string; kind: CallRequestKind };
  withdrawalToken: string;
}

export interface CallRequestRow extends CallRequestPublicRow {
  date: string;
  kind: CallRequestKind | "other";
  legacy?: { shift: string; text: string };
}

export interface CallRequestManagerView {
  spaceId: string;
  month: string;
  requests: CallRequestRow[];
}
