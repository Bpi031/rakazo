import { Trans, useLingui } from "@lingui/react/macro";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileInput, Undo2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Navigate, useBeforeUnload, useMatch, useSearchParams } from "react-router-dom";
import { downloadArtifactBytes } from "../../../lib/pages/artifact-open";
import { useSpaceQueries } from "../../../lib/query/query";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { workbookMime } from "../../hospital/ward/contact-workbook";
import { useWardMonths, wardMonthKey } from "../../hospital/ward/use-ward-months";
import { WardExchange } from "../../hospital/ward/WardExchange";
import { normalizeAssignmentName } from "../assignment-label";
import { excelColumnName, importWardXlsx } from "../ward-xlsx";
import { ReviewIssues } from "./ReviewIssues";
import { ReviewWorksheet } from "./ReviewWorksheet";
import { analyzeWardNames } from "./review-analysis";
import { indexReviewNames } from "./review-people";
import type { MonthReview, ReviewDraft } from "./review-session";
import { emptyDraft } from "./review-session";
import type {
  ReviewCell,
  ReviewColumnOverride,
  ReviewEditableName,
  ReviewNameDecision,
  ReviewNameEntry,
} from "./review-types";
import { reviewCellKey } from "./review-types";
import { exportReviewedWardXlsx } from "./review-xlsx";

const workbookPath = "/app/ward-assignment";
const contactsPath = `${workbookPath}/roster`;
const monthFormat = /^20\d{2}-(0[1-9]|1[0-2])$/;
const blankDraft = emptyDraft();

type ColumnTarget = { sheetIndex: number; column: number };
type ReviewView = {
  sheetIndex?: number;
  activeId?: string;
  focus?: ReviewCell & { request: number };
  columnTarget?: ColumnTarget;
};

type WorkbookReview = MonthReview & { history: ReviewDraft[] };

export function WardAssignmentReviewPage() {
  const legacy = useMatch(contactsPath);
  const [query] = useSearchParams();
  if (legacy) return <Navigate replace to={{ pathname: workbookPath, search: query.toString() }} />;
  return <WardWorkspace />;
}

function WardWorkspace() {
  const account = useQuery(useSpaceQueries().me.queryOptions());
  if (account.isError)
    return (
      <p className="p-6" role="alert">
        <Trans>Could not open this workspace.</Trans>
      </p>
    );
  if (!account.data)
    return (
      <p className="p-6" role="status">
        <Trans>Opening Ward Assignment Check…</Trans>
      </p>
    );
  const scope = JSON.stringify([account.data.userId, account.data.spaceId]);
  return (
    <SpaceRpcProvider spaceId={account.data.spaceId}>
      <WardReview key={scope} scope={scope} />
    </SpaceRpcProvider>
  );
}

function WardReview({ scope }: { scope: string }) {
  const { t } = useLingui();
  const client = useQueryClient();
  const [search, setSearch] = useSearchParams();
  const now = new Date();
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const selectedMonth = search.get("month") ?? "";
  const month = monthFormat.test(selectedMonth) ? selectedMonth : defaultMonth;
  const [reviews, setReviews] = useState<Record<string, WorkbookReview>>({});
  const months = useWardMonths(scope, month, Object.keys(reviews));
  const shared = months[month]?.view;
  const [views, setViews] = useState<Record<string, ReviewView>>({});
  const [pendingFile, setPendingFile] = useState<{ file: File; month: string } | null>(null);
  const [openingWorkbook, setOpeningWorkbook] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const current = reviews[month];
  const workbook = current?.workbook;
  const draft = current?.draft ?? blankDraft;
  const hasReviewHistory = !!current?.history.length;
  const view = views[month];
  const sheetIndex = view?.sheetIndex ?? workbook?.sheets[0]?.source?.native?.index ?? 0;
  const { activeId, focus, columnTarget } = view ?? {};

  // The ward endpoint projects verified, active Doctor Contact List entries for this
  // workspace. Never fall back to a personal contact list, even on an empty response.
  const analyzed = useMemo(
    () =>
      Object.entries(reviews).map(([key, review]) => {
        const doctors = months[key]?.view?.doctors;
        if (!doctors) return { key, review };
        const result = analyzeWardNames(review.workbook, doctors, review.draft);
        return { key, review, result, signature: JSON.stringify(result.namePatches) };
      }),
    [reviews, months],
  );
  const active = analyzed.find((entry) => entry.key === month);
  const result = active?.result;
  const patches = result?.namePatches ?? [];
  const issues = result?.issues ?? [];
  const markers = useMemo(
    () =>
      result?.issues.flatMap((issue) =>
        issue.entries.map(({ cell }) => ({ ...cell, issueId: issue.id })),
      ) ?? [],
    [result],
  );
  const hasDoctorRegion = result?.regions.some(({ kind }) => kind === "doctor");
  const workbookName = workbook?.nativeWorkbook?.fileName;

  useBeforeUnload((event) => {
    if (
      !analyzed.some(({ review, result, signature }) =>
        result
          ? result.namePatches.length && review.downloaded !== signature
          : review.history.length > 0,
      )
    )
      return;
    event.preventDefault();
    event.returnValue = "";
  });

  function updateReview(update: (review: WorkbookReview) => WorkbookReview) {
    setReviews((previous) => {
      const review = previous[month];
      return review ? { ...previous, [month]: update(review) } : previous;
    });
  }

  function updateView(change: Partial<ReviewView>) {
    setViews((previous) => ({ ...previous, [month]: { ...previous[month], ...change } }));
  }

  function setActiveId(activeId?: string) {
    updateView({ activeId });
  }

  function apply(next: ReviewDraft) {
    if (openingWorkbook || !current) return;
    updateReview((review) => ({
      ...review,
      history: [...review.history, review.draft],
      draft: next,
    }));
    setError("");
  }

  function undo() {
    if (openingWorkbook || !hasReviewHistory) return;
    updateReview((review) => ({
      ...review,
      draft: review.history.at(-1)!,
      history: review.history.slice(0, -1),
    }));
    setActiveId(undefined);
    setError("");
  }

  function locate(cell: ReviewCell, issueId?: string) {
    updateView({
      sheetIndex: cell.sheetIndex,
      focus: { ...cell, request: (focus?.request ?? 0) + 1 },
      ...(issueId && { activeId: issueId }),
    });
  }

  function sheetName(index: number) {
    return (
      workbook?.sheets.find((sheet) => sheet.source?.native?.index === index)?.name ?? t`Worksheet`
    );
  }

  async function openWorkbook(file: File, uploadMonth: string) {
    if (openingWorkbook) return;
    setError("");
    setOpeningWorkbook(true);
    try {
      if (!file.name.toLowerCase().endsWith(".xlsx"))
        throw new Error(t`Choose an Excel .xlsx file.`);
      const imported = importWardXlsx(new Uint8Array(await file.arrayBuffer()), file.name);
      setReviews((previous) => ({
        ...previous,
        [uploadMonth]: { workbook: imported, draft: emptyDraft(), history: [] },
      }));
      setViews((previous) => ({ ...previous, [uploadMonth]: {} }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t`Could not open the workbook.`);
    } finally {
      setOpeningWorkbook(false);
    }
  }

  function reviewNames(entries: readonly ReviewNameEntry[], decision: ReviewNameDecision) {
    const nameDecisions = new Map(draft.nameDecisions);
    for (const { cell } of entries) nameDecisions.set(reviewCellKey(cell), decision);
    apply({ ...draft, nameDecisions });
    setActiveId(undefined);
  }

  function editWorkbookName(
    cell: ReviewCell,
    input: string,
    mode: "name" | "full",
    corpId?: string,
  ) {
    const key = reviewCellKey(cell);
    const editable = result?.editableNames.get(key);
    const name = input.trim();
    if (!editable || !name || !/\p{L}/u.test(name) || /^[=\d]+/u.test(name))
      return t`Enter a doctor name.`;
    const { raw, start, end }: ReviewEditableName = editable;
    const value = mode === "full" ? input : raw.slice(0, start) + name + raw.slice(end);
    const chosen =
      corpId && shared?.doctors.find((doctor) => doctor.corpId === corpId && doctor.name === name);
    if (corpId && !chosen) return t`Choose a doctor from the Doctor Contact List.`;
    if (value === raw && !chosen) return;
    if (value.trim().length > 160) return t`Keep the name and its notes within 160 characters.`;
    const sheet = workbook?.sheets.find(({ source }) => source?.native?.index === cell.sheetIndex);
    const column = sheet?.source?.native?.columns[cell.column]?.key;
    if (!sheet || !column) return t`Could not edit this cell.`;
    const original = sheet.rows[cell.row]?.cells[column] ?? "";
    const nameDecisions = new Map(draft.nameDecisions);
    const names = indexReviewNames(shared?.doctors ?? []);
    const sameIdentityText =
      normalizeAssignmentName(names.parse(raw).name) ===
      normalizeAssignmentName(names.parse(value).name);
    const decision = nameDecisions.get(key);
    if (chosen) nameDecisions.set(key, { corpId: chosen.corpId, replace: false });
    else if (decision?.corpId && sameIdentityText)
      nameDecisions.set(key, { ...decision, replace: false });
    else nameDecisions.delete(key);
    const nameEdits = new Map(draft.nameEdits);
    if (value === original) nameEdits.delete(key);
    else nameEdits.set(key, { ...cell, value });
    apply({ ...draft, nameDecisions, nameEdits });
    setActiveId(undefined);
  }

  function changeColumn(target: ColumnTarget, override?: ReviewColumnOverride) {
    const columnOverrides = draft.columnOverrides.filter(
      ({ sheetIndex, column }) => sheetIndex !== target.sheetIndex || column !== target.column,
    );
    if (override) columnOverrides.push(override);
    apply({ ...draft, columnOverrides });
    updateView({ columnTarget: undefined });
  }

  function download() {
    const source = workbook?.nativeWorkbook;
    if (!source || !patches.length) return;
    setError("");
    try {
      const bytes = exportReviewedWardXlsx(source.bytes, patches);
      downloadArtifactBytes(
        source.fileName.replace(/\.xlsx$/i, " - reviewed.xlsx"),
        workbookMime,
        bytes,
      );
      updateReview((review) => ({ ...review, downloaded: active?.signature }));
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t`Could not download the corrected workbook.`,
      );
    }
  }

  if (!shared) {
    return months[month]?.error ? (
      <div className="flex items-center gap-2 p-6">
        <p className="text-destructive" role="alert">
          <Trans>Could not load names from the Doctor Contact List.</Trans>
        </p>
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            void client.refetchQueries({ queryKey: wardMonthKey(scope, month), exact: true })
          }
        >
          <Trans>Retry</Trans>
        </Button>
      </div>
    ) : (
      <p className="p-6" role="status">
        <Trans>Loading doctor names…</Trans>
      </p>
    );
  }

  return (
    <main className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        <h1 className="me-2 text-heading2 font-semibold">
          <Trans>Ward Assignment Check</Trans>
        </h1>
        <label
          htmlFor="ward-review-month"
          className="flex items-center gap-1.5 text-body-sm text-muted-foreground"
        >
          <Trans>Workbook month</Trans>
          <Input
            id="ward-review-month"
            type="month"
            size="sm"
            value={month}
            className="w-36"
            onChange={(event) => {
              if (monthFormat.test(event.target.value))
                setSearch({ month: event.target.value }, { replace: true });
            }}
          />
        </label>
        <div className="ms-auto flex flex-wrap items-center gap-2">
          <input
            ref={input}
            type="file"
            hidden
            accept=".xlsx"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file && hasReviewHistory) setPendingFile({ file, month });
              else if (file) void openWorkbook(file, month);
            }}
          />
          <Button
            size="sm"
            disabled={openingWorkbook}
            variant={workbook || shared.handoff ? "outline" : "default"}
            onClick={() => input.current?.click()}
          >
            <FileInput aria-hidden="true" data-icon="inline-start" />
            {openingWorkbook ? (
              <Trans>Opening workbook…</Trans>
            ) : workbook ? (
              <Trans>Replace workbook</Trans>
            ) : (
              <Trans>Upload Ward Assignment</Trans>
            )}
          </Button>
          {patches.length > 0 && (
            <Button
              size="sm"
              variant={shared.canPublish ? "outline" : "default"}
              disabled={openingWorkbook}
              onClick={download}
            >
              <Download aria-hidden="true" data-icon="inline-start" />
              <Trans>Download corrected Excel</Trans>
            </Button>
          )}
        </div>
      </header>
      <WardExchange
        key={month}
        scope={scope}
        month={month}
        view={shared}
        workbook={workbook}
        analysis={result}
        patches={patches}
        ready={!openingWorkbook && !!result?.assignments.length && !issues.length}
        onPublished={() =>
          updateReview((review) =>
            review.workbook === workbook ? { ...review, downloaded: active?.signature } : review,
          )
        }
      />
      {error && (
        <p role="alert" className="border-b border-border px-4 py-2 text-body-sm text-destructive">
          {error}
        </p>
      )}
      {workbook && result ? (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-border px-4 py-1.5 text-body-sm">
            <span className="me-auto max-w-2xl truncate font-medium" title={workbookName}>
              {workbookName}
            </span>
            {!shared.doctors.length ? (
              <Trans>No verified, active doctors in the Doctor Contact List.</Trans>
            ) : !hasDoctorRegion ? (
              <Trans>
                No doctor columns recognized. Right-click a column header to identify it.
              </Trans>
            ) : patches.length ? (
              <span role="status">
                <Trans>Changed cells: {patches.length}</Trans>
              </span>
            ) : !issues.length ? (
              <span role="status">
                <Trans>No corrections needed. Keep using the original workbook.</Trans>
              </span>
            ) : null}
            {hasReviewHistory && (
              <Button variant="ghost" size="sm" disabled={openingWorkbook} onClick={undo}>
                <Undo2 aria-hidden="true" data-icon="inline-start" />
                <Trans>Undo</Trans>
              </Button>
            )}
          </div>
          <div
            className="min-h-0 flex-1 overflow-auto md:grid md:grid-cols-[minmax(0,1fr)_22rem] md:overflow-hidden"
            inert={openingWorkbook}
          >
            <div className="flex h-[55vh] min-h-0 min-w-0 flex-col md:h-full">
              <ReviewWorksheet
                workbook={workbook}
                month={month}
                sheetIndex={sheetIndex}
                onSheetChange={(sheetIndex) => updateView({ sheetIndex, focus: undefined })}
                regions={result.regions}
                markers={markers}
                focus={focus}
                edits={patches}
                editableNames={result.editableNames}
                doctors={shared.doctors}
                onNameEdit={editWorkbookName}
                onIssueClick={setActiveId}
                onColumnMenu={(sheetIndex, column) =>
                  updateView({ columnTarget: { sheetIndex, column } })
                }
              />
            </div>
            <ReviewIssues
              issues={issues}
              active={issues.find(({ id }) => id === activeId)}
              doctors={shared.doctors}
              sheetName={sheetName}
              onLocate={locate}
              onSelect={setActiveId}
              onName={reviewNames}
            />
          </div>
        </>
      ) : shared.handoff ? null : (
        <section className="grid flex-1 place-content-center justify-items-start gap-2 p-6">
          <h2 className="text-heading3 font-semibold">
            <Trans>Check a completed workbook</Trans>
          </h2>
          <p className="max-w-md text-body-sm text-muted-foreground">
            {shared.doctors.length ? (
              <Trans>
                Upload an Excel workbook to check names against the Doctor Contact List and resolve
                conflicts across worksheets.
              </Trans>
            ) : (
              <Trans>No verified, active doctors in the Doctor Contact List.</Trans>
            )}
          </p>
        </section>
      )}
      {columnTarget && result && (
        <ReviewColumnDialog
          key={`${columnTarget.sheetIndex}:${columnTarget.column}`}
          target={columnTarget}
          sheetName={sheetName(columnTarget.sheetIndex)}
          current={draft.columnOverrides.find(
            ({ sheetIndex, column }) =>
              sheetIndex === columnTarget.sheetIndex && column === columnTarget.column,
          )}
          onClose={() => updateView({ columnTarget: undefined })}
          onApply={(override) => changeColumn(columnTarget, override)}
        />
      )}
      {pendingFile && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingFile(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <Trans>Replace the workbook?</Trans>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <Trans>The current review and its confirmed changes will be cleared.</Trans>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>
                <Trans>Cancel</Trans>
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  const { file, month } = pendingFile;
                  setPendingFile(null);
                  void openWorkbook(file, month);
                }}
              >
                <Trans>Replace workbook</Trans>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </main>
  );
}

function ReviewColumnDialog({
  target,
  sheetName,
  current,
  onClose,
  onApply,
}: {
  target: ColumnTarget;
  sheetName: string;
  current?: ReviewColumnOverride;
  onClose: () => void;
  onApply: (override?: ReviewColumnOverride) => void;
}) {
  const { t } = useLingui();
  const [type, setType] = useState<string>(
    current?.kind === "doctor" || current?.kind === "text" ? current.kind : "auto",
  );
  const columnName = excelColumnName(target.column);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogTitle>
          <Trans>
            Review column {columnName} in {sheetName}
          </Trans>
        </DialogTitle>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (type === "doctor" || type === "text") onApply({ ...target, kind: type });
            else onApply();
          }}
        >
          <Field>
            <FieldLabel htmlFor="review-column-type">
              <Trans>Column contains</Trans>
            </FieldLabel>
            <OptionSelect
              id="review-column-type"
              value={type}
              onValueChange={setType}
              options={[
                { value: "auto", label: t`Detect automatically` },
                { value: "doctor", label: t`Doctor names` },
                { value: "text", label: t`Ordinary worksheet text` },
              ]}
            />
          </Field>
          <p className="text-caption text-muted-foreground">
            <Trans>Applies to this workbook only.</Trans>
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit">
              <Trans>Apply and recheck</Trans>
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
