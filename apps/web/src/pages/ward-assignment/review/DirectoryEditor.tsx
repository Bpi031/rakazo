import { Trans, useLingui } from "@lingui/react/macro";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
} from "@rakazo/ui-web";
import { useState, useTransition } from "react";

export function DirectoryEditor({
  title,
  onSubmit,
  onClose,
  children,
  deletion,
  clear,
  canSubmit = true,
  submitLabel,
}: {
  title: string;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children: React.ReactNode;
  deletion?: { label: string; onConfirm: () => Promise<void> };
  clear?: () => Promise<void>;
  canSubmit?: boolean;
  submitLabel?: string;
}) {
  const { t } = useLingui();
  const [busy, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  function run(action: () => Promise<void>) {
    if (busy) return;
    setError("");
    startTransition(async () => {
      try {
        await action();
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : t`Could not save changes.`);
      }
    });
  }

  if (deletion && confirmDelete) {
    return (
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) {
            setConfirmDelete(false);
            setError("");
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Delete {deletion.label}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                This removes the attribute and its pending corrections from the review. The original
                Excel file stays intact.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-body-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => void run(deletion.onConfirm)}
            >
              <Trans>Delete attribute</Trans>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogTitle>{title}</DialogTitle>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) void run(onSubmit);
          }}
        >
          {children}
          {error && (
            <p role="alert" className="text-body-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {deletion && (
              <Button
                variant="ghost"
                type="button"
                className="me-auto text-destructive hover:text-destructive"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setConfirmDelete(true);
                }}
              >
                <Trans>Delete attribute</Trans>
              </Button>
            )}
            {clear && (
              <Button
                variant="ghost"
                type="button"
                className="me-auto"
                disabled={busy}
                onClick={() => void run(clear)}
              >
                <Trans>Clear value</Trans>
              </Button>
            )}
            <Button variant="outline" type="button" onClick={onClose} disabled={busy}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={busy || !canSubmit}>
              {submitLabel ?? t`Save`}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
