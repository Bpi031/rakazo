import type { RosterDoctorView, RosterRequestItem } from "@rakazo/contracts";
import { rosterMonth } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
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

export function requestsByDay(
  days: ReturnType<typeof calendarDays>,
  requests: readonly RosterRequestItem[],
) {
  const daily = new Map<string, RosterRequestItem[]>();
  for (const item of days) {
    if (!item.inMonth) continue;
    daily.set(
      item.date,
      requests.filter((row) => row.date <= item.date && item.date <= (row.endDate ?? row.date)),
    );
  }
  return daily;
}

const noRows: RosterRequestItem[] = [];
const noCounts: RosterDoctorView["onCallCounts"] = [];

type Kind = RosterRequestItem["kind"];
type View = {
  kindLabels: Record<Kind, string>;
  statusLabels: Record<RosterRequestItem["status"], string>;
} & (
  | { mode: "doctor"; counts: RosterDoctorView["onCallCounts"]; ownRequests: RosterRequestItem[] }
  | { mode: "manager"; requests: RosterRequestItem[] }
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

function RequestMarker({ kind, declined }: { kind: Kind; declined?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block size-2 shrink-0 rounded-full ${markerColor[kind]} ${declined ? "border border-current" : "bg-current"}`}
    />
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
  const markedKinds =
    view.mode === "doctor" ? [...new Set([...daily.values()].flat().map(({ kind }) => kind))] : [];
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
          const kinds = view.mode === "doctor" ? [...new Set(rows.map(({ kind }) => kind))] : [];
          const active = date === selected;
          return (
            <button
              key={date}
              type="button"
              aria-pressed={active}
              aria-label={`${dayFormat.format(dateAt(date))}${loading ? "" : `: ${countLabel(count)}`}`}
              aria-description={
                kinds.length
                  ? `Your requests: ${kinds.map((kind) => view.kindLabels[kind]).join(", ")}`
                  : undefined
              }
              disabled={loading}
              onClick={() => setPicked(date)}
              className={`flex min-h-12 min-w-0 flex-col items-stretch justify-start border-e border-t border-border px-1 py-1 text-start outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring nth-[7n]:border-e-0 sm:px-2 sm:pt-2 ${active ? "bg-accent ring-1 ring-inset ring-ring" : ""} ${view.mode === "manager" ? "sm:min-h-20" : "min-h-16"}`}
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
              {kinds.length > 0 && (
                <span
                  className="mx-auto mt-1 grid w-fit grid-cols-3 gap-0.5 sm:mx-0"
                  aria-hidden="true"
                >
                  {kinds.map((kind) => (
                    <RequestMarker
                      key={kind}
                      kind={kind}
                      declined={rows.every((row) => row.kind !== kind || row.status === "declined")}
                    />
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
        })}
      </div>
      <div className="border-b border-border pb-3" aria-live="polite">
        <p className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-sm">
          <time dateTime={selected} className="font-medium">
            {dayFormat.format(dateAt(selected))}
          </time>
          <span className="text-muted-foreground">
            {loading ? "Loading requests..." : countLabel(countAt(selected))}
          </span>
        </p>
        {view.mode === "manager" && dayRows.length > 0 && (
          <ul className="mt-2 divide-y divide-border">
            {dayRows.map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5 text-sm"
              >
                <span className="min-w-0 break-words">{row.name}</span>
                <span className="text-xs text-muted-foreground">
                  {view.kindLabels[row.kind]} · {view.statusLabels[row.status]}
                </span>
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
                  <RequestMarker kind={row.kind} declined={row.status === "declined"} />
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
