import { Trans, useLingui } from "@lingui/react/macro";
import type { LeaveEntry } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import type { RefObject } from "react";
import { describeLeave, Failure } from "./Requests";

export type LeaveAmendmentDraft = {
  requestId: string;
  expectedVersion: number;
  doctorId: string;
  corpId: string;
  doctorName: string;
  original: LeaveEntry;
  next: LeaveEntry;
  operationId: string;
  cancelLeave?: boolean;
};

export function LeaveAmendment({
  draft,
  submitting,
  error,
  returnFocus,
  onCancel,
  onConfirm,
}: {
  draft: LeaveAmendmentDraft;
  submitting: boolean;
  error: Error | null;
  returnFocus?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (submitting) details.cancel();
        else onCancel();
      }}
    >
      <DialogContent finalFocus={returnFocus} showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>
            {draft.cancelLeave ? (
              <Trans>Delete this leave?</Trans>
            ) : (
              <Trans>Change leave dates?</Trans>
            )}
          </DialogTitle>
          <DialogDescription>
            {draft.cancelLeave ? (
              <Trans>The existing leave stays in effect until the cancellation is approved.</Trans>
            ) : (
              <Trans>The approved dates will stay in effect until the change is approved.</Trans>
            )}
          </DialogDescription>
        </DialogHeader>
        <p className="text-body-sm font-medium">{draft.doctorName}</p>
        <dl className="grid gap-x-4 gap-y-2 text-body-sm sm:grid-cols-[auto_1fr]">
          <dt className="font-medium">
            <Trans>Current</Trans>
          </dt>
          <DateSummary entry={draft.original} state="current" />
          <dt className="font-medium">
            <Trans>Proposed</Trans>
          </dt>
          {draft.cancelLeave ? (
            <dd data-leave-amendment="proposed">
              <Trans>Cancel the entire leave shown above</Trans>
            </dd>
          ) : (
            <DateSummary entry={draft.next} state="proposed" />
          )}
        </dl>
        <Failure error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="button"
            variant={draft.cancelLeave ? "destructive" : "default"}
            disabled={submitting}
            onClick={onConfirm}
          >
            {draft.cancelLeave ? <Trans>Submit cancellation</Trans> : <Trans>Submit change</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DateSummary({ entry, state }: { entry: LeaveEntry; state: "current" | "proposed" }) {
  const { i18n } = useLingui();
  const fullDay = entry.start === entry.end && entry.startHalf === "FULL";
  return (
    <dd data-leave-amendment={state}>
      {describeLeave(entry, i18n.locale)}
      {fullDay && (
        <>
          {" "}
          <Trans>(Full day)</Trans>
        </>
      )}
    </dd>
  );
}
