import { Trans, useLingui } from "@lingui/react/macro";
import type { HospitalDoctor, MonthlyDoctor } from "@rakazo/contracts";
import {
  emptyMonthlyDoctor,
  hospitalDoctorSchema,
  hospitalPositionSenior,
  monthlyDoctor,
} from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { useId, useState } from "react";
import { DraftNotice, useDirectoryDrafts } from "./DirectoryDrafts";

type ProfileKey = Exclude<keyof HospitalDoctor, "id">;
type EditableKey = ProfileKey | keyof MonthlyDoctor;
export type DirectoryField = Exclude<EditableKey, "active" | "verified"> | "status";
export type DirectoryEdit =
  | { kind: "profile"; doctor: HospitalDoctor }
  | {
      kind: "month";
      fields: MonthlyDoctor;
    };

export const emptyDoctor: HospitalDoctor = {
  id: "",
  name: "",
  corpId: "",
  email: "",
  specialty: "",
  position: "",
  aliases: [],
  senior: false,
  active: true,
  employee: true,
  verified: false,
};

const newProfileFields: readonly ProfileKey[] = [
  "name",
  "corpId",
  "aliases",
  "email",
  "position",
  "specialty",
  "employee",
  "senior",
  "active",
  "verified",
];

export function isMonthlyField(field: DirectoryField): field is keyof MonthlyDoctor {
  return (
    field === "team" ||
    field === "priority" ||
    field === "participation" ||
    field === "eligibleCall"
  );
}

export function useDirectoryFieldLabels() {
  const { t } = useLingui();
  return {
    name: t`Full name`,
    aliases: t`Alias`,
    corpId: t`Corp ID`,
    status: t`Status`,
    position: t`Position`,
    email: t`HA email`,
    specialty: t`Specialty`,
    employee: t`Hospital employee`,
    rotating: t`Rotating doctor (Guest)`,
    senior: t`Senior`,
    active: t`Active`,
    verified: t`Identity verified`,
    team: t`Team`,
    priority: t`Priority`,
    participation: t`Participation`,
    eligibleCall: t`Eligible call`,
  };
}

function aliases(value: string) {
  return value
    .split(",")
    .map((alias) => alias.trim())
    .filter(Boolean);
}

export function DirectoryEditDialog({
  manager,
  doctor,
  field,
  month,
  roster,
  busy,
  writeError,
  readError,
  refreshing,
  onRetry,
  onConfirm,
  onCancel,
  finalFocus,
}: {
  manager?: boolean;
  doctor: HospitalDoctor;
  field: DirectoryField | null;
  month: string;
  roster: MonthlyDoctor | null;
  busy: boolean;
  writeError: Error | null;
  readError: Error | null;
  refreshing: boolean;
  onRetry: () => void;
  onConfirm: (edit: DirectoryEdit) => void;
  onCancel: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const { t } = useLingui();
  const labels = useDirectoryFieldLabels();
  const id = useId();
  const [invalid, setInvalid] = useState("");
  const monthly = field !== null && isMonthlyField(field);
  const savedMonth = roster ?? emptyMonthlyDoctor;
  const draft = useDirectoryDrafts("field", {
    ...doctor,
    rotating: doctor.rotating ?? false,
    ...savedMonth,
    aliases: doctor.aliases.join(", "),
  });
  const fields: readonly EditableKey[] =
    field === null
      ? manager
        ? [...newProfileFields, "rotating"]
        : newProfileFields
      : field === "status"
        ? ["active", "verified"]
        : [field];
  const senior = hospitalPositionSenior(draft.values.position);
  const disabled = busy || !!readError;
  const canConfirm = !disabled && !draft.conflicts.length && draft.dirty;

  function validateAndSave() {
    if (!canConfirm) return;
    setInvalid("");
    if (field !== null && isMonthlyField(field)) {
      const parsed = monthlyDoctor.safeParse({ ...savedMonth, [field]: draft.values[field] });
      if (parsed.success) onConfirm({ kind: "month", fields: parsed.data });
      else setInvalid(t`Check the roster value before confirming.`);
      return;
    }
    // Start with the latest fetched record. Only fields in this dialog can override it.
    const changed = Object.fromEntries(
      fields.map((key) => [
        key,
        key === "aliases" ? aliases(draft.values.aliases) : draft.values[key],
      ]),
    );
    const next = { ...doctor, ...changed };
    const parsed = hospitalDoctorSchema.safeParse({
      ...next,
      senior: hospitalPositionSenior(next.position) ?? next.senior,
    });
    if (parsed.success) {
      onConfirm({ kind: "profile", doctor: parsed.data });
      return;
    }
    const problem = parsed.error.issues[0]?.path[0];
    setInvalid(
      problem === "email"
        ? t`Enter a valid email address.`
        : problem === "corpId"
          ? t`Use up to 48 letters, numbers, dots, hyphens or underscores for the Corp ID.`
          : problem === "aliases"
            ? t`Enter up to 60 aliases, each no longer than 120 characters, separated by commas.`
            : problem === "name"
              ? t`Enter the doctor's name, up to 120 characters.`
              : t`Check the profile value before confirming.`,
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (busy) details.cancel();
        else onCancel();
      }}
    >
      <DialogContent
        finalFocus={finalFocus}
        showCloseButton={!busy}
        className={
          field === null
            ? "max-h-[90dvh] overflow-y-auto sm:max-w-lg"
            : "max-h-[90dvh] overflow-y-auto"
        }
      >
        <DialogHeader>
          <DialogTitle>{field === null ? t`Add doctor` : t`Edit ${labels[field]}`}</DialogTitle>
          {field !== null && (
            <DialogDescription>
              {monthly
                ? t`${doctor.name} (${doctor.corpId}) / ${month}`
                : t`${doctor.name} (${doctor.corpId})`}
            </DialogDescription>
          )}
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            validateAndSave();
          }}
        >
          <fieldset disabled={disabled}>
            <FieldGroup className={field === null ? "grid gap-4 sm:grid-cols-2" : undefined}>
              {fields.map((key) => {
                const inputId = `${id}-${key}`;
                if (
                  key === "active" ||
                  key === "verified" ||
                  key === "employee" ||
                  key === "rotating" ||
                  key === "senior"
                )
                  return (
                    <label key={key} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={
                          key === "senior" ? (senior ?? draft.values.senior) : draft.values[key]
                        }
                        disabled={
                          (key === "verified" && doctor.verified) ||
                          (key === "senior" && senior !== undefined)
                        }
                        onChange={(event) => draft.change(key, event.target.checked)}
                      />
                      {labels[key]}
                    </label>
                  );
                return (
                  <Field key={key}>
                    <FieldLabel htmlFor={inputId}>
                      {key === "aliases" ? t`Aliases (comma separated)` : labels[key]}
                    </FieldLabel>
                    {key === "participation" ? (
                      <OptionSelect
                        id={inputId}
                        value={draft.values.participation}
                        disabled={disabled}
                        onValueChange={(value) => draft.change(key, value)}
                        options={[
                          { value: "", label: t`Not set` },
                          { value: "In", label: t`In` },
                          { value: "Out1", label: t`Out1 (whole month)` },
                          { value: "Out2", label: t`Out2 (weekends)` },
                        ]}
                      />
                    ) : (
                      <Input
                        id={inputId}
                        type={key === "email" ? "email" : "text"}
                        required={key === "name" || key === "corpId"}
                        readOnly={key === "corpId" && doctor.verified}
                        value={draft.values[key]}
                        onChange={(event) => {
                          setInvalid("");
                          draft.change(key, event.target.value);
                        }}
                      />
                    )}
                  </Field>
                );
              })}
            </FieldGroup>
          </fieldset>
          {invalid && (
            <p role="alert" className="text-destructive">
              {invalid}
            </p>
          )}
          {writeError && (
            <p role="alert" className="text-destructive">
              {writeError.message}
            </p>
          )}
          {readError && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-destructive">
                {readError.message}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetry}
                disabled={refreshing || busy}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          )}
          {field === "email" &&
            doctor.active &&
            doctor.verified &&
            draft.values.email.trim().toLowerCase() !== doctor.email && (
              <p className="text-body-sm text-warning" role="status">
                {doctor.rotating ? (
                  <Trans>This ends the current Guest session. Use the new email next time.</Trans>
                ) : (
                  <Trans>
                    Changing the email ends active sessions and invalidates the current password. A
                    manager must issue a new one.
                  </Trans>
                )}
              </p>
            )}
          <DraftNotice draft={draft} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!canConfirm}>
              {busy ? <Trans>Saving…</Trans> : <Trans>Confirm</Trans>}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
