import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  HospitalDoctor,
  HospitalInput,
  LeaveEntry,
  LeaveRequest,
  LeaveVersion,
} from "@rakazo/contracts";
import {
  latestLeave,
  leaveCategoryCodes,
  leaveDateRange,
  leaveDays,
  leaveReasonLabel,
  leaveTypeLabel,
  withinLeaveDeadline,
} from "@rakazo/contracts";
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
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
  Textarea,
} from "@rakazo/ui-web";
import type { ReactNode, RefObject } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CallRequestApiError } from "../../../lib/call-requests";
import { leaveManagementPath } from "../../../lib/hospital-routes";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { hospitalApi, hospitalWriteUncertain } from "../api";
import { DoctorCombobox } from "../DoctorCombobox";
import { LeaveReasonsField } from "./LeaveReasonsField";
import { formatLeaveDates } from "./leave-date-label";
import { LeaveWarning } from "./leave-warning";
import { RequestFacts } from "./RequestFacts";
import type { RequestDraftStore, RequestEditorDraft } from "./request-editor";
import {
  changeLeaveDates,
  changeLeavePart,
  isFullLeaveCancellation,
  requestDraftChanged,
  requestEditorDraft,
} from "./request-editor";

export function Failure({ error }: { error: Error | null }) {
  return error ? (
    <p className="text-body-sm text-destructive" role="alert">
      {error.message}
    </p>
  ) : null;
}
export function currentMonth() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 7);
}
const categoryOptions = leaveCategoryCodes.map((value) => ({
  value,
  label: leaveTypeLabel(value, true),
}));
export function toLeaveEntry(version: LeaveVersion): LeaveEntry {
  const { type, start, end, startHalf, endHalf, excludedDates, notes, additionalReasons } = version;
  return {
    type,
    start,
    end,
    startHalf,
    endHalf,
    excludedDates,
    notes,
    ...(additionalReasons?.length && { additionalReasons }),
  };
}
function leaveKind(entry: LeaveEntry) {
  return entry.additionalReasons?.length
    ? leaveReasonLabel(entry)
    : leaveTypeLabel(entry.type, true);
}

export function describeLeave(entry: LeaveEntry, locale = "en") {
  const date = formatLeaveDates(entry, locale);
  const kind = leaveKind(entry);
  if (isFullLeaveCancellation(entry)) return `Cancel leave / ${kind} / ${date}`;
  return [
    kind,
    date,
    ...(entry.excludedDates?.length ? [`Except ${entry.excludedDates.join(", ")}`] : []),
  ].join(" / ");
}

export function RequestForm({
  firstStart,
  month,
  doctors,
  request,
  spaceId,
  applyGuest,
  managerSpaceId,
  embedded = false,
  onCancel,
  onSaved,
  holidays = [],
  hideHeading = false,
  draftStore,
  dialog,
}: {
  firstStart?: string;
  month: string;
  doctors: readonly (Pick<HospitalDoctor, "id" | "corpId" | "name" | "verified" | "active"> &
    Pick<Partial<HospitalDoctor>, "aliases">)[];
  request?: LeaveRequest;
  spaceId?: string;
  applyGuest?: (input: Omit<HospitalInput<"apply">, "spaceId">) => Promise<void>;
  managerSpaceId?: string;
  embedded?: boolean;
  onCancel: () => void;
  onSaved: () => void;
  holidays?: readonly string[];
  hideHeading?: boolean;
  draftStore?: RequestDraftStore;
  dialog?: {
    title: ReactNode;
    description?: ReactNode;
    returnFocus?: RefObject<HTMLButtonElement | null>;
  };
}) {
  const { t, i18n } = useLingui();
  const parts = [
    { value: "FULL", label: t`Full day` },
    { value: "AM", label: t`AM` },
    { value: "PM", label: t`PM` },
  ] as const;
  const id = useId();
  const [discardOpen, setDiscardOpen] = useState(false);
  const previous = request && latestLeave(request);
  const starting =
    previous?.status === "declined" && request
      ? (latestLeave(request, true) ?? previous)
      : previous;
  const base = requestEditorDraft(
    starting
      ? toLeaveEntry(starting)
      : {
          type: "L6",
          start: `${month}-01`,
          end: `${month}-01`,
          startHalf: "FULL",
          endHalf: "FULL",
          notes: "",
        },
    doctors.find((doctor) => doctor.id === request?.doctorId)?.corpId ?? "",
    previous?.version,
    request?.doctorId,
  );
  const [draft, setDraftState] = useState(() => draftStore?.entries.get(draftStore.key) ?? base);
  const { entry, corpId, doctorId, expectedVersion } = draft;
  const operation = useRef(draft.operation);
  const dirty = requestDraftChanged(draft, base);
  const stale =
    expectedVersion !== previous?.version ||
    (!!request && (corpId !== base.corpId || doctorId !== request.doctorId));
  function change(next: RequestEditorDraft) {
    setDraftState(next);
    if (draftStore) {
      if (requestDraftChanged(next, base) || next.operation) {
        draftStore.entries.set(draftStore.key, next);
        draftStore.onEdit?.(next, base);
      } else draftStore.entries.delete(draftStore.key);
    }
  }
  function setEntry(next: LeaveEntry) {
    change({ ...draft, entry: next });
  }
  function discard() {
    change(base);
    operation.current = undefined;
    save.reset();
  }
  const single = entry.start === entry.end;
  const period = leaveDateRange(entry.start, entry.end);
  const days = leaveDays(entry, holidays);
  const allowed = withinLeaveDeadline(
    entry,
    firstStart,
    starting?.status === "declined" ? undefined : starting,
  );
  const valid = period.length > 0 && (!!request || leaveDays(entry) > 0);
  const save = useManagedOperation();
  const submitActions = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // In a short dialog the error can push both the message and retry button below the fold.
    if (dialog && save.error) submitActions.current?.scrollIntoView({ block: "nearest" });
  }, [!!dialog, save.error]);
  function dates(start: string, end: string) {
    change(changeLeaveDates(draft, start, end));
  }
  const people = doctors.filter((doctor) => doctor.active && doctor.verified);
  const selectedDoctor = people.find(
    (doctor) => doctor.id === doctorId && doctor.corpId === corpId,
  );
  const canSubmit =
    (applyGuest || spaceId || !!selectedDoctor) &&
    allowed &&
    valid &&
    !stale &&
    (entry.type !== "L12" || !!entry.notes.trim());
  const confirmDiscard = !!dialog && !draftStore && dirty;
  function requestClose() {
    if (save.pending) return;
    if (confirmDiscard) setDiscardOpen(true);
    else onCancel();
  }
  const form = (
    <form
      className={embedded || dialog ? "space-y-5" : "max-w-2xl space-y-5 rounded-xl border p-4"}
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit || save.pending) return;
        save.run(async (scope) => {
          const payload = JSON.stringify({
            entry,
            requestId: request?.id,
            expectedVersion,
            doctorId,
            corpId,
          });
          if (operation.current?.payload !== payload)
            operation.current = { payload, id: crypto.randomUUID() };
          change({ ...draft, operation: operation.current });
          const input = {
            entry,
            requestId: request?.id,
            expectedVersion,
            operationId: operation.current.id,
          };
          try {
            if (applyGuest) await applyGuest(input);
            else if (spaceId) await hospitalApi("apply", { ...input, spaceId });
            else
              await hospitalApi(
                "proxy",
                { ...input, doctorId, corpId },
                { spaceId: managerSpaceId },
              );
          } catch (error) {
            if (
              (spaceId || applyGuest) &&
              (hospitalWriteUncertain(error) ||
                (error instanceof CallRequestApiError &&
                  (error.status < 400 || error.status >= 500)))
            ) {
              throw new Error(
                t`Your request may have been saved. Retry here without changing it. If you leave this page, check with your manager before submitting again.`,
                { cause: error },
              );
            }
            throw error;
          }
          if (scope.isCurrent()) {
            if (draftStore) draftStore.entries.delete(draftStore.key);
            onSaved();
          }
        });
      }}
    >
      {!hideHeading && !dialog && (
        <SectionHeading as="h2">
          {request
            ? t`Amend leave`
            : spaceId || applyGuest
              ? t`Apply for leave`
              : t`Enter leave for a doctor`}
        </SectionHeading>
      )}
      {stale && (
        <p role="alert" className="text-body-sm text-warning">
          <Trans>
            This request changed while you were editing. Your draft is kept. Discard these edits to
            load the current version.
          </Trans>
        </p>
      )}
      {draftStore && dirty && (
        <div className="flex items-center gap-3 text-body-sm text-muted-foreground">
          <Trans>Unsaved changes</Trans>
          <Button type="button" variant="ghost" size="sm" disabled={save.pending} onClick={discard}>
            <Trans>Discard edits</Trans>
          </Button>
        </div>
      )}
      <fieldset disabled={save.pending}>
        <FieldGroup>
          {!spaceId && !applyGuest && (
            <Field>
              <FieldLabel htmlFor={`${id}doctor`}>
                <Trans>Doctor</Trans>
              </FieldLabel>
              <DoctorCombobox
                id={`${id}doctor`}
                value={selectedDoctor ?? null}
                disabled={!!request || save.pending}
                doctors={people.toSorted(
                  (a, b) => a.name.localeCompare(b.name) || a.corpId.localeCompare(b.corpId),
                )}
                onValueChange={(doctor) =>
                  change({ ...draft, doctorId: doctor?.id, corpId: doctor?.corpId ?? "" })
                }
                required
              />
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor={`${id}type`}>
              <Trans>Leave type</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${id}type`}
              value={entry.type}
              options={categoryOptions}
              onValueChange={(type) => setEntry({ ...entry, type })}
            />
          </Field>
          <LeaveReasonsField
            type={entry.type}
            reasons={entry.additionalReasons}
            onChange={(additionalReasons) => {
              const { additionalReasons: _, ...fields } = entry;
              setEntry(additionalReasons.length ? { ...fields, additionalReasons } : fields);
            }}
            disabled={save.pending}
          />
          {firstStart && (
            <p className={allowed ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
              <Trans>
                New leave starts on or after {firstStart}. Contact your manager for exceptions.
              </Trans>
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field className="min-w-0">
              <FieldLabel htmlFor={`${id}start`}>
                <Trans>From</Trans>
              </FieldLabel>
              <Input
                type="date"
                id={`${id}start`}
                required
                min={request ? undefined : firstStart}
                value={entry.start}
                onChange={(event) => {
                  const date = event.target.value;
                  dates(date, single || entry.end < date ? date : entry.end);
                }}
              />
            </Field>
            <Field className="min-w-0">
              <FieldLabel htmlFor={`${id}end`}>
                <Trans>To</Trans>
              </FieldLabel>
              <Input
                type="date"
                id={`${id}end`}
                min={entry.start}
                required
                value={entry.end}
                onChange={(event) => dates(entry.start, event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}first`}>{single ? t`Duration` : t`First day`}</FieldLabel>
              <OptionSelect
                id={`${id}first`}
                value={entry.startHalf}
                options={single ? parts : parts.filter((p) => p.value !== "AM")}
                onValueChange={(startHalf) => change(changeLeavePart(draft, startHalf))}
              />
            </Field>
            {!single && (
              <Field>
                <FieldLabel htmlFor={`${id}last`}>
                  <Trans>Last day</Trans>
                </FieldLabel>
                <OptionSelect
                  id={`${id}last`}
                  value={entry.endHalf}
                  options={parts.filter((p) => p.value !== "PM")}
                  onValueChange={(endHalf) => change(changeLeavePart(draft, endHalf, true))}
                />
              </Field>
            )}
          </div>
          {draft.adjustedDate && !single && (
            <p role="status" className="text-body-sm text-warning">
              <Trans>
                {draft.adjustedDate} changed from AM to full day for this multi-day request.
              </Trans>
            </p>
          )}
          {request && period.length > 0 && (
            <details>
              <summary className="cursor-pointer text-body-sm">
                <Trans>Remove dates or cancel leave</Trans>
              </summary>
              <div className="my-2 flex max-h-44 flex-wrap gap-2 overflow-y-auto">
                {period.map((day) => {
                  const removed = entry.excludedDates?.includes(day) ?? false;
                  return (
                    <Button
                      type="button"
                      key={day}
                      size="sm"
                      aria-pressed={removed}
                      variant={removed ? "destructive" : "outline"}
                      onClick={() =>
                        setEntry({
                          ...entry,
                          excludedDates: removed
                            ? entry.excludedDates?.filter((d) => d !== day)
                            : [...(entry.excludedDates ?? []), day].sort(),
                        })
                      }
                    >
                      {removed ? t`Removed ${day}` : day}
                    </Button>
                  );
                })}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setEntry({ ...entry, excludedDates: leaveDays(entry) ? period : [] })
                }
              >
                {leaveDays(entry) ? t`Remove all days` : t`Restore all days`}
              </Button>
            </details>
          )}
          {entry.excludedDates?.length ? (
            <p className="text-body-sm font-medium">{describeLeave(entry, i18n.locale)}</p>
          ) : null}
          <Field>
            <FieldLabel htmlFor={`${id}notes`}>
              {entry.type === "L12"
                ? t`Reason (required)`
                : entry.type === "L4"
                  ? t`Exam details`
                  : t`Notes`}
            </FieldLabel>
            <Textarea
              id={`${id}notes`}
              required={entry.type === "L12"}
              maxLength={1200}
              value={entry.notes}
              onChange={(event) => setEntry({ ...entry, notes: event.target.value })}
            />
          </Field>
        </FieldGroup>
      </fieldset>
      {valid ? (
        <p className="text-body-sm text-muted-foreground">
          {holidays.length ? (
            <Plural
              value={days}
              one="# day excluding configured holidays"
              other="# days excluding configured holidays"
            />
          ) : (
            <Plural value={days} one="# calendar day" other="# calendar days" />
          )}
          {request && latestLeave(request, true)
            ? t`. Current approval stays in effect until the change is approved.`
            : ""}
        </p>
      ) : (
        <p role="alert">
          <Trans>Select a valid period of up to 367 days.</Trans>
        </p>
      )}
      <div ref={submitActions} className="space-y-3 scroll-mb-4">
        <Failure error={save.error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={save.pending || !canSubmit}>
            {request ? t`Submit change` : t`Submit for approval`}
          </Button>
          <Button variant="ghost" type="button" disabled={save.pending} onClick={requestClose}>
            {draftStore ? t`Back to requests` : t`Cancel`}
          </Button>
        </div>
      </div>
    </form>
  );
  if (!dialog) return form;
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (save.pending || confirmDiscard) details.cancel();
        requestClose();
      }}
    >
      <DialogContent
        finalFocus={dialog.returnFocus}
        showCloseButton={!save.pending}
        className="max-h-[min(90dvh,48rem)] overflow-y-auto overscroll-contain sm:max-w-2xl"
      >
        <DialogHeader className="pe-8">
          <DialogTitle>{dialog.title}</DialogTitle>
          {dialog.description && <DialogDescription>{dialog.description}</DialogDescription>}
        </DialogHeader>
        {form}
      </DialogContent>
      {discardOpen && (
        <AlertDialog open onOpenChange={(open) => !open && setDiscardOpen(false)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <Trans>Discard unsaved changes?</Trans>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <Trans>Your approved leave stays unchanged.</Trans>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>
                <Trans>Keep editing</Trans>
              </AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onCancel}>
                <Trans>Discard changes</Trans>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </Dialog>
  );
}

function stamp(iso: string) {
  return new Date(iso).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Hong_Kong",
  });
}
export function SubmittedAt({ date }: { date: string }) {
  return (
    <p className="text-caption text-muted-foreground">
      <Trans>
        Submitted <time dateTime={date}>{stamp(date)}</time>
      </Trans>
    </p>
  );
}
function VersionDetails({ entry }: { entry: LeaveVersion }) {
  const { i18n, t } = useLingui();
  const status =
    entry.status === "approved"
      ? t`approved`
      : entry.status === "declined"
        ? t`declined`
        : t`pending`;
  return (
    <div className="space-y-1 py-2 text-body-sm">
      <p className="font-medium">
        <Trans>Version {entry.version}</Trans> / {status} / {describeLeave(entry, i18n.locale)}
      </p>
      <p className="text-muted-foreground">
        <Trans>Submitted {stamp(entry.submittedAt)}</Trans>
        {entry.reviewedAt && (
          <>
            {" "}
            / <Trans>Reviewed {stamp(entry.reviewedAt)}</Trans>
          </>
        )}
      </p>
      {entry.notes && <p className="whitespace-pre-wrap break-words">{entry.notes}</p>}
      {entry.decisionWarnings?.length ? (
        <div className="text-warning">
          <p>
            <Trans>Warnings acknowledged at approval</Trans>
          </p>
          <ul className="ms-5 list-disc">
            {entry.decisionWarnings.map((warning) => (
              <li key={warning}>
                <LeaveWarning warning={warning} start={entry.start} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {entry.reason && (
        <p className="break-words">
          <Trans>Decision / {entry.reason}</Trans>
        </p>
      )}
    </div>
  );
}

function Decision({
  request,
  entry,
  onSaved,
  onRefresh,
  verified,
  issues,
  reviewToken,
  proposalIssues,
  canVerify,
  renderCard,
}: {
  request: LeaveRequest;
  entry: LeaveVersion;
  onSaved: () => void;
  onRefresh: () => void;
  verified: boolean;
  issues: string[];
  reviewToken: string;
  proposalIssues: string[];
  canVerify: boolean;
  renderCard: (warnings: ReactNode, actions: ReactNode) => ReactNode;
}) {
  const [approvalReason, setApprovalReason] = useState("");
  const [declineReason, setDeclineReason] = useState("");
  const [step, setStep] = useState<"approve" | "decline">();
  const reasonRef = useRef<HTMLInputElement>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const declineButton = useRef<HTMLButtonElement>(null);
  const lastAction = useRef<"approve" | "decline" | undefined>(undefined);
  useLayoutEffect(() => {
    if (step) reasonRef.current?.focus();
    else if (lastAction.current === "approve") approveButton.current?.focus();
    else if (lastAction.current === "decline") declineButton.current?.focus();
  }, [step]);
  const cancellation = isFullLeaveCancellation(entry);
  const overlaps = issues.some((issue) => issue.startsWith("Overlaps approved leave"));
  const blocked = !verified || overlaps;
  const visibleIssues = issues.filter(
    (issue) => verified || issue !== "Confirm doctor identity and active status",
  );
  const review = useManagedOperation();
  const id = useId();
  const needsReason = issues.length > 0 && !blocked;
  const warningTone = overlaps ? "text-destructive" : "text-warning";
  const [mainWarning, ...otherWarnings] = visibleIssues;
  const approving = step === "approve";
  const reason = (approving ? approvalReason : declineReason).trim();
  function decide(decision: "approved" | "declined") {
    const detail = (decision === "approved" ? approvalReason : declineReason).trim();
    if (
      review.pending ||
      (decision === "approved" && (blocked || (needsReason && (step !== "approve" || !detail)))) ||
      (decision === "declined" && !detail)
    )
      return;
    review.run(async (scope) => {
      await hospitalApi("review", {
        id: request.id,
        version: entry.version,
        decision,
        reason: detail,
        reviewToken,
      });
      if (scope.isCurrent()) onSaved();
    });
  }
  const warnings = (
    <>
      {mainWarning &&
        (otherWarnings.length === 0 ? (
          <p className={`text-body-sm ${warningTone}`}>
            <LeaveWarning warning={mainWarning} start={entry.start} />
          </p>
        ) : (
          <details open={approving || undefined} className="group/leave-warnings text-body-sm">
            <summary className="cursor-pointer text-muted-foreground">
              <span className={warningTone}>
                <LeaveWarning warning={mainWarning} start={entry.start} />
              </span>
              <span className="ms-2 inline-block whitespace-nowrap group-open/leave-warnings:hidden">
                <Plural value={otherWarnings.length} one="# more warning" other="# more warnings" />
              </span>
            </summary>
            <ul className="ms-5 mt-1 list-disc space-y-0.5 text-muted-foreground">
              {otherWarnings.map((warning) => (
                <li key={warning}>
                  <LeaveWarning warning={warning} start={entry.start} />
                </li>
              ))}
            </ul>
          </details>
        ))}
      {!verified && (
        <p className="text-body-sm">
          Approval unavailable.{" "}
          {canVerify ? (
            <Link
              className="underline"
              to="/app/doctor-directory"
              state={{ returnTo: leaveManagementPath }}
            >
              <Trans>Verify this doctor in the Doctor Contact List.</Trans>
            </Link>
          ) : (
            <Trans>
              Ask the Doctor Contact List maintainer to verify this doctor's identity and active
              status.
            </Trans>
          )}
        </p>
      )}
      {overlaps && <p className="text-body-sm">Amend the dates or decline this request.</p>}
      {!blocked && proposalIssues.length > 0 && (
        <details className="text-body-sm text-muted-foreground">
          <summary className="cursor-pointer">If all pending requests are approved</summary>
          <ul className="mt-1 space-y-1">
            {proposalIssues.map((issue) => (
              <li key={issue}>
                <LeaveWarning warning={issue} start={entry.start} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
  const actions = (
    <div className="space-y-2">
      {step ? (
        <form
          className="max-w-xl space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            decide(approving ? "approved" : "declined");
          }}
        >
          <Field>
            <FieldLabel htmlFor={id}>
              {approving ? (
                <Trans>Reason for approving despite warnings</Trans>
              ) : (
                <Trans>Reason for declining</Trans>
              )}
            </FieldLabel>
            <Input
              ref={reasonRef}
              id={id}
              required
              maxLength={1200}
              value={approving ? approvalReason : declineReason}
              onChange={(event) =>
                (approving ? setApprovalReason : setDeclineReason)(event.target.value)
              }
              disabled={review.pending}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant={approving ? "default" : "destructive"}
              disabled={!reason || review.pending || (approving && blocked)}
            >
              {approving ? <Trans>Confirm approval</Trans> : <Trans>Confirm decline</Trans>}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={review.pending}
              onClick={() => setStep(undefined)}
            >
              <Trans>Back to review</Trans>
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={review.pending || blocked}
            onClick={() => {
              if (!needsReason) decide("approved");
              else {
                lastAction.current = "approve";
                setStep("approve");
              }
            }}
            ref={approveButton}
          >
            {needsReason ? (
              <Trans>Approve despite warnings</Trans>
            ) : cancellation ? (
              <Trans>Approve cancellation</Trans>
            ) : (
              <Trans>Approve</Trans>
            )}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={review.pending}
            onClick={() => {
              lastAction.current = "decline";
              setStep("decline");
            }}
            ref={declineButton}
          >
            {cancellation ? <Trans>Decline cancellation</Trans> : <Trans>Decline</Trans>}
          </Button>
        </div>
      )}
      <Failure error={review.error} />
      {review.error && (
        <Button variant="outline" size="sm" onClick={onRefresh}>
          Refresh review
        </Button>
      )}
    </div>
  );
  return renderCard(warnings, actions);
}

export function RequestRow({
  request,
  doctor,
  possibleDuplicate,
  canReview,
  issues,
  onSaved,
  onRefresh,
  onEdit,
  holidays = [],
  reviewToken,
  proposalIssues,
  canVerify = false,
  editLabel = "Amend",
  personal = false,
}: {
  request: LeaveRequest;
  doctor?: HospitalDoctor;
  possibleDuplicate?: boolean;
  canReview?: boolean;
  issues?: string[];
  onSaved: () => void;
  onRefresh?: () => void;
  onEdit?: (trigger: HTMLButtonElement) => void;
  holidays?: string[];
  reviewToken?: string;
  proposalIssues?: string[];
  canVerify?: boolean;
  editLabel?: string;
  personal?: boolean;
}) {
  const { t } = useLingui();
  const entry = latestLeave(request);
  const current = latestLeave(request, true);
  if (!entry) return null;
  const previous = current && current.version !== entry.version ? current : undefined;
  const status =
    entry.status === "pending"
      ? personal
        ? t`Pending review`
        : null
      : entry.status === "approved"
        ? t`Approved`
        : previous
          ? t`Declined change`
          : t`Declined`;
  const position = doctor?.position?.trim();
  const edit = onEdit && (!canReview || (doctor?.verified && doctor.active)) && (
    <Button
      variant="outline"
      size="sm"
      aria-haspopup="dialog"
      onClick={(event) => onEdit(event.currentTarget)}
    >
      {editLabel}
    </Button>
  );
  const identity = (
    <>
      {doctor && (
        <>
          <h3 className="wrap-anywhere text-heading3 font-semibold">{doctor.name}</h3>
          {position && (
            <p className="wrap-anywhere text-body-sm text-muted-foreground">{position}</p>
          )}
          {doctor.corpId && (
            <p className="wrap-anywhere text-body-sm text-muted-foreground">{doctor.corpId}</p>
          )}
        </>
      )}
      {status && <span className="text-caption text-muted-foreground">{status}</span>}
      {doctor && !doctor.active && (
        <span className="text-caption text-warning">
          <Trans>Inactive doctor</Trans>
        </span>
      )}
    </>
  );
  const facts = (
    <RequestFacts
      entry={entry}
      current={previous}
      holidays={holidays}
      newRequest={!current && entry.status === "pending"}
    />
  );
  const notes = (
    <>
      {entry.notes && (
        <p className="whitespace-pre-wrap break-words text-body-sm text-muted-foreground">
          {entry.notes}
        </p>
      )}
      {previous && previous.notes !== entry.notes && (
        <details className="text-body-sm text-muted-foreground">
          <summary className="cursor-pointer">
            <Trans>Previous notes</Trans>
          </summary>
          <p className="whitespace-pre-wrap break-words">{previous.notes || <Trans>None</Trans>}</p>
        </details>
      )}
      {entry.reason && (
        <p className="break-words text-body-sm">
          <Trans>Decision / {entry.reason}</Trans>
        </p>
      )}
    </>
  );
  const submitted = <SubmittedAt date={entry.submittedAt} />;
  const history = (request.versions.length > 1 ||
    entry.reviewedAt ||
    entry.reason ||
    entry.decisionWarnings?.length) && (
    <details className="text-body-sm">
      <summary className="cursor-pointer text-muted-foreground">
        <Trans>History ({request.versions.length})</Trans>
      </summary>
      <div className="divide-y">
        {[...request.versions]
          .sort((a, b) => b.version - a.version)
          .map((version) => (
            <VersionDetails key={version.version} entry={version} />
          ))}
      </div>
    </details>
  );
  const renderCard = (warnings?: ReactNode, actions?: ReactNode) =>
    personal ? (
      <article className="grid min-w-0 items-start gap-y-2 py-4 md:grid-cols-[minmax(0,1fr)_minmax(10rem,auto)]">
        <div className="min-w-0 space-y-1.5 md:pe-4">
          {facts}
          {notes}
          <div className="space-y-0.5">
            {submitted}
            {history}
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 md:flex-col md:items-start md:border-s md:border-border/70 md:ps-4">
          {identity}
          {edit}
        </div>
      </article>
    ) : (
      <article className="grid min-w-0 gap-y-2 py-4 md:grid-cols-[minmax(9rem,1fr)_minmax(0,2.35fr)_minmax(12rem,1.15fr)]">
        <header className="min-w-0 md:pe-4">{identity}</header>
        <div className="min-w-0 space-y-1.5 md:border-s md:border-border/70 md:px-4">
          {facts}
          {possibleDuplicate && (
            <p className="text-body-sm text-warning">
              <Trans>
                Possible duplicate. Another request for the same leave type and dates is pending.
              </Trans>
            </p>
          )}
          {warnings}
          {notes}
          <div className="space-y-0.5">
            {submitted}
            {history}
          </div>
        </div>
        <div className="min-w-0 space-y-2 md:border-s md:border-border/70 md:ps-4">
          {actions}
          {edit}
        </div>
      </article>
    );
  return canReview && entry.status === "pending" && reviewToken ? (
    <Decision
      key={reviewToken}
      request={request}
      entry={entry}
      onSaved={onSaved}
      onRefresh={onRefresh ?? onSaved}
      verified={!!doctor?.verified && doctor.active}
      issues={issues ?? []}
      reviewToken={reviewToken}
      proposalIssues={proposalIssues ?? []}
      canVerify={canVerify}
      renderCard={renderCard}
    />
  ) : (
    renderCard()
  );
}
