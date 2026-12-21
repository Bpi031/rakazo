import type { CallRequestRow } from "@rakazo/contracts";
export function submissionTime(
  rows: readonly Pick<CallRequestRow, "submittedAt">[],
  locale: string,
) {
  const minute = new Set(rows.map((row) => row.submittedAt.slice(0, 16))).size < rows.length;
  const second =
    minute && new Set(rows.map((row) => row.submittedAt.slice(0, 19))).size < rows.length;
  return new Intl.DateTimeFormat(locale || "en", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(minute ? { second: "2-digit" as const } : {}),
    ...(second ? { fractionalSecondDigits: 3 as const } : {}),
  });
}
