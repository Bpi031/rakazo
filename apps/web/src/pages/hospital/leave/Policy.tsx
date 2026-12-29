import { Trans, useLingui } from "@lingui/react/macro";
import type { LeaveSettings } from "@rakazo/contracts";
import { leaveCategoryCodes, leaveSettingsSchema, leaveTypeLabel } from "@rakazo/contracts";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  SectionHeading,
  Textarea,
} from "@rakazo/ui-web";
import { useEffect, useId, useRef, useState } from "react";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { hospitalApi } from "../api";
import { useDirectoryDrafts } from "../DirectoryDrafts";
import { Failure } from "./Requests";

function dates(value: string) {
  return [...new Set(value.split(/[\s,;]+/).filter(Boolean))].sort();
}
const labels: Record<string, string> = {
  dailyJunior: "Juniors per day",
  dailySenior: "Seniors per day",
  totalDays: "Total days per person",
  holidays: "Public holidays",
  majorHolidays: "Major holidays",
  wardLeaveFrom: "Ward start month",
  ...Object.fromEntries(leaveCategoryCodes.map((code) => [code, leaveTypeLabel(code, true)])),
};

function fields(settings: LeaveSettings): Record<string, string> {
  return {
    deadlineDay: String(settings.deadlineDay ?? ""),
    dailyJunior: String(settings.dailyJunior),
    dailySenior: String(settings.dailySenior),
    totalDays: String(settings.totalDays),
    holidays: settings.holidays.join(", "),
    majorHolidays: settings.majorHolidays.join(", "),
    wardLeaveFrom: settings.wardLeaveFrom ?? "",
    ...Object.fromEntries(leaveCategoryCodes.map((code) => [code, String(settings.limits[code])])),
  };
}

export function useRuleDraft(key: string, settings?: LeaveSettings) {
  return useDirectoryDrafts<Record<string, string>>(key, settings ? fields(settings) : {});
}

export function Policy({
  draft,
  rulesVersion,
  unavailable,
  onReload,
}: {
  draft: ReturnType<typeof useRuleDraft>;
  rulesVersion: string;
  unavailable: boolean;
  onReload: () => Promise<{ settings: LeaveSettings; rulesVersion: string }>;
}) {
  const id = useId();
  const { t } = useLingui();
  const [savedVersion, setSavedVersion] = useState<string>();
  const save = useManagedOperation();
  const { values, change, conflicts } = draft;
  const lastConflict = useRef("");
  const [limitsOpen, setLimitsOpen] = useState(false);
  function nextConflict() {
    const name = conflicts[(conflicts.indexOf(lastConflict.current) + 1) % conflicts.length];
    if (!name) return;
    const target = document.getElementById(id + name);
    if (!target) return;
    if (target.closest("[hidden]")) {
      setLimitsOpen(true);
    }
    requestAnimationFrame(() => {
      if (!target.isConnected) return;
      target.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
    });
    lastConflict.current = name;
  }
  function choices(name: string) {
    if (!conflicts.includes(name)) return null;
    const saved = draft.current[name]!;
    const long = saved.length > 16;
    return (
      <fieldset className="flex min-w-0 flex-wrap items-center gap-1.5 text-body-sm">
        <legend className="sr-only">
          {name === "deadlineDay" ? t`Resolve monthly deadline` : `Resolve ${labels[name]}`}
        </legend>
        {long && (
          <p className="w-full max-h-24 overflow-auto text-muted-foreground [overflow-wrap:anywhere]">
            Saved dates / {saved}
          </p>
        )}
        <Button type="button" size="sm" variant="outline" onClick={() => change(name, saved, true)}>
          {long ? "Use saved dates" : `Use saved (${saved || "empty"})`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => change(name, values[name]!, true)}
        >
          Keep mine
        </Button>
      </fieldset>
    );
  }
  useEffect(() => {
    setSavedVersion((previous) =>
      !unavailable && previous === rulesVersion ? previous : undefined,
    );
  }, [rulesVersion, unavailable]);
  const input = leaveSettingsSchema.safeParse({
    holidays: dates(values.holidays!),
    majorHolidays: dates(values.majorHolidays!),
    wardLeaveFrom: values.wardLeaveFrom || undefined,
    deadlineDay: values.deadlineDay ? Number(values.deadlineDay) : undefined,
    dailyJunior: Number(values.dailyJunior),
    dailySenior: Number(values.dailySenior),
    totalDays: Number(values.totalDays),
    limits: Object.fromEntries(leaveCategoryCodes.map((code) => [code, Number(values[code])])),
  });
  const blocked = save.pending || unavailable || draft.conflicts.length > 0 || !input.success;
  return (
    <form
      className="max-w-3xl space-y-6"
      onChange={() => setSavedVersion(undefined)}
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked || !input.success) return;
        setSavedVersion(undefined);
        save.run(async (scope) => {
          await hospitalApi("settings", { settings: input.data, rulesVersion });
          if (!scope.isCurrent()) return;
          const latest = await onReload();
          if (!scope.isCurrent()) return;
          const current = fields(latest.settings);
          if (Object.entries(fields(input.data)).some(([name, value]) => current[name] !== value)) {
            throw new Error("Rules changed again. Review the latest values before saving.");
          }
          draft.clear();
          setSavedVersion(latest.rulesVersion);
        });
      }}
    >
      <div className="space-y-2">
        <SectionHeading as="h2">Recommendation rules</SectionHeading>
        <p className="text-body-sm text-muted-foreground">
          These limits apply across all months. A half day counts as 0.5 day toward personal limits
          and one person toward daily limits.
        </p>
      </div>
      {unavailable && (
        <p role="alert">Could not refresh rules. Your edits are kept. Retry before saving.</p>
      )}
      <fieldset disabled={save.pending || unavailable} className="space-y-6">
        {draft.dirty && (
          <div className="flex flex-wrap items-center gap-2 text-body-sm">
            <span role="status" className="font-medium">
              {conflicts.length
                ? `${conflicts.length} ${conflicts.length === 1 ? "conflict" : "conflicts"} to resolve`
                : "Unsaved changes"}
            </span>
            {conflicts.length > 0 && (
              <Button type="button" size="sm" variant="outline" onClick={nextConflict}>
                {conflicts.length === 1 ? "Go to conflict" : "Next conflict"}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="ms-auto text-muted-foreground"
              onClick={draft.clear}
            >
              Discard my edits
            </Button>
          </div>
        )}
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${id}deadlineDay`}>
              <Trans>Monthly deadline for next month’s leave</Trans>
            </FieldLabel>
            <Input
              className="max-w-32"
              id={`${id}deadlineDay`}
              type="number"
              min={1}
              max={31}
              step={1}
              placeholder="1–31"
              value={values.deadlineDay}
              onChange={(event) => change("deadlineDay", event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              <Trans>
                Doctors can apply through this day in Hong Kong time. Leave blank for no deadline.
              </Trans>
            </p>
            {choices("deadlineDay")}
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            {(
              [
                ["dailyJunior", "Juniors per day"],
                ["dailySenior", "Seniors per day"],
                ["totalDays", "Total days per person"],
              ] as const
            ).map(([key, label]) => (
              <Field key={key}>
                <FieldLabel htmlFor={id + key}>{label}</FieldLabel>
                <Input
                  type="number"
                  name={key}
                  min={0}
                  max={key === "totalDays" ? 366 : 10000}
                  step={key === "totalDays" ? 0.5 : 1}
                  id={id + key}
                  value={values[key]}
                  onChange={(event) => change(key, event.target.value)}
                  required
                />
                {choices(key)}
              </Field>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${id}holidays`}>
                Public holidays excluded from counts
              </FieldLabel>
              <Textarea
                id={`${id}holidays`}
                value={values.holidays}
                placeholder="YYYY-MM-DD, YYYY-MM-DD"
                onChange={(event) => change("holidays", event.target.value)}
              />
              {choices("holidays")}
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}majorHolidays`}>Major holidays for span checks</FieldLabel>
              <Textarea
                id={`${id}majorHolidays`}
                value={values.majorHolidays}
                placeholder="YYYY-MM-DD, YYYY-MM-DD"
                onChange={(event) => change("majorHolidays", event.target.value)}
              />
              {choices("majorHolidays")}
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor={`${id}wardLeaveFrom`}>
              Use approved leave in Ward Assignment from
            </FieldLabel>
            <Input
              className="w-auto max-w-52"
              type="month"
              min="2000-01"
              max="2099-12"
              id={`${id}wardLeaveFrom`}
              value={values.wardLeaveFrom}
              onChange={(event) => change("wardLeaveFrom", event.target.value)}
            />
            {choices("wardLeaveFrom")}
            <p className="text-body-sm text-muted-foreground">
              Months with requests always use approved leave. Set a start month to include months
              with no requests. Other months use Excel.
            </p>
          </Field>
          {!input.success && (
            <p role="alert" className="text-body-sm text-destructive">
              Check the limits and use valid dates in YYYY-MM-DD format, separated by commas or
              spaces.
            </p>
          )}
          <div>
            <button
              type="button"
              className="cursor-pointer text-body font-medium"
              aria-expanded={limitsOpen}
              aria-controls={`${id}limits`}
              onClick={() => setLimitsOpen(!limitsOpen)}
            >
              <span aria-hidden="true">{limitsOpen ? "▾" : "▸"}</span> Day limits by leave type
            </button>
            <div hidden={!limitsOpen} id={`${id}limits`} className="mt-4 grid gap-3 sm:grid-cols-2">
              {leaveCategoryCodes.map((code) => (
                <Field key={code}>
                  <FieldLabel htmlFor={id + code}>{leaveTypeLabel(code, true)}</FieldLabel>
                  <Input
                    type="number"
                    name={code}
                    min={0}
                    max={366}
                    step={0.5}
                    id={id + code}
                    value={values[code]}
                    onChange={(event) => change(code, event.target.value)}
                    required
                  />
                  {choices(code)}
                </Field>
              ))}
            </div>
          </div>
        </FieldGroup>
      </fieldset>
      <details className="space-y-2 text-body-sm text-muted-foreground">
        <summary className="cursor-pointer text-foreground">How requests are ranked</summary>
        <p>
          Approved dates stay reserved until the new version is approved. Remaining slots follow the
          leave-type order above, then submission time. Maternity leave is kept even at the daily
          limit.
        </p>
        <p>
          <Trans>
            The daily specialty limit is half the junior or senior headcount for that month, rounded
            down to at least one. Out1 and Out2 are excluded from the headcount. Blank participation
            counts as In. Doctors without a specialty are excluded from this check. Personal caps
            use the starting month.
          </Trans>
        </p>
        <p>
          Contiguous leave covering a weekend needs a full Friday or Monday, except maternity leave.
          Spanning a major holiday needs review except for maternity and marriage leave.
        </p>
      </details>
      <Failure error={save.error} />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={blocked}>
          Save rules
        </Button>
        {!unavailable && (
          <Button
            type="button"
            variant="outline"
            disabled={save.pending}
            onClick={() =>
              save.run(async () => {
                await onReload();
              })
            }
          >
            Refresh saved values
          </Button>
        )}
        {savedVersion === rulesVersion && !unavailable && !draft.dirty && (
          <span role="status" className="text-body-sm text-success">
            Rules saved
          </span>
        )}
      </div>
    </form>
  );
}
