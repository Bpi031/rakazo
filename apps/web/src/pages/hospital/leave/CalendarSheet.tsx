import { useLingui } from "@lingui/react/macro";
import { Fragment, useLayoutEffect, useState } from "react";
import { useSheetZoom } from "../../../lib/use-sheet-zoom";
import type { CalendarBand } from "./calendar";
import { leaveWeekday } from "./calendar";
import type { LeaveEdge } from "./drag-range";
import { LeaveEndpoint } from "./LeaveEndpoint";
import { formatCalendarDates } from "./leave-date-label";
import type { SheetLabel } from "./sheet-layout";
import { layoutSheetRows } from "./sheet-layout";

type SheetProps = {
  dates: readonly string[];
  bands: readonly CalendarBand[];
  month: string;
  holidays?: readonly string[];
  selected?: string;
  onSelect: (id: string, button: HTMLButtonElement) => void;
  editable?: {
    requests: ReadonlySet<string>;
    move: (id: string, edge: LeaveEdge, boundary: number) => void;
  };
};
type DateCell = { date: string; weekday: string; holiday: boolean; background: string };

export function CalendarSheet({
  dates,
  bands,
  month,
  holidays,
  selected,
  onSelect,
  editable,
}: SheetProps) {
  const { t, i18n } = useLingui();
  const { attach, element, scale, onKeyDown } = useSheetZoom<HTMLElement>();
  const [viewportWidth, setViewportWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return;
    const read = () => setViewportWidth(element.clientWidth);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  const [year] = month.split("-");
  const monthName = new Intl.DateTimeFormat(i18n.locale || "en", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${month}-01`));
  const holidaySet = new Set(holidays);
  const days: DateCell[] = dates.map((date) => {
    const weekday = leaveWeekday(date);
    const holiday = holidaySet.has(date);
    return {
      date,
      weekday,
      holiday,
      background: holiday ? "bg-warning/15" : weekday === "Sun" ? "bg-muted" : "",
    };
  });
  const rows = bands.map((band) => layoutSheetRows(band, dates.length));
  // Near a month edge a centred caption can extend past the first or last date.
  // Let it use spare edge space rather than clipping the name or moving its arrow.
  const [before, after] = rows
    .flat(2)
    .reduce(
      ([left, right], { captionFrom, captionTo }) => [
        Math.max(left, -captionFrom),
        Math.max(right, captionTo - dates.length),
      ],
      [0, 0] as [number, number],
    );
  const columns = {
    gridTemplateColumns: `2.625rem 2.875rem minmax(0,${before}fr) repeat(${dates.length}, minmax(0,1fr)) minmax(0,${after}fr)`,
  };
  return (
    <section
      ref={attach}
      className="max-h-[68vh] overflow-auto overscroll-contain border border-border [touch-action:pan-x_pan-y]"
      aria-label={t`Approved leave calendar`}
      aria-keyshortcuts="Control+= Control+- Control+0"
      onKeyDown={onKeyDown}
      dir="ltr"
      data-leave-sheet
      data-sheet-zoom={scale}
    >
      <div
        style={{
          width: viewportWidth || "100%",
          minWidth: `${5.5 + (dates.length + before + after) * 2.05}rem`,
          zoom: scale,
        }}
      >
        <div className="sticky top-0 z-30 bg-background font-medium" data-leave-sheet-header>
          {[monthName, year].map((label, index) => (
            <div key={label} className="grid text-label" style={columns}>
              <div className="col-span-2 sticky left-0 z-10 flex min-h-7 items-center justify-center border-e border-b border-border bg-muted px-1">
                {label}
              </div>
              <div aria-hidden="true" className="border-b border-border" />
              {days.map(({ date, weekday, holiday, background }) => (
                <div
                  key={date}
                  className={`grid min-h-7 place-items-center border-e border-b border-border/70 last:border-e-0 ${background}`}
                  {...(index === 1 ? { "data-leave-date": date } : {})}
                  data-leave-holiday={holiday || undefined}
                  title={holiday ? t`Holiday` : undefined}
                >
                  {index === 0 ? weekday : date.slice(-2)}
                </div>
              ))}
              <div aria-hidden="true" className="border-b border-border" />
            </div>
          ))}
        </div>
        {[0, 2].map((i) => (
          <GradeSection
            key={bands[i]!.title}
            grade={bands[i]!}
            misc={bands[i + 1]!}
            regularRows={rows[i]!}
            miscRows={rows[i + 1]!}
            columns={columns}
            days={days}
            selected={selected}
            onSelect={onSelect}
            dates={dates}
            editable={editable}
          />
        ))}
      </div>
    </section>
  );
}

function GradeSection({
  grade,
  misc,
  regularRows,
  miscRows,
  columns,
  days,
  selected,
  onSelect,
  dates,
  editable,
}: {
  grade: CalendarBand;
  misc: CalendarBand;
  regularRows: SheetLabel[][];
  miscRows: SheetLabel[][];
  columns: { gridTemplateColumns: string };
  days: readonly DateCell[];
  selected?: string;
  onSelect: SheetProps["onSelect"];
  dates: readonly string[];
  editable: SheetProps["editable"];
}) {
  const normal = Math.max(3, regularRows.length);
  const other = Math.max(2, miscRows.length);
  const rowCount = normal + other;
  return (
    <section
      aria-label={grade.title}
      className="grid auto-rows-[minmax(2.25rem,auto)] border-b border-border last:border-b-0"
      style={columns}
    >
      <div
        className="sticky left-0 z-20 grid place-items-center border-e border-border bg-card font-medium"
        style={{ gridColumn: 1, gridRow: `1 / ${rowCount + 1}` }}
        data-leave-grade
      >
        <span className="rotate-180 whitespace-nowrap text-label [writing-mode:vertical-rl]">
          {grade.title}
        </span>
      </div>
      <div
        aria-hidden="true"
        className="sticky left-[2.625rem] z-20 border-e border-border bg-muted"
        style={{ gridColumn: 2, gridRow: `1 / ${normal + 1}` }}
      />
      <div
        className="sticky left-[2.625rem] z-20 grid place-items-center border-e border-t border-border bg-muted text-label font-medium"
        style={{ gridColumn: 2, gridRow: `${normal + 1} / ${rowCount + 1}` }}
        data-leave-misc
      >
        {misc.title}
      </div>
      {Array.from({ length: rowCount }, (_, index) => {
        const inMisc = index >= normal;
        const row = index + 1;
        const labels = inMisc ? miscRows[index - normal] : regularRows[index];
        return (
          <Fragment key={row}>
            {days.map(({ date, background }, col) => (
              <div
                key={date}
                aria-hidden="true"
                className={`border-e border-b border-border/60 last:border-e-0 ${background} ${index === normal ? "border-t border-t-border" : ""}`}
                style={{ gridColumn: col + 4, gridRow: row }}
              />
            ))}
            {labels?.map((label) => (
              <LeaveLabel
                key={label.interval.id}
                label={label}
                row={row}
                active={label.interval.id === selected}
                onSelect={onSelect}
                dates={dates}
                onMove={
                  editable?.requests.has(label.interval.requestId)
                    ? (edge, boundary) => editable.move(label.interval.requestId, edge, boundary)
                    : undefined
                }
              />
            ))}
          </Fragment>
        );
      })}
    </section>
  );
}

function LeaveLabel({
  label: { interval, first, last, captionFrom, captionTo, annotation },
  row,
  active,
  onSelect,
  dates,
  onMove,
}: {
  label: SheetLabel;
  row: number;
  active: boolean;
  onSelect: SheetProps["onSelect"];
  dates: readonly string[];
  onMove?: (edge: LeaveEdge, boundary: number) => void;
}) {
  const { i18n } = useLingui();
  const description = `${interval.description} / ${formatCalendarDates(interval.from, interval.to, i18n.locale)}`;
  const width = last - first + 1;
  const left = ((interval.lineStart - first) * 100) / width;
  const right = ((last + 1 - interval.lineEnd) * 100) / width;
  const span = interval.lineEnd - interval.lineStart;
  const captionBox = {
    marginInlineStart: `${((captionFrom - first) * 100) / width}%`,
    width: `${((captionTo - captionFrom) * 100) / width}%`,
  };
  return (
    <div
      className="relative grid min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[1fr_0.375rem_1fr] py-0.5"
      style={{ gridColumn: `${first + 4} / ${last + 5}`, gridRow: row }}
    >
      <button
        type="button"
        className="row-start-1 grid min-w-0 content-end justify-self-start wrap-anywhere px-1 text-center text-label leading-tight font-medium hover:bg-accent/50 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-expanded:bg-accent"
        style={captionBox}
        aria-label={description}
        aria-haspopup="dialog"
        aria-expanded={active}
        title={description}
        onClick={(event) => onSelect(interval.id, event.currentTarget)}
      >
        <span data-leave-name>{interval.label}</span>
      </button>
      {annotation && (
        <span
          className="row-start-3 self-start justify-self-start wrap-anywhere px-1 text-center text-caption font-normal text-muted-foreground"
          style={captionBox}
          data-leave-annotation
        >
          ({annotation})
        </span>
      )}
      <span
        className={`pointer-events-none absolute top-1/2 -translate-y-1/2 border-t border-foreground/80 text-foreground/80 ${span <= 1 ? "mx-0.5" : "mx-1"}`}
        style={{ left: `${left}%`, right: `${right}%` }}
        data-leave-line
      >
        {!interval.continuesFrom && (
          <LeaveEndpoint
            edge="start"
            boundary={interval.lineStart}
            dates={dates}
            description={description}
            onMove={interval.startsRequest ? onMove : undefined}
          />
        )}
        {!interval.continuesTo && (
          <LeaveEndpoint
            edge="end"
            boundary={interval.lineEnd}
            dates={dates}
            description={description}
            onMove={interval.endsRequest ? onMove : undefined}
          />
        )}
      </span>
    </div>
  );
}
