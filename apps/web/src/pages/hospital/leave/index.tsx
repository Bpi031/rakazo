import { Trans, useLingui } from "@lingui/react/macro";
import type { HospitalResult } from "@rakazo/contracts";
import { latestLeave } from "@rakazo/contracts";
import {
  Button,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Copy, Plus } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { leaveManagementPath } from "../../../lib/hospital-routes";
import { useQueryUserId } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { HospitalAccessError, hospitalApi } from "../api";
import { DoctorFilter } from "../DoctorCombobox";
import type { DoctorFilterValue } from "../doctor-search";
import { matchesDoctorFilter } from "../doctor-search";
import { UnlockEdit } from "../UnlockEdit";
import { CalendarView } from "./CalendarView";
import { hasEffectiveLeaveInMonth } from "./calendar";
import { ApprovedLeaveCalendar } from "./PlannedLeave";
import { Policy, useRuleDraft } from "./Policy";
import { pendingLeaveDuplicates } from "./pending-duplicates";
import { currentMonth, describeLeave, Failure, RequestForm, RequestRow } from "./Requests";
import type { RequestEditorDraft } from "./request-editor";

type ReviewMemory = {
  drafts: Map<string, RequestEditorDraft>;
  origins: Map<
    string,
    { view: string; requestId: string; doctorId: string; dates: boolean; notes: boolean }
  >;
  views: Map<string, { filter: string; person: DoctorFilterValue }>;
};

export { LeaveDoctorPage } from "./Doctor";

function PortalLink({ spaceId }: { spaceId: string }) {
  const [copied, setCopied] = useState(false);
  const copy = useManagedOperation();
  const link = new URL(`/leave/${encodeURIComponent(spaceId)}`, window.location.origin).href;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="outline"
        onClick={() =>
          copy.run(async (scope) => {
            await navigator.clipboard.writeText(link);
            if (scope.isCurrent()) setCopied(true);
          })
        }
      >
        <Copy />
        {copied ? "Link copied" : "Copy doctor link"}
      </Button>
      {copy.error && (
        <a href={link} className="text-link underline" target="_blank" rel="noreferrer">
          Open doctor portal
        </a>
      )}
    </div>
  );
}

function ReviewList({
  month,
  data,
  onSaved,
  memory,
  scope,
}: {
  month: string;
  data: HospitalResult<"leave">;
  onSaved: () => void;
  memory: ReviewMemory;
  scope: string;
}) {
  const { i18n, t } = useLingui();
  const [editing, setEditing] = useState<string | null>(null);
  const editTrigger = useRef<HTMLButtonElement>(null);
  const view = JSON.stringify([scope, month]);
  const [filter, setFilterState] = useState(() => memory.views.get(view)?.filter ?? "all");
  const [person, setPersonState] = useState<DoctorFilterValue>(
    () => memory.views.get(view)?.person ?? { query: "" },
  );
  function setFilter(value: string) {
    setFilterState(value);
    memory.views.set(view, { filter: value, person });
  }
  function setPerson(value: DoctorFilterValue) {
    setPersonState(value);
    memory.views.set(view, { filter, person: value });
  }
  // An amendment follows its request even if a different reviewer moves it to another month.
  const draftKey = (requestId: string) =>
    JSON.stringify([requestId === "new" ? view : scope, requestId]);
  const [notice, setNotice] = useState("");
  const { doctors, requests, settings } = data;
  const editingRequest =
    editing && editing !== "new" ? requests.find((request) => request.id === editing) : undefined;
  const lookup = useMemo(() => new Map(doctors.map((doctor) => [doctor.id, doctor])), [doctors]);
  const duplicates = useMemo(() => pendingLeaveDuplicates(requests), [requests]);
  const rows = requests
    .filter((request) => {
      const doctor = lookup.get(request.doctorId);
      const entry = latestLeave(request);
      if (
        !entry ||
        (filter === "effective"
          ? !hasEffectiveLeaveInMonth(request, month)
          : filter !== "all" && entry.status !== filter)
      )
        return false;
      if (
        ![entry, latestLeave(request, true)].some(
          (version) =>
            version && version.start.slice(0, 7) <= month && version.end.slice(0, 7) >= month,
        )
      )
        return false;
      return matchesDoctorFilter(doctor, person, (item) => item.id);
    })
    .sort((a, b) => {
      const first = latestLeave(a);
      const second = latestLeave(b);
      return (
        Number(second?.status === "pending") - Number(first?.status === "pending") ||
        (first?.start ?? "").localeCompare(second?.start ?? "")
      );
    });
  return (
    <section>
      {Array.from(memory.drafts, ([key, draft]) => {
        const origin = memory.origins.get(key);
        if (
          !origin ||
          origin.view !== view ||
          requests.some((request) => request.id === origin.requestId)
        )
          return null;
        const doctor = lookup.get(origin.doctorId);
        if (!doctor || doctor.corpId !== draft.corpId) return null;
        return (
          <details key={key} className="mb-4 rounded-lg border p-3 text-body-sm">
            <summary className="cursor-pointer font-medium">
              Unsaved amendment / {doctor.name} ({doctor.corpId})
            </summary>
            <p className="mt-2 text-muted-foreground">
              This request is no longer listed this month. Open it in its current month to review
              your edits.
            </p>
            {origin.dates && <p className="mt-2">{describeLeave(draft.entry, i18n.locale)}</p>}
            {origin.notes && (
              <p className="mt-2 whitespace-pre-wrap break-words">
                {draft.entry.notes || "Notes cleared"}
              </p>
            )}
          </details>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <DoctorFilter
          className="min-w-40 flex-1 sm:max-w-xs"
          placeholder="Doctor or Corp ID"
          aria-label="Find a doctor"
          doctors={doctors.toSorted(
            (a, b) => a.name.localeCompare(b.name) || a.corpId.localeCompare(b.corpId),
          )}
          getKey={(doctor) => doctor.id}
          value={person}
          onChange={setPerson}
        />
        <OptionSelect
          aria-label="Request status"
          className="w-auto"
          value={filter}
          options={[
            { value: "all", label: "All requests" },
            { value: "pending", label: "Pending" },
            { value: "effective", label: "Currently in effect" },
            { value: "declined", label: "Declined" },
          ]}
          onValueChange={setFilter}
        />
        <Button
          aria-haspopup="dialog"
          disabled={!doctors.some((d) => d.active && d.verified)}
          onClick={(event) => {
            editTrigger.current = event.currentTarget;
            setNotice("");
            setEditing("new");
          }}
        >
          <Plus />
          {memory.drafts.has(draftKey("new")) ? "Resume new request" : "Enter leave"}
        </Button>
      </div>
      {notice && (
        <p role="status" className="mt-3 text-body-sm text-success">
          {notice}
        </p>
      )}
      {!rows.length && (
        <p className="py-8 text-body-sm text-muted-foreground">
          {doctors.some((d) => d.active && d.verified)
            ? "No matching requests this month."
            : t`Verify an active doctor in the Doctor Contact List first.`}
        </p>
      )}
      <div className="mt-3 divide-y divide-border/70 border-y border-border/70">
        {rows.map((request) => (
          <RequestRow
            key={request.id}
            request={request}
            doctor={lookup.get(request.doctorId)}
            possibleDuplicate={duplicates.has(request.id)}
            canReview
            canVerify={data.canEdit}
            editLabel={memory.drafts.has(draftKey(request.id)) ? "Resume amendment" : "Amend"}
            issues={data.checks[request.id]}
            reviewToken={data.reviewTokens[request.id]}
            proposalIssues={data.proposalChecks[request.id]}
            holidays={settings.holidays}
            onRefresh={() => {
              setNotice("");
              onSaved();
            }}
            onSaved={() => {
              setNotice("Decision saved.");
              onSaved();
            }}
            onEdit={(button) => {
              editTrigger.current = button;
              setNotice("");
              setEditing(request.id);
            }}
          />
        ))}
      </div>
      {editing && (editing === "new" || editingRequest) && (
        <RequestForm
          key={editing}
          dialog={{
            title: editingRequest ? (
              <Trans>Amend leave</Trans>
            ) : (
              <Trans>Enter leave for a doctor</Trans>
            ),
            description: <Trans>Closing this window keeps your draft.</Trans>,
            returnFocus: editTrigger,
          }}
          month={month}
          doctors={doctors}
          managerSpaceId={data.spaceId}
          holidays={settings.holidays}
          request={editingRequest}
          draftStore={{
            entries: memory.drafts,
            key: draftKey(editing),
            onEdit: (draft, base) => {
              if (
                !editingRequest ||
                draft.expectedVersion !== base.expectedVersion ||
                draft.corpId !== base.corpId
              )
                return;
              // Only show the manager's edits if the monthly response later omits this request.
              memory.origins.set(draftKey(editing), {
                view,
                requestId: editingRequest.id,
                doctorId: editingRequest.doctorId,
                dates: describeLeave(draft.entry) !== describeLeave(base.entry),
                notes: draft.entry.notes !== base.entry.notes,
              });
            },
          }}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setNotice("Submitted for review.");
            onSaved();
          }}
        />
      )}
    </section>
  );
}

export function LeaveManagerPage() {
  const userId = useQueryUserId();
  const spaceId = selectedSpaceId();
  return (
    <LeaveWorkspace key={JSON.stringify([userId, spaceId])} userId={userId} spaceId={spaceId} />
  );
}

function LeaveWorkspace({ userId, spaceId }: { userId: string | null; spaceId: string | null }) {
  const [unlocked, setUnlocked] = useState(false);
  const [month, setMonth] = useState(currentMonth);
  const [tab, setTab] = useState("requests");
  const id = useId();
  const access = useQuery({
    queryKey: ["hospital-permissions", userId, spaceId],
    queryFn: ({ signal }) => hospitalApi("permissions", {}, { spaceId, signal }),
    retry: false,
    enabled: !!userId,
  });
  const rights = access.isError ? undefined : access.data;
  const canManage = rights?.canReview || rights?.canProxy;
  const editing = unlocked && canManage;
  const reviewing = editing && rights?.canReview;
  const source = rights?.plannedLeave ? "plannedLeave" : rights?.canReview ? "leave" : undefined;
  const showMonth = reviewing ? tab !== "rules" : !editing && !!source;
  return (
    <main className="h-full min-h-0 overflow-y-auto bg-background text-foreground">
      <div
        className={`mx-auto w-full space-y-6 px-4 py-6 sm:px-8 sm:py-9 ${!editing || tab === "calendar" ? "max-w-[100rem]" : "max-w-6xl"}`}
      >
        <header className="flex flex-wrap items-center gap-3">
          <h1 className="me-auto text-heading2 font-medium">
            <Trans>Leave Management</Trans>
          </h1>
          {showMonth && (
            <Field orientation="horizontal" className="w-auto">
              <FieldLabel htmlFor={id}>
                <Trans>Month</Trans>
              </FieldLabel>
              <Input
                id={id}
                type="month"
                value={month}
                min="2000-01"
                max="2099-12"
                onChange={(event) => {
                  if (event.target.value && event.target.validity.valid)
                    setMonth(event.target.value);
                }}
              />
            </Field>
          )}
          {!editing && canManage && <UnlockEdit onUnlock={() => setUnlocked(true)} />}
        </header>
        {access.isPending ? (
          <p role="status">
            <Trans>Loading access…</Trans>
          </p>
        ) : access.isError ? (
          <div className="space-y-2">
            <Failure error={access.error} />
            <Button variant="outline" onClick={() => void access.refetch()}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : editing ? (
          reviewing ? (
            <LeaveEditor month={month} tab={tab} onTabChange={setTab} />
          ) : (
            <LeaveProxyPage />
          )
        ) : source ? (
          <ApprovedLeaveCalendar key={month} month={month} source={source} />
        ) : canManage ? (
          <p className="text-body-sm text-muted-foreground">
            <Trans>Unlock editing to enter leave for a doctor.</Trans>
          </p>
        ) : (
          <p role="alert">
            <Trans>Leave access required.</Trans>
          </p>
        )}
      </div>
    </main>
  );
}

function LeaveEditor({
  month,
  tab,
  onTabChange,
}: {
  month: string;
  tab: string;
  onTabChange: (tab: string) => void;
}) {
  const userId = useQueryUserId();
  const spaceId = selectedSpaceId();
  const memory = useRef<ReviewMemory>({ drafts: new Map(), origins: new Map(), views: new Map() });
  const result = useQuery({
    queryKey: ["hospital-leave", userId, spaceId, month],
    queryFn: ({ signal }) => hospitalApi("leave", { month }, { spaceId, signal }),
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: false,
  });
  const data = result.data;
  const ruleDraft = useRuleDraft(JSON.stringify([userId, spaceId]), data?.settings);
  const refresh = () => void result.refetch();
  return (
    <>
      {data && !result.isError && data.duplicateCount > 0 && (
        <p className="mb-4 text-body-sm">
          {data.duplicateCount} possible duplicate registration(s).{" "}
          {data.canEdit ? (
            <Link
              className="underline"
              to="/app/doctor-directory"
              state={{ returnTo: leaveManagementPath }}
            >
              <Trans>Review in Doctor Contact List</Trans>
            </Link>
          ) : (
            <Trans>Ask the Doctor Contact List maintainer to review.</Trans>
          )}
        </p>
      )}
      <Tabs
        value={tab}
        onValueChange={(next) => onTabChange(String(next))}
        className="min-w-0 gap-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList aria-label="Leave Management">
            <TabsTrigger value="requests">Requests</TabsTrigger>
            <TabsTrigger value="calendar">Calendar</TabsTrigger>
            <TabsTrigger value="rules">Rules</TabsTrigger>
          </TabsList>
          {data && !result.isError && <PortalLink spaceId={data.spaceId} />}
        </div>
        {result.isPending && (
          <p role="status">
            <Trans>Loading leave…</Trans>
          </p>
        )}
        {result.isError && (
          <div className="space-y-3">
            <Failure error={result.error} />
            <Button variant="outline" onClick={refresh}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        )}
        {data && !result.isError && (
          <>
            <TabsContent value="requests" keepMounted>
              <ReviewList
                key={JSON.stringify([userId, data.spaceId, month])}
                month={month}
                data={data}
                onSaved={refresh}
                memory={memory.current}
                scope={JSON.stringify([userId, data.spaceId])}
              />
            </TabsContent>
            <TabsContent value="calendar" className="min-w-0">
              <CalendarView
                month={month}
                doctors={data.doctors}
                requests={data.requests}
                holidays={data.settings.holidays}
                management={{ spaceId: data.spaceId, onSubmitted: () => result.refetch() }}
                key={JSON.stringify([userId, data.spaceId, month])}
              />
            </TabsContent>
          </>
        )}
        {data && !(result.error instanceof HospitalAccessError) && (
          <TabsContent value="rules" keepMounted>
            <Policy
              key={JSON.stringify([userId, data.spaceId])}
              draft={ruleDraft}
              rulesVersion={data.rulesVersion}
              unavailable={result.isError}
              onReload={async () => {
                const latest = await result.refetch();
                if (latest.error) throw latest.error;
                if (!latest.data) throw new Error("Could not reload rules.");
                return latest.data;
              }}
            />
          </TabsContent>
        )}
      </Tabs>
    </>
  );
}

function LeaveProxyPage() {
  const userId = useQueryUserId();
  const spaceId = selectedSpaceId();
  const read = useQuery({
    queryKey: ["hospital-proxy-doctors", userId, spaceId],
    queryFn: ({ signal }) => hospitalApi("proxyDoctors", {}, { spaceId, signal }),
    retry: false,
    gcTime: 0,
  });
  const [writing, setWriting] = useState(true);
  const [submitted, setSubmitted] = useState(false);
  return (
    <section className="max-w-3xl space-y-5">
      <h2 className="text-heading3 font-medium">
        <Trans>Enter leave for a doctor</Trans>
      </h2>
      <Failure error={read.error} />
      {read.isPending && (
        <p role="status">
          <Trans>Loading doctors…</Trans>
        </p>
      )}
      {read.data &&
        !read.isError &&
        (writing ? (
          <RequestForm
            hideHeading
            month={currentMonth()}
            doctors={read.data.doctors.map((d) => ({ ...d, verified: true, active: true }))}
            onCancel={() => setWriting(false)}
            onSaved={() => {
              setSubmitted(true);
              setWriting(false);
            }}
          />
        ) : (
          <div className="space-y-3">
            {submitted && <p role="status">Leave submitted for approval.</p>}
            <Button
              onClick={() => {
                setSubmitted(false);
                setWriting(true);
              }}
            >
              Enter another request
            </Button>
          </div>
        ))}
    </section>
  );
}
