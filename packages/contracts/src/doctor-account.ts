import { z } from "zod";
import type { CallRequestSubmitted } from "./call-requests.js";
import { callRequestInput } from "./call-requests.js";
import { doctorCorpId } from "./doctor-fields.js";

const id = z.string().min(1).max(160);
const spaceId = id;

export const doctorAccountActions = {
  doctorLogin: z.strictObject({
    spaceId,
    corpId: doctorCorpId,
    password: z.string().min(1).max(128),
  }),
  doctorPassword: z.strictObject({
    spaceId,
    password: z
      .string()
      .min(12)
      .max(128)
      .refine((value) => !!value.trim()),
  }),
  resetDoctorPassword: z.strictObject({
    doctorId: id,
    revision: z.number().int().nonnegative(),
    reviewKey: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
  doctorDuties: z.strictObject({ spaceId }),
  submitDuty: callRequestInput.extend({ spaceId }),
  withdrawDuty: z.strictObject({ spaceId, id }),
};

export type DoctorCredential = { doctorId: string; corpId: string; password: string };
export type DoctorAccountResults = {
  doctorLogin: { mustChange: boolean; doctorId: string };
  doctorPassword: { ok: true };
  resetDoctorPassword: DoctorCredential;
  doctorDuties: { requests: CallRequestSubmitted["request"][] };
  submitDuty: Pick<CallRequestSubmitted, "request" | "withdrawn">;
  withdrawDuty: { ok: true };
};
