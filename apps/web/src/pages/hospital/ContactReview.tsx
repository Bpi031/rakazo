import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ContactField,
  ContactProposal,
  DirectoryView,
  HospitalInput,
} from "@rakazo/contracts";
import { Button, OptionSelect } from "@rakazo/ui-web";
import { useState } from "react";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { hospitalApi } from "./api";
import type { ImportScope } from "./contact-check";

type Row = ContactProposal["rows"][number];
const rowKey = (r: Row) => JSON.stringify([r.corpId, r.name, r.isNew, r.accountOnly, r.account]);
const fieldKey = (r: Row, f: Row["fields"][number], reviewKey: string) =>
  JSON.stringify([rowKey(r), f.field, f.before, f.after, f.field === "email" && reviewKey]);

export function UncertainContactSave() {
  return (
    <Trans>
      The changes may have been saved. Reload the contact list and check it before retrying. If
      temporary passwords were lost, reset them individually in Doctor accounts.
    </Trans>
  );
}

export function WorkbookScope({
  value,
  disabled,
  onChange,
  hasRotation,
}: {
  value: ImportScope;
  disabled: boolean;
  onChange: (value: ImportScope) => void;
  hasRotation: boolean;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <OptionSelect
        className="w-auto max-w-full"
        aria-label={t`Import scope`}
        disabled={disabled}
        value={value}
        options={[
          { value: "full", label: t`Complete list` },
          { value: "partial", label: t`Partial update` },
        ]}
        onValueChange={onChange}
      />
      {value === "partial" ? (
        <Trans>
          Blank cells and unlisted doctors stay unchanged. This month will not count toward
          deactivation.
        </Trans>
      ) : (
        <span>
          <Trans>Flag unlisted doctors for review.</Trans>{" "}
          {hasRotation && <Trans>Blank Rotate Out cells mean In.</Trans>}
        </span>
      )}
    </div>
  );
}

export function ContactReview({
  preview,
  busy,
  onConfirm,
  secondaryAction,
}: {
  preview: ContactProposal;
  busy: boolean;
  secondaryAction?: React.ReactNode;
  onConfirm: (
    selections: HospitalInput<"confirmContacts">["selections"],
    deactivate?: string[],
  ) => void;
}) {
  const { t } = useLingui();
  const { rows, month, missing, returned = [], reviewKey, monthly } = preview;
  const record = monthly?.status === "record";
  // On reload carry only matching choices forward. Changed values, new rows and credential
  // operations need a fresh decision, even when a Corp ID has stayed the same.
  const [included, setIncluded] = useState(() => {
    const keys = new Set<string>();
    for (const r of rows) {
      if (r.blocked) continue;
      keys.add(rowKey(r));
      for (const f of r.fields)
        if (r.isNew || f.field !== "email") keys.add(fieldKey(r, f, reviewKey));
    }
    return keys;
  });
  const [resets, setResets] = useState(new Set<string>());
  const [guests, setGuests] = useState(new Set<string>());
  const [removals, setRemovals] = useState(new Set<string>());
  const eligible = missing.flatMap((d) => (d.deactivateId ? [{ ...d, id: d.deactivateId }] : []));
  const deactivate = eligible.filter((d) => removals.has(`${reviewKey}:${d.id}`)).map((d) => d.id);
  const fieldLabels: Record<ContactField, string> = {
    name: t`Name`,
    alias: t`Add alias`,
    position: t`Post`,
    specialty: t`Specialty`,
    email: t`Email`,
    team: t`Team`,
    priority: t`Priority`,
    eligibleCall: t`Eligible call`,
    participation: t`Participation`,
  };
  const toggle = (set: Set<string>, id: string) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const checked = (r: Row, f: Row["fields"][number]) =>
    (r.isNew && f.field === "name") || included.has(fieldKey(r, f, reviewKey));
  let added = 0;
  let guestCount = 0;
  let passwords = 0;
  const selections = rows.flatMap((row) => {
    const { corpId, fields, isNew, blocked, accountOnly, resetPassword } = row;
    if (blocked || !included.has(rowKey(row))) return [];
    const selected = fields.filter((f) => checked(row, f)).map((f) => f.field);
    const reset = resetPassword && resets.has(`${reviewKey}:${corpId}`);
    if (!selected.length && !accountOnly && !reset) return [];
    const rotating = isNew ? guests.has(rowKey(row)) : undefined;
    if (isNew) added++;
    if (rotating || row.account === "guest") guestCount++;
    else if (
      isNew ||
      row.account === "unissued" ||
      accountOnly ||
      selected.includes("email") ||
      reset
    )
      passwords++;
    return [
      { corpId, fields: selected, rotating, resetPassword: reset ? (true as const) : undefined },
    ];
  });
  const count = selections.length;
  return (
    <>
      <p className="text-sm">
        {monthly?.repeatFrom ? (
          <Trans>
            Confirm the same doctor list as {monthly.repeatFrom} for {month}. Monthly roster fields
            will not be copied.
          </Trans>
        ) : (
          <Trans>
            Review changes for {month}. New doctors will be verified. Guest access is independent of
            Rotate Out.
          </Trans>
        )}
      </p>
      {record && (
        <p className="text-sm text-muted-foreground">
          <Trans>
            Confirming counts {month} once. After three consecutive missing months, you can choose
            which accounts to deactivate.
          </Trans>
        </p>
      )}
      {monthly?.status === "incomplete" && (
        <p className="text-sm text-destructive">
          <Trans>
            Only valid rows can be imported. Resolve skipped or blocked rows and upload again to
            count this month.
          </Trans>
        </p>
      )}
      {monthly?.status === "historical" && (
        <p className="text-sm">
          <Trans>This older list cannot advance the missing-month count.</Trans>
        </p>
      )}
      <p aria-live="polite" className="text-sm font-medium">
        <Trans>
          New doctors {added}, Guests {guestCount}, Temporary passwords {passwords}
        </Trans>
      </p>
      <div className="max-h-[48dvh] overflow-auto rounded-md border divide-y">
        {!!eligible.length && (
          <fieldset className="space-y-2 p-3 text-sm">
            <legend className="float-start w-full font-medium">
              <Trans>Missing for at least three consecutive months</Trans>
            </legend>
            <p className="clear-both text-muted-foreground">
              <Trans>
                Selected doctors will lose access and be signed out. Their past requests will be
                kept.
              </Trans>
            </p>
            {eligible.map(({ id, name, corpId }) => (
              <label key={id} className="flex items-center gap-2 wrap-anywhere">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={deactivate.includes(id)}
                  onChange={() => setRemovals(toggle(removals, `${reviewKey}:${id}`))}
                />
                <Trans>
                  Deactivate {name} ({corpId})
                </Trans>
              </label>
            ))}
          </fieldset>
        )}
        {!rows.length && !missing.length && !returned.length && (
          <p className="p-3 text-sm">
            <Trans>No changes found.</Trans>
          </p>
        )}
        {rows.map((row) => {
          const { corpId, name, isNew, blocked, fields, accountOnly, resetPassword } = row;
          const key = rowKey(row);
          const off = !included.has(key);
          return (
            <div
              key={corpId}
              className="grid gap-2 p-3 text-sm sm:grid-cols-[minmax(12rem,1fr)_2fr]"
            >
              <div className="space-y-2">
                <label className="flex gap-2 items-center font-medium">
                  <input
                    type="checkbox"
                    checked={!blocked && !off}
                    disabled={blocked || busy}
                    onChange={() => setIncluded(toggle(included, key))}
                  />
                  <span className="wrap-anywhere">
                    {isNew && !blocked ? t`Add ${name} (${corpId})` : `${name} (${corpId})`}
                  </span>
                </label>
                {isNew && !blocked && (
                  <label className="flex gap-2 items-center">
                    <input
                      type="checkbox"
                      disabled={off || busy}
                      checked={guests.has(key)}
                      onChange={() => setGuests(toggle(guests, key))}
                    />
                    <Trans>Rotating doctor (Guest)</Trans>
                  </label>
                )}
              </div>
              <div className="space-y-1">
                {row.account === "guest" && (
                  <p>
                    <Trans>Rotating doctor (Guest)</Trans>
                  </p>
                )}
                {(accountOnly || row.account === "unissued") && (
                  <p>
                    <Trans>Issue initial password for existing profile</Trans>
                  </p>
                )}
                {blocked && (
                  <p className="text-destructive">
                    <Trans>
                      Review the profile first. Check for missing names, inactive records,
                      unverified IDs, duplicates or a Guest password reset.
                    </Trans>
                  </p>
                )}
                {fields.map((entry) => {
                  const { field, before, after } = entry;
                  return (
                    <label
                      key={field}
                      className="grid grid-cols-[auto_minmax(6rem,auto)_1fr] items-center gap-2 py-1"
                    >
                      <input
                        type="checkbox"
                        checked={!off && checked(row, entry)}
                        disabled={off || busy || (isNew && field === "name")}
                        onChange={() =>
                          setIncluded(toggle(included, fieldKey(row, entry, reviewKey)))
                        }
                      />
                      {fieldLabels[field]}
                      <span className="wrap-anywhere">
                        <span className="text-muted-foreground">{before || "—"}</span>{" "}
                        {field === "alias" ? "+" : "→"} {after}
                        {field === "email" && !isNew && (
                          <span className="block text-destructive">
                            <Trans>
                              Changing email revokes access and replaces any personal password.
                            </Trans>
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
                {resetPassword && (
                  <label className="flex items-center gap-2 text-destructive">
                    <input
                      type="checkbox"
                      checked={!off && resets.has(`${reviewKey}:${corpId}`)}
                      disabled={off || busy}
                      onChange={() => setResets(toggle(resets, `${reviewKey}:${corpId}`))}
                    />
                    <Trans>Reset password and sign out this doctor</Trans>
                  </label>
                )}
              </div>
            </div>
          );
        })}
        {!!returned.length && (
          <details className="p-3 text-sm">
            <summary className="cursor-pointer">
              <Trans>Back on the list ({returned.length}). Clear previous absence flags.</Trans>
            </summary>
            {returned.map((d) => (
              <p key={d.corpId}>
                {d.name} ({d.corpId})
              </p>
            ))}
          </details>
        )}
        {!!missing.length && (
          <details className="p-3 text-sm">
            <summary className="cursor-pointer">
              {record ? (
                <Trans>Missing from this list ({missing.length})</Trans>
              ) : (
                <Trans>Missing from this list ({missing.length}). Flag for review only.</Trans>
              )}
            </summary>
            {missing.map((d) => (
              <p key={d.corpId}>
                {d.name} ({d.corpId}){" "}
                {d.consecutive && (
                  <span className="text-muted-foreground">
                    <Trans>Consecutive months: {d.consecutive} of 3</Trans>
                  </span>
                )}
              </p>
            ))}
          </details>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {secondaryAction}
        <Button
          variant={deactivate.length ? "destructive" : "default"}
          disabled={busy || (!record && !count && !missing.length && !returned.length)}
          onClick={() =>
            deactivate.length ? onConfirm(selections, deactivate) : onConfirm(selections)
          }
        >
          {deactivate.length ? (
            <Trans>Confirm and deactivate ({deactivate.length})</Trans>
          ) : count ? (
            <Trans>Confirm changes ({count})</Trans>
          ) : (
            <Trans>Confirm list review</Trans>
          )}
        </Button>
      </div>
    </>
  );
}

export function AbsentDoctors({
  view,
  month,
  onChanged,
}: {
  view: DirectoryView;
  month: string;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const save = useManagedOperation();
  const busy = save.pending;
  const error = save.error && (save.error.message || t`Unable to complete review.`);
  const [choices, setChoices] = useState(
    new Map<string, HospitalInput<"resolveAbsent">["decision"]>(),
  );
  const people = view.doctors.filter((d) => view.missingDoctors?.includes(d.id));
  if (!people.length) return null;
  function resolve(doctorId: string) {
    const decision = choices.get(doctorId) ?? "keep";
    save.run(async (current) => {
      await hospitalApi(
        "resolveAbsent",
        { revision: view.revision, month, doctorId, decision },
        { spaceId: view.spaceId },
      );
      if (current.isCurrent()) onChanged();
    });
  }
  return (
    <details className="rounded-md border p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        <Trans>Missing from the latest list ({people.length})</Trans>: {month}
      </summary>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {people.map(({ id, name, corpId }) => (
        <div key={id} className="mt-3 flex flex-wrap items-center gap-2">
          <span className="me-auto">
            {name} ({corpId})
          </span>
          <OptionSelect
            aria-label={t`Action for ${corpId}`}
            disabled={busy}
            value={choices.get(id) ?? "keep"}
            options={[
              { value: "keep", label: t`Keep` },
              { value: "Out1", label: t`Rotate out (Out1)` },
              { value: "Out2", label: t`Rotate out (Out2)` },
            ]}
            onValueChange={(v) => setChoices(new Map(choices).set(id, v))}
          />
          <Button variant="outline" disabled={busy} onClick={() => resolve(id)}>
            <Trans>Confirm review</Trans>
          </Button>
        </div>
      ))}
    </details>
  );
}
