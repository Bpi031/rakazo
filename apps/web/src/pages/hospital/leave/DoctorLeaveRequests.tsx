import { Trans, useLingui } from "@lingui/react/macro";
import type { GuestLeaveView, HospitalInput, LeaveRequest } from "@rakazo/contracts";
import { latestLeave } from "@rakazo/contracts";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { Plus } from "lucide-react";
import { useRef, useState } from "react";
import { currentMonth, RequestForm, RequestRow, SubmittedAt } from "./Requests";
import type { RequestEditorDraft } from "./request-editor";

type Access =
  | { spaceId: string; applyGuest?: never }
  | {
      spaceId?: never;
      applyGuest: (input: Omit<HospitalInput<"apply">, "spaceId">) => Promise<void>;
    };

export function DoctorLeaveRequests({
  data,
  refresh,
  spaceId,
  applyGuest,
  unavailable,
  refreshing,
}: Access & {
  data: GuestLeaveView;
  refresh: () => void;
  unavailable?: boolean;
  refreshing?: boolean;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<"new" | LeaveRequest["id"] | null>(null);
  const drafts = useRef(new Map<string, RequestEditorDraft>());
  const editTrigger = useRef<HTMLButtonElement>(null);
  const [submitted, setSubmitted] = useState(false);
  // Keep drafts mounted across failed refreshes, but never display stale approvals on failure.
  if (unavailable) return null;

  const editingRequest = data.requests.find((request) => request.id === editing);
  function openEditor(target: "new" | LeaveRequest["id"], trigger: HTMLButtonElement) {
    setSubmitted(false);
    editTrigger.current = trigger;
    setEditing(target);
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SectionHeading as="h2">
          <Trans>My requests</Trans>
        </SectionHeading>
        <Button aria-haspopup="dialog" onClick={(event) => openEditor("new", event.currentTarget)}>
          <Plus />
          {drafts.current.has("new") ? (
            <Trans>Resume application</Trans>
          ) : (
            <Trans>Apply for leave</Trans>
          )}
        </Button>
      </div>
      {submitted &&
        (!applyGuest || data.requests.some((r) => latestLeave(r)?.status === "pending")) && (
          <p role="status" className="text-body-sm text-success">
            <Trans>Submitted for review.</Trans>
          </p>
        )}
      {refreshing ? (
        <p role="status">
          <Trans>Loading your requests…</Trans>
        </p>
      ) : !data.requests.length && !data.updatedByManager?.length ? (
        <p className="py-3 text-body-sm text-muted-foreground">
          <Trans>No requests yet.</Trans>
        </p>
      ) : (
        <div className="divide-y divide-border/70 border-y border-border/70">
          {data.updatedByManager?.map(({ id, submittedAt }) => (
            <article key={id} className="space-y-1.5 py-4">
              <p role="status" className="text-body-sm font-medium">
                <Trans>
                  Your manager updated this request. Contact them to confirm the current dates.
                </Trans>
              </p>
              <SubmittedAt date={submittedAt} />
            </article>
          ))}
          {data.requests.map((request) => (
            <RequestRow
              key={request.id}
              request={request}
              personal
              editLabel={drafts.current.has(request.id) ? t`Resume amendment` : t`Amend`}
              onSaved={() => refresh()}
              onEdit={(trigger) => openEditor(request.id, trigger)}
            />
          ))}
        </div>
      )}
      {editing && (editing === "new" || editingRequest) && (
        <RequestForm
          key={editing}
          dialog={{
            title: editingRequest ? <Trans>Amend leave</Trans> : <Trans>Apply for leave</Trans>,
            description: <Trans>Closing this window keeps your draft.</Trans>,
            returnFocus: editTrigger,
          }}
          firstStart={data.firstStart}
          month={data.firstStart?.slice(0, 7) ?? currentMonth()}
          doctors={[data.doctor]}
          spaceId={spaceId}
          applyGuest={applyGuest}
          request={editingRequest}
          draftStore={{ key: editing, entries: drafts.current }}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setSubmitted(true);
            refresh();
          }}
        />
      )}
    </div>
  );
}
