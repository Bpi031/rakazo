import { Trans, useLingui } from "@lingui/react/macro";
import type {
  DirectoryView,
  HospitalAccess,
  HospitalDoctor,
  HospitalResult,
} from "@rakazo/contracts";
import { emptyMonthlyDoctor, hospitalPositionSenior } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Ellipsis, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { leaveManagementPath } from "../../lib/hospital-routes";
import { useQueryUserId } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { HospitalAccessError, hospitalApi } from "./api";
import { ContactCheck } from "./ContactCheck";
import { AbsentDoctors } from "./ContactReview";
import type { DirectoryEdit, DirectoryField } from "./DirectoryEditDialog";
import {
  DirectoryEditDialog,
  emptyDoctor,
  isMonthlyField,
  useDirectoryFieldLabels,
} from "./DirectoryEditDialog";
import { DoctorAccounts, IssuedPasswords } from "./DoctorAccounts";
import { DoctorFilter } from "./DoctorCombobox";
import type { DoctorFilterValue } from "./doctor-search";
import { matchesDoctorFilter } from "./doctor-search";
import { planRosterCarryForward, previousRosterMonth } from "./roster-carry-forward";
import { UnlockEdit } from "./UnlockEdit";

const roles: { label: string; value: HospitalAccess }[] = [
  { value: "none", label: "No access" },
  { value: "maintainer", label: "Doctor verification" },
  { value: "approver", label: "Leave approval" },
  { value: "manager", label: "Manager (contacts, accounts, roster and leave)" },
  { value: "roster", label: "Roster manager" },
  { value: "secretary", label: "Secretary" },
];
function EditValue({
  value,
  name,
  disabled,
  onEdit,
}: {
  value: string;
  name: string;
  disabled: boolean;
  onEdit?: (button: HTMLButtonElement) => void;
}) {
  return onEdit ? (
    <button
      type="button"
      className="block w-full rounded-sm text-start underline decoration-dotted decoration-muted-foreground underline-offset-4 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-ring"
      aria-label={name}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={(event) => onEdit(event.currentTarget)}
    >
      {value || "—"}
    </button>
  ) : (
    <span>{value || "—"}</span>
  );
}

function MoreFields({
  doctor,
  manager,
  profile,
  month,
  disabled,
  onEdit,
}: {
  doctor: HospitalDoctor;
  manager: boolean;
  profile: boolean;
  month: boolean;
  disabled: boolean;
  onEdit: (field: DirectoryField, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useLingui();
  const labels = useDirectoryFieldLabels();
  const trigger = useRef<HTMLButtonElement>(null);
  const fields: DirectoryField[] = profile ? ["email", "specialty", "employee"] : [];
  if (manager) fields.unshift("rotating");
  if (profile && hospitalPositionSenior(doctor.position) === undefined) fields.push("senior");
  if (month) fields.push("eligibleCall");
  if (!fields.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
            aria-label={t`More fields for ${doctor.name} (${doctor.corpId})`}
          />
        }
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {fields.map((field) => (
          <DropdownMenuItem
            key={field}
            onClick={() => trigger.current && onEdit(field, trigger.current)}
          >
            {labels[field]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Duplicate({
  left,
  right,
  resolve,
  editCorpId,
  disabled,
}: {
  left: HospitalDoctor;
  right: HospitalDoctor;
  resolve: (keep: string, other: string, merge: boolean, needsPassword?: boolean) => void;
  editCorpId: (id: string, button: HTMLButtonElement) => void;
  disabled: boolean;
}) {
  const [keep, setKeep] = useState("");
  const sameId = left.corpId === right.corpId;
  const differentEmails = !!left.email && !!right.email && left.email !== right.email;
  const target = keep === left.id ? left : right;
  const source = keep === left.id ? right : left;
  const needsPassword = target.verified && !target.rotating && !target.email && !!source.email;
  return (
    <div className="my-3 space-y-2 rounded-lg border p-4">
      {[left, right].map((d) => (
        <div key={d.id} className="flex flex-wrap items-center gap-3 text-sm">
          <strong>{d.name}</strong>
          {d.corpId} {d.email} {d.verified ? <Trans>Verified</Trans> : <Trans>Pending</Trans>}
          {!d.active && (
            <span className="text-muted-foreground">
              <Trans>Inactive</Trans>
            </span>
          )}
          {sameId && !d.verified && (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={(event) => editCorpId(d.id, event.currentTarget)}
            >
              <Trans>Correct Corp ID</Trans>
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={
              disabled ||
              !d.active ||
              ((!left.active || !right.active) &&
                (!d.verified || (d === left ? right : left).verified)) ||
              differentEmails ||
              (left.verified && right.verified && left.corpId !== right.corpId) ||
              (!d.verified && (left.verified || right.verified))
            }
            onClick={() => setKeep(d.id)}
          >
            <Trans>Keep this profile</Trans>
          </Button>
        </div>
      ))}
      {sameId && (
        <p className="text-sm text-muted-foreground">
          <Trans>
            Guest registration is blocked. Correct the unverified Corp ID or merge the matching
            profiles.
          </Trans>
        </p>
      )}
      {differentEmails && !(left.verified && right.verified) && (
        <p className="text-sm text-muted-foreground">
          <Trans>
            To merge, verify which email to keep and clear the obsolete email in the other profile
            first.
          </Trans>
        </p>
      )}
      {keep ? (
        <div className="space-y-2">
          <p className="text-sm">
            <Trans>
              Move all leave records to {target.name} ({target.corpId}) and retire the other
              profile?
            </Trans>
          </p>
          {needsPassword && (
            <p className="text-sm text-destructive">
              <Trans>
                Changing the email ends active sessions and invalidates the current password. A
                manager must issue a new one.
              </Trans>
            </p>
          )}
          <Button disabled={disabled} onClick={() => resolve(keep, source.id, true, needsPassword)}>
            <Trans>Confirm merge</Trans>
          </Button>{" "}
          <Button variant="ghost" onClick={() => setKeep("")}>
            <Trans>Cancel</Trans>
          </Button>
        </div>
      ) : !sameId ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => resolve(left.id, right.id, false)}
        >
          <Trans>Different people</Trans>
        </Button>
      ) : null}
    </div>
  );
}
export function DoctorDirectory() {
  const userId = useQueryUserId();
  return <DirectoryPage key={JSON.stringify([userId, selectedSpaceId()])} />;
}
function DirectoryPage() {
  const { t } = useLingui();
  const labels = useDirectoryFieldLabels();
  const { state } = useLocation();
  const fromLeave = state?.returnTo === leaveManagementPath;
  const [month, setMonth] = useState(() =>
    new Date(Date.now() + 28800000).toISOString().slice(0, 7),
  );
  const [person, setPerson] = useState<DoctorFilterValue>({ query: "" });
  const [editing, setEditing] = useState<{ doctorId: string; field: DirectoryField | null } | null>(
    null,
  );
  const [unlocked, setUnlocked] = useState(false);
  const [changedEmail, setChangedEmail] = useState<string>();
  const [report, setReport] = useState<HospitalResult<"confirmContacts">>();
  const [carryReport, setCarryReport] = useState<{
    filled: number;
    updated: number;
    failed: number;
  } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);
  const userId = useQueryUserId();
  const read = useQuery({
    queryKey: ["hospital-directory", userId, selectedSpaceId(), month],
    gcTime: 0,
    queryFn: () => hospitalApi("directory", { month }),
    retry: false,
    enabled: !!month,
    refetchOnWindowFocus: "always",
  });
  const write = useManagedOperation();
  const view: DirectoryView | undefined =
    read.error instanceof HospitalAccessError ? undefined : read.data;
  const canEdit = unlocked && view?.canEdit === true;
  // Keep one-time results mounted across a transient refresh failure, never across lost access.
  const authorizedManager = canEdit && view?.canManageDirectory === true;
  const manage = authorizedManager && !read.isError;
  useEffect(() => {
    if (!authorizedManager) setReport(undefined);
  }, [authorizedManager]);
  function imported(result: HospitalResult<"confirmContacts">) {
    setReport(result);
    void read.refetch();
  }
  const canSchedule = unlocked && view?.canSchedule === true;
  const doctor =
    editing?.field === null
      ? emptyDoctor
      : view?.doctors.find((item) => item.id === editing?.doctorId);
  const editingMonth = editing?.field != null && isMonthlyField(editing.field);
  const showEditor =
    !!doctor &&
    !!editing &&
    (editingMonth ? canSchedule && doctor.verified && doctor.active : canEdit);
  function openEdit(doctorId: string, field: DirectoryField | null, trigger: HTMLButtonElement) {
    write.reset();
    setChangedEmail(undefined);
    opener.current = trigger;
    setEditing({ doctorId, field });
  }
  function closeEdit() {
    write.reset();
    setEditing(null);
  }
  const disabled = write.pending || read.isError;
  const save = (operation: () => Promise<unknown>, complete?: () => void) =>
    write.run(async (scope) => {
      try {
        await operation();
      } finally {
        if (scope.isCurrent()) await read.refetch();
      }
      if (scope.isCurrent()) complete?.();
    });
  const revision = view?.revision ?? 0;
  const priorMonth = previousRosterMonth(month);
  function fillFromLastMonth() {
    if (!canSchedule || !view || !priorMonth) return;
    const { spaceId } = view;
    setCarryReport(null);
    write.run(async (scope) => {
      if (scope.spaceId && scope.spaceId !== spaceId) return;
      const options = { spaceId };
      const report = { filled: 0, updated: 0, failed: 0 };
      try {
        const [current, previous] = await Promise.all([
          hospitalApi("directory", { month }, options),
          hospitalApi("directory", { month: priorMonth }, options),
        ]);
        if (!scope.isCurrent()) return;
        if (
          current.spaceId !== spaceId ||
          previous.spaceId !== spaceId ||
          !current.canSchedule ||
          !previous.canSchedule
        ) {
          throw new HospitalAccessError(
            t`Monthly roster editing is not available in this workspace.`,
          );
        }
        const pending = planRosterCarryForward(current, previous.monthly);
        for (const { doctorId, fields, base, fieldCount } of pending) {
          if (!scope.isCurrent()) return;
          try {
            // The monthly endpoint compares this exact row under its write lock. A change
            // made after the read is a conflict, not permission to overwrite the other edit.
            await hospitalApi(
              "saveMonth",
              {
                revision: current.revision,
                month,
                doctorId,
                fields,
                base,
                explicitParticipation:
                  !base?.participation && fields.participation ? true : undefined,
              },
              options,
            );
            report.filled += fieldCount;
            report.updated++;
          } catch (error) {
            report.failed++;
            if (error instanceof HospitalAccessError) {
              if (scope.isCurrent()) setCarryReport(report);
              throw error;
            }
          }
        }
        if (scope.isCurrent()) setCarryReport(report);
      } finally {
        if (scope.isCurrent()) await read.refetch();
      }
    });
  }
  function confirmEdit(change: DirectoryEdit) {
    if (!view || !doctor || !editing || !showEditor) return;
    const { spaceId } = view;
    if (change.kind === "profile" && !editingMonth) {
      save(
        () =>
          hospitalApi(
            "saveDoctor",
            { revision, doctor: change.doctor, base: doctor.id ? doctor : undefined },
            { spaceId },
          ),
        () => {
          closeEdit();
          if (
            doctor.id &&
            doctor.active &&
            doctor.verified &&
            !doctor.rotating &&
            change.doctor.email !== doctor.email
          )
            setChangedEmail(doctor.id);
        },
      );
    } else if (change.kind === "month" && editingMonth) {
      const base = view.monthly[doctor.id] ?? null;
      save(
        () =>
          hospitalApi(
            "saveMonth",
            {
              revision,
              month,
              doctorId: doctor.id,
              fields: change.fields,
              base,
              explicitParticipation: editing?.field === "participation" ? true : undefined,
            },
            { spaceId },
          ),
        closeEdit,
      );
    }
  }
  const people =
    view?.doctors.toSorted(
      (a, b) =>
        Number(a.verified) - Number(b.verified) ||
        a.name.localeCompare(b.name) ||
        a.corpId.localeCompare(b.corpId),
    ) ?? [];
  const getDoctorId = (doctor: HospitalDoctor) => doctor.id;
  const matches = people.filter((doctor) => matchesDoctorFilter(doctor, person, getDoctorId));
  return (
    <main className="h-full overflow-auto bg-background text-foreground">
      <div className="mx-auto max-w-6xl space-y-6 p-5 sm:p-9">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            aria-label={fromLeave ? "Back to Leave Management" : "Back"}
            to={fromLeave ? leaveManagementPath : "/app"}
          >
            <ArrowLeft size={18} />
          </Link>
          <h1 className="mr-auto text-xl font-semibold">
            <Trans>Doctor Contact List</Trans>
          </h1>
          <Input
            type="month"
            aria-label="Roster month"
            className="w-auto"
            value={month}
            disabled={write.pending}
            onChange={(e) => {
              setMonth(e.target.value);
              setChangedEmail(undefined);
              setReport(undefined);
              setCarryReport(null);
              closeEdit();
            }}
          />
          {view?.canEdit && !read.isError && (
            <ContactCheck
              key={JSON.stringify([userId, view.spaceId, month])}
              view={view}
              month={month}
              unlocked={manage}
              onSaved={imported}
            />
          )}
          {!unlocked && (view?.canEdit || view?.canSchedule) && (
            <UnlockEdit onUnlock={() => setUnlocked(true)} />
          )}
          {authorizedManager && view && (
            <DoctorAccounts
              view={view}
              disabled={disabled}
              changedEmail={changedEmail}
              onDismissEmail={() => setChangedEmail(undefined)}
              onChanged={async () => (await read.refetch()).isSuccess}
            />
          )}
          {canSchedule && (
            <Button
              type="button"
              variant="outline"
              disabled={disabled || !priorMonth}
              onClick={fillFromLastMonth}
            >
              <Trans>Fill blanks from last month</Trans>
            </Button>
          )}
          {canEdit && (
            <Button
              disabled={disabled}
              aria-haspopup="dialog"
              onClick={(event) => openEdit("", null, event.currentTarget)}
            >
              <Plus />
              <Trans>Add doctor</Trans>
            </Button>
          )}
        </div>
        {manage && report && (
          <p role="status" className="text-sm">
            <Trans>
              Doctors updated: {report.updated}. Pending review: {report.pending}.
            </Trans>{" "}
            {report.monthRecorded && <Trans>Monthly list confirmed.</Trans>}{" "}
            {report.deactivated && <Trans>Accounts deactivated: {report.deactivated}.</Trans>}
          </p>
        )}
        {authorizedManager && !!report?.issued.length && (
          <IssuedPasswords
            issued={report.issued}
            onClose={() => setReport({ ...report, issued: [] })}
          />
        )}
        {manage && view && (
          <AbsentDoctors
            key={month}
            month={month}
            view={view}
            onChanged={() => void read.refetch()}
          />
        )}
        {carryReport && (
          <p role="status" className="text-sm text-muted-foreground">
            {carryReport.updated > 0 ? (
              <Trans>
                Monthly fields filled: {carryReport.filled}. Doctors updated: {carryReport.updated}.
              </Trans>
            ) : carryReport.failed === 0 ? (
              <Trans>No blanks could be filled from last month.</Trans>
            ) : null}
            {carryReport.failed > 0 && (
              <>
                {" "}
                <Trans>
                  Updates not confirmed: {carryReport.failed}. Check the refreshed list before
                  trying again.
                </Trans>
              </>
            )}
          </p>
        )}
        {read.isLoading && (
          <p>
            <Trans>Loading doctor contacts…</Trans>
          </p>
        )}
        {!showEditor && (read.error || write.error) && (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-destructive">
              {(read.error ?? write.error)?.message}
            </p>
            {read.error && !(read.error instanceof HospitalAccessError) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={read.isFetching || write.pending}
                onClick={() => void read.refetch()}
              >
                Retry
              </Button>
            )}
          </div>
        )}
        {view && (
          <>
            {canEdit && view.members.length > 0 && (
              <details>
                <summary className="cursor-pointer text-sm font-medium">Manage access</summary>
                {view.members.map((m) => (
                  <div key={m.userId} className="mt-3 flex items-center gap-3">
                    <span className="w-52">{m.name}</span>
                    <OptionSelect
                      aria-label={`Access for ${m.name}`}
                      disabled={disabled}
                      value={m.role}
                      options={roles}
                      onValueChange={(role) =>
                        save(() => hospitalApi("access", { revision, role, userId: m.userId }))
                      }
                    />
                  </div>
                ))}
              </details>
            )}
            {canEdit && view.duplicates.length > 0 && (
              <details>
                <summary className="cursor-pointer font-medium">
                  <Trans>Possible duplicates ({view.duplicates.length})</Trans>
                </summary>
                {view.duplicates.map(([a, b]) => (
                  <Duplicate
                    key={a + b + revision}
                    left={view.doctors.find((d) => d.id === a)!}
                    right={view.doctors.find((d) => d.id === b)!}
                    disabled={disabled}
                    editCorpId={(id, button) => openEdit(id, "corpId", button)}
                    resolve={(keep, other, merge, needsPassword) =>
                      save(
                        () => hospitalApi("resolve", { keep, other, merge, revision }),
                        () => {
                          if (needsPassword) setChangedEmail(keep);
                        },
                      )
                    }
                  />
                ))}
              </details>
            )}
            {showEditor && editing && doctor && (
              <DirectoryEditDialog
                manager={manage}
                key={JSON.stringify([editing.doctorId, editing.field, editingMonth ? month : null])}
                doctor={doctor}
                field={editing.field}
                month={month}
                roster={view.monthly[doctor.id] ?? null}
                busy={write.pending}
                writeError={write.error}
                readError={read.error}
                refreshing={read.isFetching}
                onRetry={() => void read.refetch()}
                onConfirm={confirmEdit}
                onCancel={closeEdit}
                finalFocus={() => (opener.current?.isConnected ? opener.current : search.current)}
              />
            )}
            <DoctorFilter
              inputRef={search}
              doctors={people}
              getKey={getDoctorId}
              aria-label="Find a doctor"
              placeholder="Search name, alias or Corp ID"
              value={person}
              onChange={setPerson}
            />
            {!view.doctors.length ? (
              <p role="status" className="text-sm text-muted-foreground">
                No registered doctors in this space.
              </p>
            ) : !matches.length ? (
              <p role="status" className="text-sm text-muted-foreground">
                No doctors match this search.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse whitespace-nowrap text-left text-sm">
                  <thead>
                    <tr className="border-b text-muted-foreground">
                      {[
                        "Doctor",
                        t`Alias`,
                        "Corp ID",
                        "Status",
                        "Position",
                        "Team",
                        "Priority",
                        "Participation",
                      ].map((h) => (
                        <th
                          key={h}
                          className="border-e border-border/70 p-3 font-medium last:border-e-0"
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {matches.map((d) => {
                      const monthly = view.monthly[d.id] ?? emptyMonthlyDoctor;
                      const archived = view.archivedDoctorIds?.includes(d.id);
                      const canSetMonth = !archived && canSchedule && d.verified && d.active;
                      const trigger = (field: DirectoryField, allowed: boolean) =>
                        allowed && !archived
                          ? (button: HTMLButtonElement) => openEdit(d.id, field, button)
                          : undefined;
                      const editName = (field: DirectoryField) =>
                        t`Edit ${labels[field]} for ${d.name} (${d.corpId})`;
                      const fields: [DirectoryField, string, boolean][] = [
                        ["aliases", d.aliases.join(", "), canEdit],
                        ["corpId", d.corpId, canEdit && !d.verified],
                        [
                          "status",
                          archived
                            ? t`Archived Guest`
                            : !d.active
                              ? t`Inactive`
                              : !d.verified
                                ? t`Pending`
                                : d.rotating
                                  ? t`Verified (Guest)`
                                  : t`Verified`,
                          canEdit,
                        ],
                        ["position", d.position, canEdit],
                        ["team", monthly.team, canSetMonth],
                        ["priority", monthly.priority, canSetMonth],
                        [
                          "participation",
                          d.verified && d.active ? monthly.participation : "",
                          canSetMonth,
                        ],
                      ];
                      return (
                        <tr key={d.id} className="border-b hover:bg-muted">
                          <td className="border-e border-border/70 p-3">
                            <div className="flex items-center justify-between gap-1 font-medium">
                              <EditValue
                                value={d.name}
                                name={editName("name")}
                                disabled={disabled}
                                onEdit={trigger("name", canEdit)}
                              />
                              {!archived && (
                                <MoreFields
                                  manager={manage}
                                  doctor={d}
                                  profile={canEdit}
                                  month={canSetMonth}
                                  disabled={disabled}
                                  onEdit={(field, button) => openEdit(d.id, field, button)}
                                />
                              )}
                            </div>
                          </td>
                          {fields.map(([field, value, allowed]) => (
                            <td
                              key={field}
                              className={
                                field === "aliases"
                                  ? "min-w-24 max-w-56 whitespace-normal break-words border-e border-border/70 p-3"
                                  : "border-e border-border/70 p-3 last:border-e-0"
                              }
                            >
                              <EditValue
                                value={value}
                                name={editName(field)}
                                disabled={disabled}
                                onEdit={trigger(field, allowed)}
                              />
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}
