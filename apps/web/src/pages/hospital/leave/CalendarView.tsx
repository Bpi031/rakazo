import { Trans, useLingui } from "@lingui/react/macro";
import type {
  HospitalApprovedLeave,
  HospitalDoctor,
  HospitalLeaveCalendarDoctor,
  LeaveRequest,
} from "@rakazo/contracts";
import { latestLeave, leaveDateRange } from "@rakazo/contracts";
import { Button, OptionSelect, SectionHeading } from "@rakazo/ui-web";
import { Download } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { hospitalApi } from "../api";
import { CalendarSheet } from "./CalendarSheet";
import type { LeaveCalendar } from "./calendar";
import { buildLeaveCalendar, layoutLeaveCalendar } from "./calendar";
import type { LeaveEdge } from "./drag-range";
import { moveLeaveBoundary } from "./drag-range";
import type { LeaveAmendmentDraft } from "./LeaveAmendment";
import { LeaveAmendment } from "./LeaveAmendment";
import { LeaveDetails } from "./LeaveDetails";
import { toLeaveEntry } from "./Requests";
import { downloadLeaveWorkbook } from "./workbook";

export function CalendarView({
  month,
  doctors,
  requests,
  entries,
  onExportWorkbook,
  checkingExport,
  holidays,
  management,
}: {
  month: string;
  holidays?: readonly string[];
} & (
  | {
      doctors: readonly HospitalDoctor[];
      requests: readonly LeaveRequest[];
      management: { spaceId: string; onSubmitted: () => Promise<unknown> };
      entries?: never;
      onExportWorkbook?: never;
      checkingExport?: never;
    }
  | {
      doctors: readonly HospitalLeaveCalendarDoctor[];
      entries: readonly HospitalApprovedLeave[];
      management?: never;
      requests?: never;
      onExportWorkbook: (calendar: LeaveCalendar) => void;
      checkingExport: boolean;
    }
)) {
  const { t } = useLingui();
  const [filter, setFilter] = useState("all");
  const calendar = useMemo(
    () =>
      entries
        ? layoutLeaveCalendar(month, doctors, entries, filter === "annual")
        : buildLeaveCalendar(month, doctors, requests, filter === "annual"),
    [month, doctors, requests, entries, filter],
  );
  const [selected, setSelected] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const [amendment, setAmendment] = useState<LeaveAmendmentDraft>();
  const [submitted, setSubmitted] = useState(false);
  const submission = useManagedOperation();
  const hasIntervals = calendar.bands.some((band) => band.lanes.some((lane) => lane.length));
  const readOnly = entries !== undefined;
  const selectedId = calendar.bands
    .flatMap((band) => band.lanes.flat())
    .find((interval) => interval.id === selected)?.requestId;
  const selectedRequest = requests?.find((request) => request.id === selectedId);
  const selectedEntry = entries?.find((entry) => entry.id === selectedId);
  const selectedApproved = selectedRequest && latestLeave(selectedRequest, true);
  const selectedPeriod = selectedApproved ?? selectedEntry?.period;
  const selectedDoctor = doctors.find(
    (doctor) => doctor.id === (selectedRequest?.doctorId ?? selectedEntry?.doctorId),
  );
  const eligible = useMemo(() => {
    const targets = new Map<string, Omit<LeaveAmendmentDraft, "next" | "operationId">>();
    if (!requests) return targets;
    const directory = new Map(doctors.map((doctor) => [doctor.id, doctor]));
    for (const request of requests) {
      const approved = latestLeave(request, true);
      const latest = latestLeave(request);
      const doctor = directory.get(request.doctorId);
      if (
        !approved ||
        !latest ||
        latest.status === "pending" ||
        !doctor?.active ||
        !doctor.verified
      )
        continue;
      targets.set(request.id, {
        requestId: request.id,
        expectedVersion: latest.version,
        doctorId: doctor.id,
        corpId: doctor.corpId,
        doctorName: doctor.name,
        original: toLeaveEntry(approved),
      });
    }
    return targets;
  }, [doctors, requests]);

  function move(id: string, edge: LeaveEdge, boundary: number) {
    const target = eligible.get(id);
    if (!management || !target || amendment || submission.pending) return;
    const next = moveLeaveBoundary(target.original, calendar.dates, edge, boundary);
    if (!next) return;
    submission.reset();
    setSubmitted(false);
    setAmendment({ ...target, next, operationId: crypto.randomUUID() });
  }

  const selectedTarget = selectedId ? eligible.get(selectedId) : undefined;

  function cancelSelected() {
    if (!management || !selectedTarget || amendment || submission.pending) return;
    const { original } = selectedTarget;
    const excludedDates = leaveDateRange(original.start, original.end);
    if (!excludedDates.length) return;
    submission.reset();
    setSubmitted(false);
    setAmendment({
      ...selectedTarget,
      next: { ...original, excludedDates },
      operationId: crypto.randomUUID(),
      cancelLeave: true,
    });
  }

  function edited() {
    setSelected(undefined);
    setSubmitted(true);
    if (management) void management.onSubmitted();
  }

  function submit() {
    if (!amendment || !management) return;
    submission.run(async (scope) => {
      if (scope.spaceId && scope.spaceId !== management.spaceId)
        throw new Error(t`The workspace changed. Reopen the leave calendar.`);
      // If the reply is lost, retries use the same operation id and version.
      // The existing amendment endpoint rejects stale versions and checks permissions.
      await hospitalApi(
        "proxy",
        {
          doctorId: amendment.doctorId,
          corpId: amendment.corpId,
          requestId: amendment.requestId,
          expectedVersion: amendment.expectedVersion,
          entry: amendment.next,
          operationId: amendment.operationId,
        },
        { spaceId: management.spaceId },
      );
      if (!scope.isCurrent()) return;
      await management.onSubmitted();
      if (!scope.isCurrent()) return;
      setAmendment(undefined);
      setSelected(undefined);
      setSubmitted(true);
    });
  }
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <SectionHeading as="h2" className="mr-auto">
          <Trans>Approved leave</Trans>
        </SectionHeading>
        <OptionSelect
          aria-label={t`Show leave`}
          className="w-auto"
          value={filter}
          disabled={checkingExport}
          options={[
            { value: "all", label: t`All types` },
            { value: "annual", label: t`Annual leave only` },
          ]}
          onValueChange={setFilter}
        />
        <Button
          variant="outline"
          disabled={readOnly && (checkingExport || !hasIntervals)}
          onClick={() =>
            onExportWorkbook
              ? onExportWorkbook(calendar)
              : downloadLeaveWorkbook(calendar, holidays)
          }
        >
          <Download />
          <Trans>Export Leave Calendar</Trans>
        </Button>
      </div>
      {submitted && (
        <p role="status" className="text-body-sm text-success">
          <Trans>Change submitted for approval.</Trans>
        </p>
      )}
      {readOnly && !hasIntervals ? (
        <p className="py-6 text-body-sm text-muted-foreground">
          <Trans>No approved leave matches this view.</Trans>
        </p>
      ) : (
        <CalendarSheet
          dates={calendar.dates}
          bands={calendar.bands}
          month={month}
          holidays={holidays}
          selected={selected}
          onSelect={(id, button) => {
            trigger.current = button;
            setSelected(id);
          }}
          editable={management ? { requests: new Set(eligible.keys()), move } : undefined}
        />
      )}
      {!amendment && selectedDoctor && selectedPeriod && (
        <LeaveDetails
          key={selectedId}
          doctor={selectedDoctor}
          period={selectedPeriod}
          privateInfo={management ? selectedApproved : undefined}
          returnFocus={trigger}
          pendingChange={selectedRequest && latestLeave(selectedRequest)?.status === "pending"}
          manager={
            management && selectedRequest && selectedTarget
              ? {
                  spaceId: management.spaceId,
                  month,
                  doctors,
                  holidays,
                  request: selectedRequest,
                  onEdited: edited,
                  onDelete: cancelSelected,
                }
              : undefined
          }
          onClose={() => setSelected(undefined)}
        />
      )}
      {amendment && (
        <LeaveAmendment
          draft={amendment}
          submitting={submission.pending}
          error={submission.error}
          returnFocus={amendment.cancelLeave ? trigger : undefined}
          onCancel={() => {
            if (submission.pending) return;
            submission.reset();
            setAmendment(undefined);
          }}
          onConfirm={submit}
        />
      )}
    </section>
  );
}
