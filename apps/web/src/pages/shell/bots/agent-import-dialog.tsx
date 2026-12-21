import { Trans } from "@lingui/react/macro";
import type { Bot, ComputerMode } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Dialog,
  DialogContent,
  DialogTitle,
} from "@rakazo/ui-web";
import { useRef, useState } from "react";
import { AgentImportForm } from "./agent-import";

/** The import in its own dialog: it makes a new bot, so it belongs to no open bot's panel. */
export function AgentImportDialog({
  onClose,
  defaultComputerMode,
  onCreated,
}: {
  onClose: () => void;
  defaultComputerMode?: ComputerMode;
  onCreated: (bot: Bot) => void;
}) {
  const creating = useRef(false);
  const input = useRef({ reading: false, hasDraft: false });
  const [discard, setDiscard] = useState(false);
  function requestClose(explicit = false) {
    if (creating.current || (input.current.reading && !explicit)) return;
    if (input.current.hasDraft) setDiscard(true);
    else onClose();
  }
  return (
    <Dialog
      open
      onOpenChange={(next, details) => {
        if (next) return;
        if (creating.current || input.current.reading || input.current.hasDraft) details.cancel();
        requestClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        size="md"
        className="bg-card"
        data-testid="agent-import-dialog"
      >
        <DialogTitle className="sr-only">
          <Trans>Import an agent</Trans>
        </DialogTitle>
        <AgentImportForm
          defaultComputerMode={defaultComputerMode}
          onClose={() => requestClose(true)}
          onCreated={onCreated}
          onDismissStatus={(status) => {
            input.current = status;
          }}
          onCreatingChange={(next) => {
            creating.current = next;
          }}
        />
      </DialogContent>
      {discard && (
        <AlertDialog open onOpenChange={(open) => !open && setDiscard(false)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <Trans>Discard this import draft?</Trans>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <Trans>Your pasted text or selected files will not be kept.</Trans>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>
                <Trans>Keep editing</Trans>
              </AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onClose}>
                <Trans>Discard import</Trans>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </Dialog>
  );
}
