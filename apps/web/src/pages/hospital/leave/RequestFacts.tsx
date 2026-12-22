import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { LeaveVersion } from "@rakazo/contracts";
import { leaveDays, leaveReasonKey, leaveTypeLabel } from "@rakazo/contracts";
import { ArrowRight } from "lucide-react";
import { leaveDateSegments } from "./leave-date-label";
import { isFullLeaveCancellation } from "./request-editor";

function ChangeArrow() {
  return (
    <ArrowRight
      size={14}
      aria-hidden="true"
      className="mt-0.5 shrink-0 text-muted-foreground rtl:rotate-180"
    />
  );
}

function RequestPeriod({
  entry,
  holidays,
  period,
  comparedTo,
  newRequest = false,
}: {
  entry: LeaveVersion;
  holidays: readonly string[];
  period: "current" | "request";
  comparedTo?: LeaveVersion;
  newRequest?: boolean;
}) {
  const { i18n } = useLingui();
  const cancelled = isFullLeaveCancellation(entry);
  const days = leaveDays(entry, holidays);
  const colored = !!comparedTo || newRequest;
  return (
    <div
      data-leave-period={period}
      className={
        !colored
          ? "min-w-0"
          : period === "current"
            ? "min-w-0 text-destructive"
            : "min-w-0 text-success"
      }
    >
      {comparedTo && (
        <span className="sr-only">
          {period === "current" ? (
            <Trans>Currently in effect</Trans>
          ) : (
            <Trans>Requested change</Trans>
          )}
        </span>
      )}
      {cancelled && (
        <span className="font-medium">
          <Trans>Cancel leave</Trans>{" "}
        </span>
      )}
      {(!cancelled || !comparedTo) && (
        <span className="inline-flex flex-wrap items-baseline gap-x-2">
          <span>
            {leaveDateSegments(entry, i18n.locale, comparedTo).map((part) =>
              part.emphasis ? (
                <strong className="font-bold" key={part.emphasis}>
                  {part.text}
                </strong>
              ) : (
                part.text
              ),
            )}
          </span>
          {!cancelled && (
            <span
              className={
                colored
                  ? "whitespace-nowrap text-body-sm"
                  : "whitespace-nowrap text-body-sm text-muted-foreground"
              }
            >
              (<Plural value={days} one="# day" other="# days" />)
            </span>
          )}
        </span>
      )}
    </div>
  );
}

function reasonsFor(entry: LeaveVersion) {
  const primary = leaveReasonKey(leaveTypeLabel(entry.type));
  return (entry.additionalReasons ?? []).filter((reason) => leaveReasonKey(reason) !== primary);
}

function sameValues(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value) => right.includes(value));
}

export function RequestFacts({
  entry,
  current,
  holidays,
  newRequest,
}: {
  entry: LeaveVersion;
  current?: LeaveVersion;
  holidays: readonly string[];
  newRequest: boolean;
}) {
  const compare =
    current &&
    (isFullLeaveCancellation(entry) ||
      entry.start !== current.start ||
      entry.end !== current.end ||
      entry.startHalf !== current.startHalf ||
      entry.endHalf !== current.endHalf ||
      leaveDays(entry, holidays) !== leaveDays(current, holidays));
  const kind = leaveTypeLabel(entry.type, true);
  const previousKind =
    current && current.type !== entry.type ? leaveTypeLabel(current.type, true) : undefined;
  const reasons = reasonsFor(entry);
  const previousReasons = current ? reasonsFor(current) : [];
  const reasonsChanged =
    !!current && !sameValues(reasons.map(leaveReasonKey), previousReasons.map(leaveReasonKey));
  const excluded = entry.excludedDates ?? [];
  const beforeExcluded = current?.excludedDates ?? [];
  const exclusionsChanged = !!current && !sameValues(excluded, beforeExcluded);
  return (
    <div className="space-y-0.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {compare && (
          <RequestPeriod entry={current} holidays={holidays} period="current" comparedTo={entry} />
        )}
        <div className="flex min-w-0 items-baseline gap-2">
          {compare && <ChangeArrow />}
          <RequestPeriod
            entry={entry}
            holidays={holidays}
            period="request"
            comparedTo={compare ? current : undefined}
            newRequest={newRequest}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-body-sm text-muted-foreground">
        {previousKind && <span className="text-destructive">{previousKind}</span>}
        <span className="inline-flex min-w-0 items-baseline gap-2">
          {previousKind && <ChangeArrow />}
          <span className={previousKind ? "text-success" : undefined}>{kind}</span>
        </span>
        {!reasonsChanged && !!reasons.length && (
          <span className="break-words">{reasons.join(" + ")}</span>
        )}
      </div>
      {reasonsChanged && (
        <details className="text-body-sm">
          <summary className="cursor-pointer text-muted-foreground">
            <Trans>Additional reasons changed</Trans>
          </summary>
          <div className="mt-1 flex items-baseline gap-2 break-words">
            <span className="min-w-0 text-destructive">
              {previousReasons.join(" + ") || <Trans>None</Trans>}
            </span>
            <ChangeArrow />
            <span className="min-w-0 text-success">
              {reasons.join(" + ") || <Trans>None</Trans>}
            </span>
          </div>
        </details>
      )}
      {!isFullLeaveCancellation(entry) && (exclusionsChanged || !!excluded.length) && (
        <details className="text-body-sm">
          <summary className="cursor-pointer text-muted-foreground">
            {exclusionsChanged ? (
              <Trans>Excluded dates changed</Trans>
            ) : (
              <Trans>Excluded dates</Trans>
            )}
          </summary>
          <div className="mt-1 flex items-baseline gap-2 break-words">
            {exclusionsChanged && (
              <>
                <span className="min-w-0 text-destructive">
                  {beforeExcluded.join(", ") || <Trans>None</Trans>}
                </span>
                <ChangeArrow />
              </>
            )}
            <span className={exclusionsChanged ? "min-w-0 text-success" : "min-w-0"}>
              {excluded.join(", ") || <Trans>None</Trans>}
            </span>
          </div>
        </details>
      )}
    </div>
  );
}
