import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { DoctorCombobox } from "../../hospital/DoctorCombobox";
import { excelColumnName } from "../ward-xlsx";
import type {
  ReviewCell,
  ReviewDoctor,
  ReviewIssue,
  ReviewNameDecision,
  ReviewNameEntry,
} from "./review-types";
import { reviewCellKey } from "./review-types";

type NameIssue = Extract<ReviewIssue, { kind: "name" }>;

function useIssueTitle(issue: NameIssue) {
  const { t } = useLingui();
  switch (issue.reason) {
    case "multiple":
      return t`Two doctors in one cell`;
    case "ambiguous":
      return t`Several possible matches`;
    case "spelling":
      return t`Different spellings`;
    case "unmatched":
      return t`Doctor name not matched`;
  }
}

type IssueProps = {
  doctors: readonly ReviewDoctor[];
  sheetName: (sheetIndex: number) => string;
  onLocate: (cell: ReviewCell, issueId?: string) => void;
};

function LocationButton({
  cell,
  children,
  sheetName,
  onLocate,
}: Pick<IssueProps, "sheetName" | "onLocate"> & { cell: ReviewCell; children?: ReactNode }) {
  return (
    <button
      type="button"
      onClick={() => onLocate(cell)}
      className="group grid w-full min-w-0 gap-1 rounded px-2 py-1.5 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children && <span className="break-words text-body-sm">{children}</span>}
      <span className="flex items-center gap-1 text-caption font-medium text-muted-foreground group-hover:underline">
        <span className="truncate">
          {sheetName(cell.sheetIndex)}!{excelColumnName(cell.column)}
          {cell.row + 1}
        </span>
        <ArrowUpRight aria-hidden="true" size={13} className="shrink-0" />
      </span>
    </button>
  );
}

function IssueListItem({
  issue,
  sheetName,
  onLocate,
  onSelect,
}: IssueProps & {
  issue: NameIssue;
  onSelect: () => void;
}) {
  const title = useIssueTitle(issue);
  const cells = issue.entries.map(({ cell }) => cell);
  const subtitle = [...new Set(issue.entries.map(({ raw }) => raw.trim()))].join(" / ");
  return (
    <button
      type="button"
      className="grid w-full gap-1 border-b border-border px-4 py-3 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => {
        onSelect();
        if (cells[0]) onLocate(cells[0], issue.id);
      }}
    >
      <span className="flex items-center gap-2 text-body-sm font-semibold">
        <span className="size-2 shrink-0 rounded-full bg-destructive" />
        {title}
      </span>
      {subtitle && <span className="line-clamp-2 break-words text-body-sm">{subtitle}</span>}
      {cells[0] && (
        <span className="truncate text-caption text-muted-foreground">
          {sheetName(cells[0].sheetIndex)}!{excelColumnName(cells[0].column)}
          {cells[0].row + 1}
          {cells.length > 1 ? ` +${cells.length - 1}` : ""}
        </span>
      )}
    </button>
  );
}

export function ReviewIssues({
  issues,
  active,
  onSelect,
  onName,
  ...props
}: IssueProps & {
  issues: readonly NameIssue[];
  active?: NameIssue;
  onSelect: (id?: string) => void;
  onName: (entries: readonly ReviewNameEntry[], decision: ReviewNameDecision) => void;
}) {
  const { t } = useLingui();
  return (
    <aside
      className="flex min-h-0 flex-col border-border md:border-s"
      aria-label={t`Review issues`}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        {active && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Back to review list`}
            onClick={() => onSelect()}
          >
            <ArrowLeft aria-hidden="true" />
          </Button>
        )}
        <h2 className="text-heading3 font-semibold">
          <Trans>To review</Trans>
        </h2>
        <span className="ms-auto tabular-nums text-body-sm text-muted-foreground">
          {issues.length}
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {active ? (
          <NameReview key={active.id} issue={active} {...props} onApply={onName} />
        ) : issues.length ? (
          issues.map((issue) => (
            <IssueListItem
              key={issue.id}
              issue={issue}
              {...props}
              onSelect={() => onSelect(issue.id)}
            />
          ))
        ) : (
          <p className="px-4 py-3 text-body-sm text-muted-foreground">
            <Trans>No items to review.</Trans>
          </p>
        )}
      </div>
    </aside>
  );
}

function NameReview({
  issue,
  doctors,
  sheetName,
  onLocate,
  onApply,
}: IssueProps & {
  issue: NameIssue;
  onApply: (entries: readonly ReviewNameEntry[], decision: ReviewNameDecision) => void;
}) {
  const { t } = useLingui();
  const title = useIssueTitle(issue);
  const [picked, setPicked] = useState(
    () =>
      new Set(
        (issue.reason === "ambiguous" ? issue.entries.slice(0, 1) : issue.entries).map(({ cell }) =>
          reviewCellKey(cell),
        ),
      ),
  );
  const [doctorId, setDoctorId] = useState<string>();
  const doctor = doctors.find(({ corpId }) => corpId === doctorId) ?? null;
  const suggestion = doctors.find(({ corpId }) => corpId === issue.suggestedCorpId);
  const suggestionSelected = suggestion?.corpId === doctor?.corpId;
  const candidates = new Set(issue.entries.flatMap(({ candidates }) => candidates));
  const ordered = [...doctors].sort(
    (a, b) =>
      Number(candidates.has(b.corpId)) - Number(candidates.has(a.corpId)) ||
      a.name.localeCompare(b.name),
  );
  const selected = issue.entries.filter(({ cell }) => picked.has(reviewCellKey(cell)));
  return (
    <div className="grid gap-3 p-4">
      <h3 className="text-heading3 font-semibold">{title}</h3>
      {suggestion && (
        <section
          aria-label={t`Suggested doctor`}
          className="grid gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-2"
        >
          <h4 className="text-caption font-medium text-muted-foreground">
            <Trans>Suggested doctor</Trans>
          </h4>
          <div className="flex items-center justify-between gap-2">
            <div className="grid min-w-0 gap-0.5 text-body-sm">
              <span className="break-words font-semibold">{suggestion.name}</span>
              <span className="break-all text-caption text-muted-foreground">
                <Trans>Corp ID {suggestion.corpId}</Trans>
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={suggestionSelected}
              onClick={() => setDoctorId(suggestion.corpId)}
            >
              {suggestionSelected ? <Trans>Selected</Trans> : <Trans>Select</Trans>}
            </Button>
          </div>
        </section>
      )}
      <ul className="max-h-48 divide-y divide-border overflow-auto rounded-md border border-border">
        {issue.entries.map((entry) => {
          const key = reviewCellKey(entry.cell);
          return (
            <li key={key} className="flex items-stretch">
              <input
                type="checkbox"
                className="mx-2 mt-2 self-start"
                aria-label={t`Select ${entry.raw} at ${excelColumnName(entry.cell.column)}${entry.cell.row + 1}`}
                checked={picked.has(key)}
                onChange={(event) => {
                  const next = new Set(picked);
                  if (event.target.checked) next.add(key);
                  else next.delete(key);
                  setPicked(next);
                }}
              />
              <LocationButton cell={entry.cell} sheetName={sheetName} onLocate={onLocate}>
                {entry.raw}
              </LocationButton>
            </li>
          );
        })}
      </ul>
      {issue.references?.length ? (
        <section aria-label={t`Matching names in the workbook`} className="grid gap-1.5">
          <h4 className="text-body-sm font-medium">
            <Trans>Matching names in the workbook</Trans>
          </h4>
          <div className="grid grid-cols-2 gap-2">
            {issue.references.map(({ cell, raw }) => (
              <div key={reviewCellKey(cell)} className="min-w-0 rounded-md border border-border">
                <LocationButton cell={cell} sheetName={sheetName} onLocate={onLocate}>
                  {raw}
                </LocationButton>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {selected.some(({ inSheetEditable }) => inSheetEditable) && (
        <p className="text-caption text-muted-foreground">
          <Trans>Double-click the name in the worksheet to edit it directly.</Trans>
        </p>
      )}
      {selected.some(({ editable, inSheetEditable }) => !editable && !inSheetEditable) && (
        <p className="text-caption text-muted-foreground">
          <Trans>Some selected cells can only be corrected in Excel.</Trans>
        </p>
      )}
      <div className="grid gap-1.5">
        <label htmlFor="ward-review-doctor" className="text-body-sm font-medium">
          <Trans>Doctor to confirm</Trans>
        </label>
        <DoctorCombobox
          id="ward-review-doctor"
          doctors={ordered}
          value={doctor}
          onValueChange={(value) => setDoctorId(value?.corpId)}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!doctor || !selected.length || selected.some(({ editable }) => !editable)}
          onClick={() => doctor && onApply(selected, { corpId: doctor.corpId, replace: true })}
        >
          <Trans>Correct selected names</Trans>
        </Button>
        {issue.reason !== "multiple" && (
          <Button
            variant="outline"
            disabled={!doctor || !selected.length}
            onClick={() => doctor && onApply(selected, { corpId: doctor.corpId, replace: false })}
          >
            <Trans>Link doctor, keep Excel name</Trans>
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={!selected.length}
          onClick={() => onApply(selected, { corpId: null })}
        >
          <Trans>Keep as ordinary text</Trans>
        </Button>
      </div>
    </div>
  );
}
