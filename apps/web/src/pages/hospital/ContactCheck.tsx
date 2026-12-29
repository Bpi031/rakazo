import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ContactProposal,
  DirectoryView,
  HospitalDoctor,
  HospitalInput,
  HospitalResult,
} from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import { useRef, useState } from "react";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { hospitalApi, hospitalWriteUncertain } from "./api";
import { ContactReview, UncertainContactSave, WorkbookScope } from "./ContactReview";
import type { ContactRows, ImportScope } from "./contact-check";
import { checkContacts, contactImport, readContactList } from "./contact-check";

import { downloadContactTemplate } from "./contact-template";

function Results({ rows, doctors }: { rows: ContactRows; doctors: HospitalDoctor[] }) {
  const { t } = useLingui();
  const checked = checkContacts(rows, doctors);
  const flagged = checked.filter((row) => row.issues.length);
  const [all, setAll] = useState(false);
  const labels = {
    missingCode: t`Missing CMS code`,
    duplicateCode: t`Repeated CMS code`,
    missingName: t`Missing full name`,
    duplicateName: t`Repeated full name`,
    ambiguous: t`Multiple directory matches`,
    noMatch: t`No name match`,
    shortOnly: t`Short name only`,
    invalid: t`Invalid value or rotation code`,
    differentName: t`Name differs for this Corp ID`,
    conflict: t`Inactive, pending or duplicate Corp ID`,
    newDoctor: t`Name already listed under a different ID`,
  };
  const count = flagged.length;
  const total = rows.length;
  const columns: [number, string][] =
    rows[0]?.values.length === 9
      ? [
          [3, t`Corp ID`],
          [0, t`Full name`],
          [1, t`Alias`],
          [2, t`Position`],
          [7, t`Specialty`],
          [6, t`Team`],
          [4, t`Priority`],
          [8, t`Eligible call`],
          [5, t`Participation`],
        ]
      : [
          [0, t`Full name`],
          [1, t`Short name`],
          [2, t`Post`],
          [3, t`CMS code`],
          [4, t`Priority`],
          [5, t`Rotate out`],
          [6, t`Team`],
        ];
  if (rows[0]?.values.length === 8) columns.push([7, t`Specialty`]);
  const codeRows = flagged.filter(
    (row) => row.issues.includes("missingCode") || row.issues.includes("duplicateCode"),
  );
  const codeIssues = codeRows.length;
  const [codesOnly, setCodesOnly] = useState(false);
  const visible = codesOnly ? codeRows : !all && count > 0 ? flagged : checked;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="me-auto text-sm font-medium">
          <Trans>
            {count} of {total} rows need review
          </Trans>
        </p>
        {codeIssues > 0 && codeIssues < count && (
          <Button
            variant={codesOnly ? "default" : "outline"}
            size="sm"
            aria-pressed={codesOnly}
            onClick={() => setCodesOnly(!codesOnly)}
          >
            <Trans>CMS code issues ({codeIssues})</Trans>
          </Button>
        )}
        {count > 0 && count < total && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setAll(codesOnly || !all);
              setCodesOnly(false);
            }}
          >
            {all && !codesOnly ? t`Show issues only` : t`Show all rows`}
          </Button>
        )}
      </div>
      <div className="max-h-[48dvh] overflow-auto rounded-md border">
        <table className="w-full text-start text-sm">
          <thead className="sticky top-0 bg-muted">
            <tr>
              {[t`Row`, t`Check`, ...columns.map(([, label]) => label)].map((label) => (
                <th
                  key={label}
                  scope="col"
                  className="whitespace-nowrap p-2 text-start font-medium"
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map(({ line, issues, values }) => (
              <tr key={line} className="border-t align-top">
                <th scope="row" className="p-2 text-start tabular-nums">
                  {line}
                </th>
                <td className="min-w-44 p-2">
                  {issues.length
                    ? issues.map((issue) => <div key={issue}>{labels[issue]}</div>)
                    : t`One name match`}
                </td>
                {columns.map(([i]) => (
                  <td
                    key={`cell-${String.fromCharCode(65 + i)}${line}`}
                    className="max-w-60 break-words p-2"
                  >
                    {values[i] || "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function ContactCheck({
  view,
  month,
  unlocked,
  onSaved,
}: {
  view: DirectoryView;
  month: string;
  unlocked: boolean;
  onSaved: (result: HospitalResult<"confirmContacts">) => void;
}) {
  const { t } = useLingui();
  const doctors = view.doctors;
  const [preview, setPreview] = useState<ContactProposal>();
  const save = useManagedOperation();
  const error =
    save.error &&
    (preview && hospitalWriteUncertain(save.error) ? (
      <UncertainContactSave />
    ) : (
      save.error.message || t`Unable to review the list.`
    ));
  const picker = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const busy = save.pending;
  const [rows, setRows] = useState<ContactRows>();
  const [scope, setScope] = useState<ImportScope>();
  const batch = rows ? contactImport(rows, doctors, scope) : undefined;
  function close() {
    setOpen(false);
    setPreview(undefined);
    setScope(undefined);
    setRows(undefined);
    save.reset();
  }
  function review(
    selections?: HospitalInput<"confirmContacts">["selections"],
    deactivate?: string[],
  ) {
    if (!unlocked || !view.canManageDirectory) return;
    save.run(async (current) => {
      const options = { spaceId: view.spaceId };
      if (preview && selections) {
        const result = await hospitalApi(
          "confirmContacts",
          {
            draftId: preview.draftId,
            reviewKey: preview.reviewKey,
            selections,
            ...(deactivate?.length && { deactivate }),
          },
          options,
        );
        if (!current.isCurrent()) return;
        close();
        onSaved(result);
      } else if (batch) {
        setScope(batch.scope);
        const next = await hospitalApi(
          "prepareContacts",
          {
            month,
            scope: batch.scope,
            revision: view.revision,
            changes: batch.changes,
            skippedCodes: batch.skippedCodes,
            skippedCount: batch.skipped.length,
          },
          options,
        );
        if (current.isCurrent()) setPreview(next);
      } else if (view.repeatFrom) {
        setOpen(true);
        const next = await hospitalApi(
          "repeatContacts",
          { month, revision: view.revision },
          options,
        );
        if (current.isCurrent()) setPreview(next);
      }
    });
  }
  function check(file: File) {
    save.run(async (current) => {
      setScope(undefined);
      let next: ContactRows | undefined;
      try {
        if (file.size <= 5 * 1024 * 1024)
          next = readContactList(new Uint8Array(await file.arrayBuffer()));
      } catch {
        // A missing preview displays the local workbook-format error.
        next = undefined;
      }
      if (!current.isCurrent()) return;
      setRows(next);
      setOpen(true);
    });
  }
  return (
    <>
      <Button type="button" variant="outline" onClick={downloadContactTemplate}>
        <Trans>Download Excel template</Trans>
      </Button>
      <input
        hidden
        ref={picker}
        type="file"
        accept=".xlsx"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void check(file);
        }}
      />
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={() => picker.current?.click()}
      >
        <Trans>Check Excel</Trans>
      </Button>
      {unlocked && view.canManageDirectory && view.repeatFrom && (
        <Button type="button" variant="outline" disabled={busy} onClick={() => review()}>
          <Trans>Same contacts as {view.repeatFrom}</Trans>
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !busy) close();
        }}
      >
        <DialogContent
          showCloseButton={!busy}
          className="max-h-[90dvh] overflow-y-auto sm:max-w-5xl"
        >
          <DialogHeader>
            <DialogTitle>
              {preview ? t`Review import for ${month}` : t`Contact list check`}
            </DialogTitle>
            <DialogDescription>
              {preview
                ? t`CMS codes identify doctors by Corp ID.`
                : unlocked && view.canManageDirectory
                  ? t`Review sends the selected month's contact data to this workspace. No changes are saved until you confirm.`
                  : view.canManageDirectory
                    ? t`Local preview only. Unlock Edit before selecting the file to import changes.`
                    : t`Local preview only. No data is uploaded.`}
            </DialogDescription>
          </DialogHeader>
          {batch && unlocked && view.canManageDirectory && (
            <WorkbookScope
              value={batch.scope}
              disabled={busy}
              hasRotation
              onChange={(next) => {
                setScope(next);
                setPreview(undefined);
                save.reset();
              }}
            />
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {!!batch?.skipped.length && (
            <p className="text-sm text-destructive">
              <Trans>Excluded Excel row numbers: {batch.skipped.join(", ")}</Trans>
            </p>
          )}
          {preview ? (
            <ContactReview
              preview={preview}
              busy={busy || !!error}
              onConfirm={review}
              secondaryAction={
                error && (
                  <Button variant="outline" disabled={busy} onClick={() => review()}>
                    <Trans>Reload review</Trans>
                  </Button>
                )
              }
            />
          ) : rows ? (
            <>
              <Results rows={rows} doctors={doctors} />
              {view.canManageDirectory && unlocked && (
                <div className="flex justify-end">
                  <Button disabled={busy || !batch?.changes.length} onClick={() => review()}>
                    <Trans>Review import for {month}</Trans>
                  </Button>
                </div>
              )}
            </>
          ) : busy || error ? null : (
            <p role="alert" className="text-sm">
              <Trans>
                Could not read the list. Choose a single-sheet .xlsx file up to 5 MB with up to
                1,000 rows. Use the Contact List template. Store Corp IDs as text and avoid
                formulas.
              </Trans>
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
