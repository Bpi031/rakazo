import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { hospitalActions, leaveCategoryCodes, leaveTypeLabel } from "@rakazo/contracts";
import { z } from "zod";
import { leaveBatchInputSchema } from "./leave-batch.js";

export const listLeaveDoctors = {
  name: "list_leave_doctors",
  description:
    "List the active, verified doctor registrations available for leave in a month. Returns doctor ID, Corp ID and name only. Use these exact IDs for leave records; never substitute a different registration with the same Corp ID. Follow nextOffset with pageVersion; restart the lookup if the directory changed.",
  args: z.strictObject({
    month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
    corpId: hospitalActions.proxy.shape.corpId.optional(),
    offset: z.number().int().nonnegative().optional(),
    pageVersion: z.string().min(1).max(64).optional(),
  }),
  readOnly: true,
};

export const submitLeaveBatch = {
  name: "submit_leave_batch",
  description:
    "Prepare structured leave records and ask the person to enter them directly as approved, send them for review, or cancel. The person, not the bot, chooses. Use the same operationId when retrying the identical batch. This only adds new requests and applies a confirmed batch atomically. Parse source files yourself, resolve doctor registrations with list_leave_doctors and do not guess missing leave details. Approval remains subject to the person's permissions and Leave System checks. Report only confirmed results; stop on cancelled or unconfirmed.",
  args: leaveBatchInputSchema.describe(
    `application.type codes: ${leaveCategoryCodes
      .map((code) => `${code} = ${leaveTypeLabel(code, true)}`)
      .join(
        "; ",
      )}. Dates are inclusive. For one date use identical startHalf and endHalf; for multiple dates, use FULL or PM at the start and FULL or AM at the end. L12 requires notes.`,
  ),
  readOnly: false,
};

export const leaveTools: Tool[] = [listLeaveDoctors, submitLeaveBatch].map((tool) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: z.toJSONSchema(tool.args, { io: "input" }) as Tool["inputSchema"],
  annotations: {
    readOnlyHint: tool.readOnly,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}));
