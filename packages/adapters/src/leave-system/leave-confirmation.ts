import type { ToolQuestion, ToolQuestionAnswer, ToolQuestionField } from "@rakazo/contracts";
import {
  checkToolQuestionValues,
  leaveTypeLabel,
  TOOL_QUESTION_REVIEW_MAX,
  ToolQuestionSchema,
} from "@rakazo/contracts";
import { HospitalError } from "../contact-list/hospital-store.js";
import type { LeaveBatchPreviewRow, PreparedLeaveBatch } from "./leave-batch.js";

function rowDetails(row: LeaveBatchPreviewRow, index: number) {
  const entry = row.application;
  return [
    `${index + 1}. ${row.name} (CorpID ${row.corpId})`,
    `Leave: ${leaveTypeLabel(entry.type, true)}`,
    `From: ${entry.start} (${entry.startHalf})`,
    `To: ${entry.end} (${entry.endHalf})`,
    `Excluded dates: ${entry.excludedDates?.join(", ") || "None"}`,
    `Additional reasons: ${entry.additionalReasons?.join(", ") || "None"}`,
    `Notes: ${entry.notes || "None"}`,
    ...row.warnings.map((warning) => `Warning: ${warning}`),
  ].join("\n");
}

/** The same prepared rows that will be committed, not a summary supplied by the bot. */
export function leaveBatchQuestion(plan: PreparedLeaveBatch): ToolQuestion {
  const warnings = plan.rows.filter((row) => row.warnings.length > 0).length;
  const legacy = plan.legacyMonths.length > 0;
  const details = [
    ...(legacy
      ? [
          `Whole-month leave source switch: ${plan.legacyMonths.join(", ")}.`,
          "For every doctor in these months, Ward Assignment will use Leave System instead of Excel. Only approved leave will be shown. Pending entries can therefore leave existing Excel leave out of the roster.",
        ]
      : []),
    ...(!plan.canApprove ? ["Direct entry is unavailable for this batch."] : []),
    ...plan.directIssues.map((issue) => `Row ${issue.row}: ${issue.message}`),
    ...plan.rows.map(rowDetails),
  ].join("\n\n");
  if (details.length > TOOL_QUESTION_REVIEW_MAX)
    throw new HospitalError("This batch is too large to review. Submit smaller batches.", 400);
  const fields: ToolQuestionField[] = [
    {
      type: "review",
      name: "decision",
      label: "Record this batch",
      required: true,
      details,
      options: [
        ...(plan.canApprove ? [{ value: "approved", label: "Direct entry" }] : []),
        { value: "pending", label: "Send for review" },
        { value: "cancel", label: "Cancel" },
      ],
      default: "cancel",
    },
  ];
  if (plan.canApprove && warnings > 0)
    fields.push({
      type: "text",
      name: "reviewReason",
      label: "Approval reason",
      description:
        "Required for direct entry because this batch has warnings. Not needed for review or cancellation.",
      required: false,
      maxLength: 1_200,
    });
  return ToolQuestionSchema.parse({
    source: "Leave System",
    message: [
      `Review all ${plan.rows.length} leave entries before choosing. Direct entry approves them; send for review keeps them pending. Cancel changes nothing.`,
      ...(legacy
        ? [
            `Either entry option switches ${plan.legacyMonths.length} whole month(s) of Ward Assignment from Excel to Leave System. Check the affected months below.`,
          ]
        : []),
      ...(warnings > 0 ? [`${warnings} row(s) have review warnings.`] : []),
      ...(!plan.canApprove
        ? ["Direct entry is unavailable. You can send this batch for review or cancel."]
        : []),
    ].join("\n"),
    fields,
  });
}

/** Only consume the authenticated answer to this question; MCP arguments are not a decision. */
export function readLeaveBatchDecision(
  question: ToolQuestion,
  answer: ToolQuestionAnswer,
): { decision: "approved" | "pending"; reviewReason?: string } | { decision: "cancel" } {
  if (answer.action !== "accept") return { decision: "cancel" };
  const checked = checkToolQuestionValues(question.fields, answer.values);
  if (!checked.ok) return { decision: "cancel" };
  const value = checked.values.decision;
  if (typeof value !== "object" || value === null) return { decision: "cancel" };
  const decision = value.choice;
  if (decision !== "approved" && decision !== "pending") return { decision: "cancel" };
  const reason = checked.values.reviewReason;
  return {
    decision,
    ...(decision === "approved" && typeof reason === "string"
      ? { reviewReason: reason.trim() }
      : {}),
  };
}
