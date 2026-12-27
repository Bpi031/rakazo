import { Trans, useLingui } from "@lingui/react/macro";
import type { DirectoryView, HospitalInput, HospitalResult } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
} from "@rakazo/ui-web";
import { Copy } from "lucide-react";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { useEventListener } from "../../lib/use-event-listener";
import { hospitalApi, hospitalWriteUncertain } from "./api";
import { DoctorCombobox } from "./DoctorCombobox";

type Credential = HospitalResult<"resetDoctorPassword">;

export function IssuedPasswords({
  issued,
  onClose,
}: {
  issued: readonly Credential[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [copied, setCopied] = useState("");
  const copy = useManagedOperation();
  useEventListener(window, "pagehide", onClose);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent initialFocus={false} className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <Trans>Temporary passwords</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Shown once and valid for seven days. Give each doctor only their own password. They
              must change it at sign-in.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        {copy.error && (
          <Notice tone="error">
            <Trans>Clipboard access failed. Reveal the password and copy it manually.</Trans>
          </Notice>
        )}
        <div className="max-h-[50dvh] overflow-y-auto divide-y divide-border">
          {issued.map(({ doctorId, corpId, password }) => (
            <div key={doctorId} className="flex flex-wrap items-center gap-2 py-2">
              <span className="min-w-24 wrap-anywhere text-body font-medium">{corpId}</span>
              <div className="min-w-40 flex-1">
                <Input
                  type="password"
                  autoComplete="off"
                  readOnly
                  aria-label={t`Temporary password for ${corpId}`}
                  value={password}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </div>
              <Button
                variant="secondary"
                aria-label={t`Copy password for ${corpId}`}
                disabled={copy.pending}
                onClick={() =>
                  copy.run(async (scope) => {
                    setCopied("");
                    await navigator.clipboard.writeText(password);
                    if (scope.isCurrent()) setCopied(doctorId);
                  })
                }
              >
                <Copy aria-hidden="true" data-icon="inline-start" />
                {copied === doctorId ? t`Copied` : t`Copy`}
              </Button>
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>
            <Trans>Done</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DoctorAccounts({
  view,
  disabled,
  changedEmail,
  onDismissEmail,
  onChanged,
}: {
  view: DirectoryView;
  disabled: boolean;
  changedEmail?: string;
  onDismissEmail: () => void;
  onChanged: () => Promise<boolean>;
}) {
  const { t } = useLingui();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [confirming, setConfirming] = useState<HospitalInput<"resetDoctorPassword">>();
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [issued, setIssued] = useState<Credential[]>();
  const reset = useManagedOperation();
  const people = view.doctors.filter((d) => d.active && d.verified && !d.rotating);
  const doctor = people.find((d) => d.id === selected);
  const updated = people.find((d) => d.id === changedEmail);
  function review(doctorId: string) {
    setConfirming({
      doctorId,
      revision: view.revision,
      reviewKey: view.passwordReviewKeys?.[doctorId],
    });
  }
  const link = new URL(`/leave/${encodeURIComponent(view.spaceId)}`, window.location.origin).href;
  return (
    <>
      <Button
        variant="secondary"
        disabled={disabled}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          setSelected("");
          setConfirming(undefined);
          reset.reset();
        }}
      >
        <Trans>Doctor accounts</Trans>
      </Button>
      {updated && (
        <div role="status" className="flex basis-full flex-wrap items-center gap-2 text-body-sm">
          <Trans>
            Email updated for {updated.name} ({updated.corpId}). A new password is required.
          </Trans>
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => {
              reset.reset();
              setSelected(updated.id);
              if (!needsRefresh) review(updated.id);
              setOpen(true);
            }}
          >
            <Trans>Issue temporary password</Trans>
          </Button>
          <Button variant="ghost" size="sm" onClick={onDismissEmail}>
            <Trans>Dismiss</Trans>
          </Button>
        </div>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!reset.pending) {
            setOpen(next);
            setConfirming(undefined);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              <Trans>Doctor accounts</Trans>
            </DialogTitle>
            <DialogDescription>
              <Trans>
                Issue or reset a password for a verified doctor. Rotating doctors use the guest link
                for leave and duty requests.
              </Trans>
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor={`${id}url`}>
              <Trans>Leave and duty sign-in link</Trans>
            </FieldLabel>
            <Input
              id={`${id}url`}
              value={link}
              readOnly
              onFocus={(event) => event.currentTarget.select()}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={id}>
              <Trans>Doctor</Trans>
            </FieldLabel>
            <DoctorCombobox
              doctors={people}
              id={id}
              getKey={(doctor) => doctor.id}
              value={doctor ?? null}
              onValueChange={(item) => setSelected(item?.id ?? "")}
              placeholder={t`Name or Corp ID`}
              disabled={reset.pending || needsRefresh || disabled}
            />
          </Field>
          {(needsRefresh || disabled) && (
            <Notice tone="error">
              {needsRefresh && reset.error && hospitalWriteUncertain(reset.error)
                ? t`The password may have changed. Refresh the list and issue a new password if you did not receive it.`
                : t`Refresh the contact list and check the doctor before issuing a password.`}
            </Notice>
          )}
          <DialogFooter>
            {needsRefresh || disabled ? (
              <Button
                disabled={reset.pending}
                onClick={() => {
                  reset.run(async (scope) => {
                    const ok = await onChanged();
                    if (ok && scope.isCurrent()) setNeedsRefresh(false);
                  });
                }}
              >
                <Trans>Refresh contact list</Trans>
              </Button>
            ) : (
              <Button
                disabled={!doctor || disabled || reset.pending}
                onClick={() => {
                  reset.reset();
                  review(doctor!.id);
                }}
              >
                <Trans>Issue temporary password</Trans>
              </Button>
            )}
          </DialogFooter>
          {confirming && doctor && confirming.doctorId === doctor.id && (
            <ConfirmDialog
              title={t`Issue a new password for ${doctor.name} (${doctor.corpId})?`}
              description={t`Any existing password will stop working. The new password will be shown once.`}
              confirmLabel={t`Issue password`}
              busy={reset.pending}
              confirmDisabled={disabled}
              onCancel={() => setConfirming(undefined)}
              onConfirm={() =>
                reset.run(async (scope) => {
                  let result: Credential;
                  try {
                    result = await hospitalApi("resetDoctorPassword", confirming, {
                      spaceId: view.spaceId,
                    });
                  } catch (error) {
                    if (scope.isCurrent()) {
                      setConfirming(undefined);
                      setNeedsRefresh(true);
                    }
                    throw error;
                  }
                  if (!scope.isCurrent()) return;
                  setConfirming(undefined);
                  setOpen(false);
                  if (changedEmail === doctor.id) onDismissEmail();
                  setIssued([result]);
                  void onChanged();
                })
              }
            />
          )}
        </DialogContent>
      </Dialog>
      {issued && <IssuedPasswords issued={issued} onClose={() => setIssued(undefined)} />}
    </>
  );
}
