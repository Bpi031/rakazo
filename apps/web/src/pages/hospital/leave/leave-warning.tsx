import { Trans, useLingui } from "@lingui/react/macro";
import { leaveTypeLabel } from "@rakazo/contracts";

// These are display adapters for the existing warning strings, not rules or approval checks.
const dailyLimit = /^(\d{4}-\d{2}-\d{2}) \/ (Senior|Junior)(?: (.+?))? limit (\d+)$/u;
const monthlyLimit =
  /^(Total|L(?:1[0-2]|[1-9])) limit exceeded \((\d+(?:\.\d+)?) of (\d+(?:\.\d+)?) days\)$/u;
const overlap = /^Overlaps (approved leave|another request) on (\d{4}-\d{2}-\d{2})$/u;
const holiday = /^Spans major holiday starting (\d{4}-\d{2}-\d{2})$/u;
const affectsApproved =
  /^Change (leaves approved weekend dates without a full Friday or Monday|introduces a holiday-span warning for approved leave) \/ (.+)$/u;

export function LeaveWarning({ warning, start }: { warning: string; start: string }) {
  const { t, i18n } = useLingui();
  function date(iso: string) {
    const value = new Date(iso);
    if (!Number.isFinite(value.valueOf())) return iso;
    return new Intl.DateTimeFormat(i18n.locale || "en", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      ...(iso.slice(0, 4) !== start.slice(0, 4) ? { year: "numeric" } : {}),
    }).format(value);
  }

  const daily = dailyLimit.exec(warning);
  if (daily) {
    const [, iso = "", grade, specialty, limit = ""] = daily;
    const when = date(iso);
    const group =
      grade === "Senior"
        ? specialty
          ? t`senior ${specialty} doctors`
          : t`senior doctors`
        : specialty
          ? t`junior ${specialty} doctors`
          : t`junior doctors`;
    return (
      <Trans>
        {when}: leave limit for {group} is {limit}.
      </Trans>
    );
  }

  const monthly = monthlyLimit.exec(warning);
  if (monthly) {
    const [, type = "Total", used = "", limit = ""] = monthly;
    if (type === "Total")
      return (
        <Trans>
          Monthly leave: {used} days (limit {limit}).
        </Trans>
      );
    const label = leaveTypeLabel(type, true);
    return (
      <Trans>
        Monthly {label}: {used} days (limit {limit}).
      </Trans>
    );
  }

  const collision = overlap.exec(warning);
  if (collision) {
    const when = date(collision[2]!);
    return collision[1] === "approved leave" ? (
      <Trans>{when}: overlaps approved leave.</Trans>
    ) : (
      <Trans>{when}: overlaps another request.</Trans>
    );
  }

  const festival = holiday.exec(warning);
  if (festival) {
    const when = date(festival[1]!);
    return <Trans>Leave spans the major holiday starting {when}.</Trans>;
  }
  if (warning === "Weekend without a full Friday or Monday")
    return <Trans>Weekend leave needs a full Friday or Monday.</Trans>;

  const against = affectsApproved.exec(warning);
  if (against) {
    const dates = against[2]!.split(", ").map(date).join(", ");
    return against[1]?.startsWith("leaves") ? (
      <Trans>Approved weekend leave loses its full Friday or Monday: {dates}.</Trans>
    ) : (
      <Trans>Approved leave would span a major holiday: {dates}.</Trans>
    );
  }

  if (warning === "Confirm doctor identity and active status")
    return <Trans>Verify the doctor's identity and active status.</Trans>;
  if (warning === "Doctor missing from directory")
    return <Trans>This doctor is not in the Doctor Contact List.</Trans>;
  return warning;
}
