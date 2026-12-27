import { Trans, useLingui } from "@lingui/react/macro";
import type { ContactColumn, ContactLayout } from "@rakazo/contracts";
import {
  ContactWorkbookError,
  inspectContactWorkbook,
  mappedContactRows,
} from "@rakazo/core/contact-workbook";
import { Button, Field, FieldGroup, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import type { ContactRows } from "../../pages/hospital/contact-check";
import { Notice } from "../Notice";

export type ColumnChoice = { view: Inspection; rows: ContactRows };
type Inspection = ReturnType<typeof inspectContactWorkbook>;

export function WorkbookIssue({ error }: { error: unknown }) {
  const { t } = useLingui();
  const code = error instanceof ContactWorkbookError ? error.code : "file";
  const line = error instanceof ContactWorkbookError ? error.line : undefined;
  const messages = {
    file: t`Choose a readable .xlsx workbook up to 5 MB.`,
    limit: t`The file is too large. Keep up to 1,000 doctors and remove unused sheets or columns.`,
    sheet: t`Choose a visible worksheet with a doctor list.`,
    header: t`Check the header row. Use a single row of column names above the doctors.`,
    mapping: t`Choose a name and a Corp ID column.`,
    duplicate: t`Check for duplicate columns or repeated headers.`,
    formula: t`A selected column contains a formula. Paste its values in Excel first.`,
    numericId: t`Store Corp IDs as text in Excel to preserve leading zeros.`,
    cell: t`Check the values and format in the selected columns.`,
    empty: t`No doctors found under these headings. Check the worksheet and header row.`,
  };
  return (
    <Notice tone="error">
      {line && <Trans>Excel row {line}. </Trans>}
      {messages[code]}
    </Notice>
  );
}

export function ContactColumns({
  initial,
  bytes,
  busy,
  decline,
  onMatch,
  hints,
}: {
  initial: Inspection;
  bytes: Uint8Array;
  busy: boolean;
  decline: ReactNode;
  onMatch: (choice: ColumnChoice) => void;
  hints?: ContactLayout;
}) {
  const { t } = useLingui();
  const id = useId();
  const [view, setView] = useState(initial);
  const [row, setRow] = useState(String(view.headerRow || ""));
  const [issue, setIssue] = useState<unknown>();
  const { mapping, columns, sheet, headerRow, sheets, ambiguous } = view;
  const fields: [ContactColumn, string][] = [
    ["name", t`Full name`],
    ["corpId", t`Corp ID`],
    ["alias", t`Short name`],
    ["position", t`Post`],
    ["specialty", t`Specialty`],
    ["priority", t`Priority`],
    ["eligibleCall", t`Eligible call`],
    ["participation", t`Rotate Out`],
    ["team", t`Team`],
  ];
  const used = Object.values(mapping).filter(Boolean);
  const duplicate = new Set(used).size !== used.length;
  const ready = !!sheet && !!headerRow && Number(row) === headerRow && columns.length > 0;
  const options = columns.map(({ letter, label }) => ({
    value: letter,
    label: `${letter}  ·  ${label}`,
  }));
  const unresolved = fields
    .filter(([key]) => ambiguous.includes(key) && !mapping[key])
    .map(([key, label]) => {
      const letters = view.alternatives?.[key];
      if (!letters || letters.length > 4) return label;
      const choices = options.filter((o) => letters.includes(o.value)).map((o) => o.label);
      return `${label} (${choices.join(", ")})`;
    })
    .join(", ");
  function choose(selected: string, heading?: number) {
    setIssue(undefined);
    try {
      const suggested = hints?.sheet && hints.sheet !== selected ? undefined : hints;
      const next = inspectContactWorkbook(bytes, {
        sheet: selected,
        headerRow: heading ?? suggested?.headerRow,
        columns: suggested?.columns,
      });
      setView(next);
      setRow(String(next.headerRow || ""));
    } catch (error) {
      setView({ ...view, sheet: selected, columns: [], mapping: {}, headerRow: 0 });
      setIssue(error);
    }
  }
  function match() {
    const layout = { sheet, headerRow, columns: mapping };
    try {
      onMatch({ view, rows: mappedContactRows(bytes, layout) });
    } catch (error) {
      setIssue(error);
    }
  }
  return (
    <>
      <div>
        <h3 className="font-medium text-body">
          <Trans>Match Excel columns</Trans>
        </h3>
        <p className="text-body-sm text-muted-foreground">
          <Trans>
            Full name and Corp ID are required. Skipped columns keep their existing values.
          </Trans>
        </p>
      </div>
      <FieldGroup className="gap-2">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
          <Field className="min-w-0 gap-1">
            <FieldLabel htmlFor={`${id}-sheet`}>
              <Trans>Worksheet</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${id}-sheet`}
              size="sm"
              value={sheet || null}
              disabled={busy || (sheets.length === 1 && !!sheet)}
              options={sheets.map((s) => ({ label: s, value: s }))}
              onValueChange={(s) => choose(s)}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor={`${id}-row`}>
              <Trans>Header row</Trans>
            </FieldLabel>
            <Input
              id={`${id}-row`}
              className="w-24"
              type="number"
              min={1}
              max={1048576}
              size="sm"
              value={row}
              disabled={busy || !sheet}
              onChange={(e) => {
                setRow(e.target.value);
                setIssue(undefined);
              }}
            />
          </Field>
        </div>
        {!sheet ? (
          <p className="text-body-sm">
            <Trans>Choose which worksheet to import.</Trans>
          </p>
        ) : !ready ? (
          <Button
            size="sm"
            variant="outline"
            disabled={
              busy || !Number.isSafeInteger(Number(row)) || Number(row) < 1 || Number(row) > 1048576
            }
            onClick={() => choose(sheet, Number(row))}
          >
            <Trans>Read header row</Trans>
          </Button>
        ) : (
          <div className="grid gap-1.5">
            {fields.map(([key, label]) => {
              const required = key === "name" || key === "corpId";
              const placeholder = required ? t`Choose column` : t`Skip`;
              return (
                <Field
                  key={key}
                  className="grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] items-center gap-2"
                >
                  <FieldLabel htmlFor={id + key} className="text-body-sm">
                    {label}
                  </FieldLabel>
                  <OptionSelect
                    id={id + key}
                    size="sm"
                    required={required}
                    value={mapping[key] || "-"}
                    disabled={busy}
                    options={[{ label: placeholder, value: "-" }, ...options]}
                    onValueChange={(letter) => {
                      const next = { ...mapping };
                      if (letter === "-") delete next[key];
                      else next[key] = letter;
                      setIssue(undefined);
                      setView({ ...view, mapping: next });
                    }}
                  />
                </Field>
              );
            })}
          </div>
        )}
      </FieldGroup>
      {ready && duplicate && (
        <Notice tone="warning">
          <Trans>Use each Excel column only once.</Trans>
        </Notice>
      )}
      {ready && !duplicate && unresolved && (
        <Notice tone="warning">
          <Trans>Check the suggested columns for {unresolved}.</Trans>
        </Notice>
      )}
      {!!issue && <WorkbookIssue error={issue} />}
      <div className="flex flex-wrap justify-end gap-2">
        {decline}
        <Button
          disabled={busy || !ready || duplicate || !mapping.name || !mapping.corpId}
          onClick={match}
        >
          <Trans>Confirm columns</Trans>
        </Button>
      </div>
    </>
  );
}
