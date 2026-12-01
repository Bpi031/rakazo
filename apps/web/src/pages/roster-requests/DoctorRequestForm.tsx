import type { RosterRequestDraft } from "@rakazo/contracts";
import { ROSTER_MONTHLY_REQUEST_LIMIT, ROSTER_REQUEST_COMMENT_LIMIT } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { Plus, Send, X } from "lucide-react";
import { useId, useRef, useState } from "react";

type Draft = RosterRequestDraft & { id: number };
const emptyDraft = (id: number): Draft => ({ id, date: "", kind: "no_call" });
const initialDrafts = [emptyDraft(0)];
const requestKinds: RosterRequestDraft["kind"][] = [
  "leave",
  "prefer_call",
  "no_call",
  "no_duty",
  "no_round",
  "prefer_round",
];
const control = "min-h-9 min-w-0 rounded-md border border-input bg-background px-3 py-1.5 text-sm";

export function DoctorRequestForm({
  month,
  months,
  used,
  closesLabel,
  labels,
  busy,
  onMonthChange,
  onSubmit,
}: {
  month: string;
  months: string[];
  used: number;
  closesLabel?: string;
  labels: Record<RosterRequestDraft["kind"], string>;
  busy: boolean;
  onMonthChange: (month: string) => void;
  onSubmit: (requests: RosterRequestDraft[]) => Promise<boolean>;
}) {
  const prefix = useId();
  const nextId = useRef(1);
  const [savedDrafts, setSavedDrafts] = useState<Record<string, Draft[]>>({});
  const drafts = savedDrafts[month] ?? initialDrafts;
  const remaining = Math.max(0, ROSTER_MONTHLY_REQUEST_LIMIT - used);
  const [year, index] = month.split("-").map(Number) as [number, number];
  const start = `${month}-01`;
  const end = new Date(Date.UTC(year, index, 0)).toISOString().slice(0, 10);
  const noCapacity = remaining < drafts.length;

  function edit(updater: (current: Draft[]) => Draft[]) {
    setSavedDrafts((current) => ({
      ...current,
      [month]: updater(current[month] ?? initialDrafts),
    }));
  }

  function change(id: number, values: Partial<RosterRequestDraft>) {
    edit((rows) => rows.map((row) => (row.id === id ? { ...row, ...values } : row)));
  }

  return (
    <form
      className="space-y-4 border-y border-border py-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || noCapacity) return;
        void onSubmit(
          drafts.map(({ kind, date, endDate, comment }) => ({
            kind,
            date,
            ...(kind === "leave" && endDate ? { endDate } : {}),
            ...(comment?.trim() ? { comment } : {}),
          })),
        ).then((saved) => {
          if (saved) edit(() => initialDrafts);
        });
      }}
    >
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <label className="grid gap-1 text-sm">
          Roster month
          <select
            className={control}
            value={month}
            disabled={busy}
            onChange={(event) => onMonthChange(event.target.value)}
          >
            {months.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <p className="text-xs text-muted-foreground">
          {used} of {ROSTER_MONTHLY_REQUEST_LIMIT} requests used
        </p>
      </div>
      {remaining > 0 ? (
        drafts.map(({ id, kind, date, endDate, comment }, position) => (
          <fieldset
            key={id}
            disabled={busy}
            className="min-w-0 space-y-2 border-t border-border pt-2"
          >
            <legend className="pe-2 text-sm font-medium">Request {position + 1}</legend>
            <div className="flex items-start gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="grid min-w-0 gap-1 text-sm">
                  Request type
                  <select
                    className={control}
                    value={kind}
                    onChange={(event) =>
                      change(id, {
                        kind: event.target.value as RosterRequestDraft["kind"],
                        endDate: undefined,
                      })
                    }
                  >
                    {requestKinds.map((key) => (
                      <option key={key} value={key}>
                        {labels[key]}
                      </option>
                    ))}
                  </select>
                </label>
                <label htmlFor={`${prefix}-date-${id}`} className="grid min-w-0 gap-1 text-sm">
                  {kind === "leave" ? "Start date" : "Date"}
                  <Input
                    id={`${prefix}-date-${id}`}
                    type="date"
                    min={start}
                    max={end}
                    value={date}
                    onChange={(event) => {
                      const next = event.target.value;
                      change(id, {
                        date: next,
                        ...(endDate && next > endDate ? { endDate: undefined } : {}),
                      });
                    }}
                    required
                  />
                </label>
                {kind === "leave" && (
                  <label htmlFor={`${prefix}-end-${id}`} className="grid min-w-0 gap-1 text-sm">
                    End date (optional)
                    <Input
                      id={`${prefix}-end-${id}`}
                      type="date"
                      min={date || start}
                      max={end}
                      value={endDate ?? ""}
                      onChange={(event) => change(id, { endDate: event.target.value })}
                    />
                  </label>
                )}
                <label
                  htmlFor={`${prefix}-comment-${id}`}
                  className="grid min-w-0 gap-1 text-sm sm:col-span-2"
                >
                  Comment (optional)
                  <textarea
                    id={`${prefix}-comment-${id}`}
                    className={`${control} w-full resize-y`}
                    rows={2}
                    maxLength={ROSTER_REQUEST_COMMENT_LIMIT}
                    value={comment ?? ""}
                    onChange={(event) => change(id, { comment: event.target.value })}
                  />
                </label>
              </div>
              {drafts.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="mt-5 shrink-0"
                  title={`Remove request ${position + 1}`}
                  aria-label={`Remove request ${position + 1}`}
                  onClick={() => edit((rows) => rows.filter((row) => row.id !== id))}
                >
                  <X size={16} aria-hidden="true" />
                </Button>
              )}
            </div>
          </fieldset>
        ))
      ) : (
        <p className="text-sm text-muted-foreground">Monthly request limit reached.</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy || drafts.length >= remaining}
          onClick={() => {
            const id = nextId.current++;
            edit((rows) => [...rows, emptyDraft(id)]);
          }}
        >
          <Plus size={15} /> Add another request
        </Button>
        <Button type="submit" disabled={busy || noCapacity}>
          <Send size={15} />{" "}
          {drafts.length === 1 ? "Submit request" : `Submit ${drafts.length} requests`}
        </Button>
      </div>
      {closesLabel && <p className="text-xs text-muted-foreground">{closesLabel}</p>}
    </form>
  );
}
