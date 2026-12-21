import { Trans, useLingui } from "@lingui/react/macro";
import type { HospitalResult } from "@rakazo/contracts";
import { latestLeave, leaveDayPart, leaveMonthDates } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useQueryUserId } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { HospitalAccessError, hospitalApi } from "../api";
import { CalendarView } from "./CalendarView";
import type { LeaveCalendar } from "./calendar";
import { layoutLeaveCalendar } from "./calendar";
import { approvedLeaveCsv } from "./csv";
import { downloadLeaveWorkbook } from "./workbook";

type ApprovedLeaveSource = "plannedLeave" | "leave";

function approvedCalendarView(
  view: HospitalResult<"leave">,
  month: string,
): HospitalResult<"plannedLeave"> {
  const dates = leaveMonthDates(month);
  const entries = view.requests.flatMap((request) => {
    const approved = latestLeave(request, true);
    if (!approved || !dates.some((date) => leaveDayPart(approved, date))) return [];
    const { type, start, end, startHalf, endHalf, excludedDates } = approved;
    return [
      {
        id: request.id,
        doctorId: request.doctorId,
        period: { type, start, end, startHalf, endHalf, ...(excludedDates && { excludedDates }) },
      },
    ];
  });
  const ids = new Set(entries.map((entry) => entry.doctorId));
  const doctors = view.doctors
    .filter((doctor) => ids.has(doctor.id))
    .map(({ id, corpId, name, position, active, senior }) => ({
      id,
      corpId,
      name,
      position,
      active,
      senior,
    }));
  // Approvers without roster rights can already read requests. Locked mode only uses their
  // approved dates and standard categories, never pending changes, private notes or reasons.
  const holidays = view.settings.holidays.filter((date) => date.startsWith(`${month}-`));
  return { spaceId: view.spaceId, doctors, entries, holidays };
}

export function ApprovedLeaveCalendar({
  month,
  source,
}: {
  month: string;
  source: ApprovedLeaveSource;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const spaceId = selectedSpaceId();
  const exportRequest = useManagedOperation();
  const result = useQuery({
    queryKey: ["hospital-planned-leave", userId, spaceId, source, month],
    queryFn: async ({ signal }) => {
      const options = { signal, spaceId };
      const view =
        source === "plannedLeave"
          ? await hospitalApi("plannedLeave", { month }, options)
          : approvedCalendarView(await hospitalApi("leave", { month }, options), month);
      if (spaceId && view.spaceId !== spaceId) throw new HospitalAccessError(t`Workspace changed.`);
      return view;
    },
    enabled: !!userId,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: false,
  });
  function exportReviewed(calendar: LeaveCalendar) {
    const annual = calendar.scope === "annual";
    const visible = approvedLeaveCsv(calendar);
    exportRequest.run(async (scope) => {
      // Reauthorize at download time and don't silently export an amended calendar.
      const fresh = await result.refetch();
      if (!scope.isCurrent()) return;
      if (fresh.error) throw fresh.error;
      if (!fresh.data || fresh.data.spaceId !== result.data?.spaceId)
        throw new HospitalAccessError(t`Workspace changed.`);
      const latest = layoutLeaveCalendar(month, fresh.data.doctors, fresh.data.entries, annual);
      const holidaysChanged =
        (fresh.data.holidays ?? []).toSorted().join() !==
        (result.data?.holidays ?? []).toSorted().join();
      if (approvedLeaveCsv(latest) !== visible || holidaysChanged)
        throw new Error(t`Approved leave changed. Review the updated calendar before exporting.`);
      downloadLeaveWorkbook(latest, fresh.data.holidays);
    });
  }

  if (result.isPending)
    return (
      <p role="status">
        <Trans>Loading leave…</Trans>
      </p>
    );
  if (result.isError)
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-destructive">
          {result.error.message}
        </p>
        {!(result.error instanceof HospitalAccessError) && (
          <Button variant="outline" onClick={() => void result.refetch()}>
            <Trans>Retry</Trans>
          </Button>
        )}
      </div>
    );

  return (
    <>
      {exportRequest.error && (
        <p role="alert" className="text-body-sm text-destructive">
          {exportRequest.error.message}
        </p>
      )}
      <CalendarView
        month={month}
        doctors={result.data.doctors}
        entries={result.data.entries}
        holidays={result.data.holidays}
        onExportWorkbook={exportReviewed}
        checkingExport={exportRequest.pending}
      />
    </>
  );
}
