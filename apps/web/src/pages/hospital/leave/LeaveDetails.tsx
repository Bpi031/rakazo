import { Trans, useLingui } from "@lingui/react/macro";
import type {
  HospitalDoctor,
  HospitalLeaveCalendarDoctor,
  LeaveEntry,
  LeaveRequest,
} from "@rakazo/contracts";
import { leaveReasonLabel, leaveTypeLabel } from "@rakazo/contracts";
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
import { useRef, useState } from "react";
import { formatLeaveDates } from "./leave-date-label";
import { RequestForm } from "./Requests";

export function LeaveDetails({
  doctor,
  period,
  manager,
  pendingChange,
  privateInfo,
  returnFocus,
  onClose,
}: {
  doctor: HospitalLeaveCalendarDoctor;
  period: Omit<LeaveEntry, "notes" | "additionalReasons">;
  privateInfo?: Pick<LeaveEntry, "notes" | "additionalReasons">;
  returnFocus: RefObject<HTMLButtonElement | null>;
  manager?: {
    spaceId: string;
    month: string;
    doctors: readonly HospitalDoctor[];
    holidays?: readonly string[];
    request: LeaveRequest;
    onEdited: () => void;
    onDelete: () => void;
  };
  pendingChange?: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const [editing, setEditing] = useState(false);
  const editTrigger = useRef<HTMLButtonElement>(null);
  const dates = formatLeaveDates(period, i18n.locale);
  const reasons = privateInfo?.additionalReasons?.length
    ? leaveReasonLabel({ type: period.type, additionalReasons: privateInfo.additionalReasons })
    : leaveTypeLabel(period.type, true);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent finalFocus={returnFocus} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{doctor.name}</DialogTitle>
          <DialogDescription className="sr-only">
            <Trans>Approved leave details</Trans>
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-muted-foreground">
            <Trans>Position</Trans>
          </dt>
          <dd className="break-words">{doctor.position || t`Not set`}</dd>
          <dt className="text-muted-foreground">
            <Trans>Corp ID</Trans>
          </dt>
          <dd className="break-words">{doctor.corpId}</dd>
          <dt className="text-muted-foreground">
            <Trans>Dates</Trans>
          </dt>
          <dd>
            {dates}
            {period.excludedDates?.length ? (
              <p className="mt-1 text-muted-foreground">
                <Trans>Except {period.excludedDates.join(", ")}</Trans>
              </p>
            ) : null}
          </dd>
          <dt className="text-muted-foreground">
            <Trans>Reason</Trans>
          </dt>
          <dd className="break-words" title={leaveTypeLabel(period.type, true)}>
            {reasons}
            {privateInfo?.notes && <p className="mt-1 whitespace-pre-wrap">{privateInfo.notes}</p>}
          </dd>
        </dl>
        {pendingChange && (
          <p className="text-body-sm text-muted-foreground">
            <Trans>A change to this leave is awaiting approval.</Trans>
          </p>
        )}
        {manager && (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={manager.onDelete}>
              <Trans>Delete leave</Trans>
            </Button>
            <Button
              type="button"
              ref={editTrigger}
              aria-haspopup="dialog"
              onClick={() => setEditing(true)}
            >
              <Trans>Edit dates</Trans>
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
      {editing && manager && (
        <RequestForm
          dialog={{
            title: t`Edit leave: ${doctor.name}`,
            description: <Trans>Changes to approved leave require approval.</Trans>,
            returnFocus: editTrigger,
          }}
          month={manager.month}
          managerSpaceId={manager.spaceId}
          doctors={manager.doctors}
          holidays={manager.holidays}
          request={manager.request}
          onCancel={() => setEditing(false)}
          onSaved={manager.onEdited}
        />
      )}
    </Dialog>
  );
}
