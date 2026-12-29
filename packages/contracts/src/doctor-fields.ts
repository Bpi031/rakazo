import { z } from "zod";

export const doctorCorpId = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_.-]{1,48}$/);
export const doctorText = z
  .string()
  .trim()
  .max(120)
  .regex(/^[^\p{Cc}]*$/u);
