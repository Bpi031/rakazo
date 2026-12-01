import type {
  RosterDeclineEmail,
  RosterDoctorView,
  RosterManagerRequestItem,
  RosterPrivateRequestItem,
  RosterRequestItem,
} from "@rakazo/contracts";
import { rosterMonth } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@rakazo/ui-web/components/ui/tooltip";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Mail, X } from "lucide-react";
import { useId, useMemo, useState } from "react";

const week = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const monthFormat = new Intl.DateTimeFormat("en-HK", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const dayFormat = new Intl.DateTimeFormat("en-HK", { dateStyle: "full", timeZone: "UTC" });
const dateAt = (value: string) => new Date(`${value}T00:00:00Z`);

export function adjacentRosterMonth(
  month: string,
  direction: -1 | 1,
  available?: readonly string[],
) {
  if (available) {
    const index = available.indexOf(month);
    return index < 0 ? undefined : available[index + direction];
  }
  const [year, index] = month.split("-").map(Number) as [number, number];
  const next = new Date(Date.UTC(year, index - 1 + direction, 1)).toISOString().slice(0, 7);
  return rosterMonth.safeParse(next).data;
}

export function calendarDays(month: string) {
  const [year, index] = month.split("-").map(Number) as [number, number];
  const start = new Date(Date.UTC(year, index - 1, 1));
  const head = (start.getUTCDay() + 6) % 7;
  const length = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return Array.from({ length: Math.ceil((head + length) / 7) * 7 }, (_, offset) => {
    const day = offset - head + 1;
    return {
      day,
      inMonth: day > 0 && day <= length,
      date: new Date(Date.UTC(year, index - 1, day)).toISOString().slice(0, 10),
    };
  });
}

export function requestsByDay<T extends RosterRequestItem>(
  days: ReturnType<typeof calendarDays>,
  requests: readonly T[],
) {
  const daily = new Map<string, T[]>();
  for (const item of days) {
    if (!item.inMonth) continue;
    daily.set(
      item.date,
      requests.filter((row) => appliesOnDate(row, item.date)),
    );
  }
  return daily;
}

function appliesOnDate(row: RosterRequestItem, date: string) {
  return row.date <= date && date <= (row.endDate ?? row.date);
}

const noRows: RosterPrivateRequestItem[] = [];
const noCounts: RosterDoctorView["onCallCounts"] = [];

type Kind = RosterRequestItem["kind"];
type Status = RosterRequestItem["status"];
type View = {
  kindLabels: Record<Kind, string>;
  statusLabels: Record<Status, string>;
} & (
  | {
      mode: "doctor";
      counts: RosterDoctorView["onCallCounts"];
      ownRequests: RosterPrivateRequestItem[];
    }
  | {
      mode: "manager";
      requests: RosterManagerRequestItem[];
      declineEmailLabels: Record<RosterDeclineEmail, string>;
      canSendEmail: boolean;
      onReview: (id: string, status: "approved" | "declined") => void;
      onRetryEmail: (id: string) => void;
    }
);

const markerColor: Record<Kind, string> = {
  leave: "text-emerald-600 dark:text-emerald-400",
  no_call: "text-rose-600 dark:text-rose-400",
  no_duty: "text-amber-600 dark:text-amber-400",
  no_round: "text-violet-600 dark:text-violet-400",
  prefer_call: "text-sky-600 dark:text-sky-400",
  prefer_round: "text-teal-600 dark:text-teal-400",
  other: "text-slate-500 dark:text-slate-300",
};

const markerStatus: Record<Status, string> = {
  pending: "border border-current",
  approved: "bg-current",
  declined: "border border-current opacity-75",
  unreviewed: "border border-dashed border-current",
};
const markerPriority: Status[] = ["pending", "approved", "declined", "unreviewed"];

export function requestMarkersForDay(rows: readonly RosterRequestItem[]) {
  const byKind = new Map<Kind, Status>();
  for (const { kind, status } of rows) {
    const current = byKind.get(kind);
    if (!current || markerPriority.indexOf(status) < markerPriority.indexOf(current))
      byKind.set(kind, status);
  }
  return [...byKind.entries()];
}

function RequestMarker({ kind, status = "approved" }: { kind?: Kind; status?: Status }) {
  return (
    <span
      aria-hidden="true"
      data-request-status={status}
      className={`inline-grid size-2.5 shrink-0 place-items-center rounded-full ${kind ? markerColor[kind] : "text-muted-foreground"} ${markerStatus[status]}`}
    >
      {status === "pending" && <span className="size-[3px] rounded-full bg-current" />}
    </span>
  );
}

export function RequestCalendar({
  month,
  view,
  onMonthChange,
  availableMonths,
  disabled,
  loading,
}: {
  month: string;
  view: View;
  onMonthChange: (month: string) => void;
  availableMonths?: readonly string[];
  disabled?: boolean;
  loading?: boolean;
}) {
  const heading = useId();
  const days = useMemo(() => calendarDays(month), [month]);
  const requests = view.mode === "manager" ? view.requests : view.ownRequests;
  const counts = view.mode === "doctor" ? view.counts : noCounts;
  const daily = useMemo(() => requestsByDay(days, requests), [days, requests]);
  const tally = useMemo(() => new Map(counts.map(({ date, count }) => [date, count])), [counts]);
  const [picked, setPicked] = useState<string | null>(null);
  const countAt = (date: string) =>
    view.mode === "manager" ? (daily.get(date)?.length ?? 0) : (tally.get(date) ?? 0);
  const selected = picked?.startsWith(`${month}-`)
    ? picked
    : (days.find(
        (entry) => entry.inMonth && (countAt(entry.date) > 0 || daily.get(entry.date)?.length),
      )?.date ?? `${month}-01`);
  const dayRows = daily.get(selected) ?? noRows;
  const managerDayRows =
    view.mode === "manager" ? view.requests.filter((row) => appliesOnDate(row, selected)) : [];
  const markedKinds =
    view.mode === "doctor" ? [...new Set([...daily.values()].flat().map(({ kind }) => kind))] : [];
  const markedStatuses =
    view.mode === "doctor"
      ? markerPriority.filter((status) =>
          [...daily.values()].some((rows) => rows.some((row) => row.status === status)),
        )
      : [];
  const noun = view.mode === "manager" ? "request" : "on-call request";
  const countLabel = (count: number) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  const previous = adjacentRosterMonth(month, -1, availableMonths);
  const next = adjacentRosterMonth(month, 1, availableMonths);

  return (
    <section aria-labelledby={heading} className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={heading} className="flex items-center gap-2 font-medium">
          <CalendarDays size={17} aria-hidden="true" />
          {view.mode === "manager" ? "Request calendar" : "On-call request calendar"}
        </h2>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Previous month"
            title="Previous month"
            disabled={disabled || !previous}
            onClick={() => {
              if (previous) onMonthChange(previous);
            }}
          >
            <ChevronLeft size={17} aria-hidden="true" />
          </Button>
          <span
            aria-live="polite"
            aria-atomic="true"
            className="min-w-28 text-center text-sm tabular-nums text-muted-foreground"
          >
            {monthFormat.format(dateAt(`${month}-01`))}
          </span>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Next month"
            title="Next month"
            disabled={disabled || !next}
            onClick={() => {
              if (next) onMonthChange(next);
            }}
          >
            <ChevronRight size={17} aria-hidden="true" />
          </Button>
        </div>
      </div>
      {view.mode === "doctor" && (
        <p className="text-xs text-muted-foreground">
          Daily on-call totals include pending and approved requests.
        </p>
      )}
      {markedKinds.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Your requests</span>
          <ul
            className="flex flex-wrap items-center gap-x-3 gap-y-1"
            aria-label="Your request colors"
          >
            {markedKinds.map((kind) => (
              <li key={kind} className="inline-flex items-center gap-1.5">
                <RequestMarker kind={kind} />
                {view.kindLabels[kind]}
              </li>
            ))}
          </ul>
        </div>
      )}
      {markedStatuses.length > 0 && (
        <ul
          aria-label="Request statuses"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
        >
          {markedStatuses.map((status) => (
            <li key={status} className="inline-flex items-center gap-1.5">
              <RequestMarker status={status} />
              {view.statusLabels[status]}
            </li>
          ))}
        </ul>
      )}
      <TooltipProvider delay={180}>
        <div
          aria-busy={loading || undefined}
          className="grid grid-cols-7 overflow-hidden rounded-md border border-border"
        >
          {week.map((day) => (
            <span
              key={day}
              className="bg-muted/50 py-2 text-center text-xs font-medium text-muted-foreground"
            >
              {day}
            </span>
          ))}
          {days.map(({ date, day, inMonth }) => {
            if (!inMonth)
              return (
                <span
                  key={date}
                  aria-hidden="true"
                  className="border-e border-t border-border bg-muted/30 nth-[7n]:border-e-0"
                />
              );
            const count = countAt(date);
            const rows = daily.get(date) ?? noRows;
            const markers = view.mode === "doctor" ? requestMarkersForDay(rows) : [];
            const active = date === selected;
            const cell = (
              <button
                key={date}
                type="button"
                aria-pressed={active}
                aria-label={`${dayFormat.format(dateAt(date))}${loading ? "" : `: ${countLabel(count)}`}`}
                aria-description={
                  view.mode === "doctor" && rows.length
                    ? `Your requests: ${rows.map((row) => `${view.kindLabels[row.kind]}, ${view.statusLabels[row.status]}`).join("; ")}`
                    : undefined
                }
                disabled={loading}
                onClick={() => setPicked(date)}
                className={`flex min-w-0 flex-col items-stretch justify-start border-e border-t border-border px-1 py-1 text-start outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring nth-[7n]:border-e-0 sm:px-2 sm:pt-2 ${active ? "bg-accent ring-1 ring-inset ring-ring" : ""} ${view.mode === "manager" ? "min-h-12 sm:min-h-20" : "min-h-[4.5rem]"}`}
              >
                <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-0.5 gap-y-0.5 max-[400px]:flex-col max-[400px]:items-center">
                  <time dateTime={date} className="text-xs font-medium tabular-nums">
                    {day}
                  </time>
                  {count > 0 && (
                    <span className="rounded-full bg-primary/10 px-1.5 text-[10px] leading-4 font-medium text-foreground tabular-nums">
                      {count}
                    </span>
                  )}
                </span>
                {markers.length > 0 && (
                  <span
                    className="mx-auto mt-1 flex w-full max-w-9 flex-wrap justify-center gap-0.5 sm:mx-0 sm:justify-start"
                    aria-hidden="true"
                  >
                    {markers.map(([kind, status]) => (
                      <RequestMarker key={kind} kind={kind} status={status} />
                    ))}
                  </span>
                )}
                {view.mode === "manager" && rows.length > 0 && (
                  <span className="mt-1 hidden min-w-0 space-y-0.5 sm:block" aria-hidden="true">
                    {rows.slice(0, 2).map((row) => (
                      <span
                        key={row.id}
                        className="block truncate text-[11px] leading-tight text-muted-foreground"
                      >
                        {row.name}
                      </span>
                    ))}
                    {rows.length > 2 && (
                      <span className="block text-[10px] text-muted-foreground">
                        +{rows.length - 2}
                      </span>
                    )}
                  </span>
                )}
              </button>
            );
            if (view.mode !== "doctor" || loading || (!rows.length && !count)) return cell;
            return (
              <Tooltip key={date}>
                <TooltipTrigger render={cell} />
                <TooltipContent
                  role="tooltip"
                  arrow={false}
                  className="block max-w-64 border border-border bg-popover text-popover-foreground shadow-md"
                >
                  <p className="font-medium">{dayFormat.format(dateAt(date))}</p>
                  <p className="text-xs text-muted-foreground">{countLabel(count)}</p>
                  {rows.length > 0 && (
                    <ul aria-label="Your requests for this date" className="mt-1.5 space-y-1">
                      {rows.map((row) => (
                        <li key={row.id} className="flex items-center gap-1.5 text-xs">
                          <RequestMarker kind={row.kind} status={row.status} />
                          <span>
                            {view.kindLabels[row.kind]} · {view.statusLabels[row.status]}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      </TooltipProvider>
      <div className="border-b border-border pb-3" aria-live="polite">
        <p className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-sm">
          <time dateTime={selected} className="font-medium">
            {dayFormat.format(dateAt(selected))}
          </time>
          <span className="text-muted-foreground">
            {loading ? "Loading requests..." : countLabel(countAt(selected))}
          </span>
        </p>
        {view.mode === "manager" && managerDayRows.length > 0 && (
          <ul aria-label="Requests for the selected date" className="mt-2 divide-y divide-border">
            {managerDayRows.map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5 text-sm"
              >
                <div className="min-w-0 flex-1 break-words">
                  <p>{row.name}</p>
                  <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                    {view.kindLabels[row.kind]} · {view.statusLabels[row.status]}
                  </p>
                  {row.comment && (
                    <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {row.comment}
                    </p>
                  )}
                  {row.status === "declined" && row.rejectionEmail !== "not_requested" && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {view.declineEmailLabels[row.rejectionEmail]}
                    </p>
                  )}
                </div>
                {row.status === "pending" && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      aria-label={`Approve ${row.name}: ${view.kindLabels[row.kind]}`}
                      onClick={() => view.onReview(row.id, "approved")}
                    >
                      <Check size={14} aria-hidden="true" /> Approve
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      aria-label={`Decline ${row.name}: ${view.kindLabels[row.kind]}`}
                      onClick={() => view.onReview(row.id, "declined")}
                      className="text-destructive hover:text-destructive"
                    >
                      <X size={14} aria-hidden="true" /> Decline
                    </Button>
                  </div>
                )}
                {row.status === "declined" && row.rejectionEmail === "pending" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={disabled || !view.canSendEmail}
                    aria-label={`Retry email for ${row.name}: ${view.kindLabels[row.kind]}`}
                    onClick={() => view.onRetryEmail(row.id)}
                  >
                    <Mail size={14} aria-hidden="true" /> Retry email
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {view.mode === "doctor" && dayRows.length > 0 && (
          <ul className="mt-2 divide-y divide-border" aria-label="Your requests for this date">
            {dayRows.map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm"
              >
                <span className="inline-flex items-center gap-2">
                  <RequestMarker kind={row.kind} status={row.status} />
                  {view.kindLabels[row.kind]}
                </span>
                <span className="text-xs text-muted-foreground">
                  {view.statusLabels[row.status]}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
