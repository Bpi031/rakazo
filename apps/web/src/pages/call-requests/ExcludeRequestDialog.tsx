import { Trans, useLingui } from "@lingui/react/macro";
import type { CallRequestRemovalInput, CallRequestRow } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { submissionTime } from "./submission-time";
export type RequestRemovalDecision = CallRequestRemovalInput & {
  row: CallRequestRow;
  position: number;
  submittedTimes: string[];
  month: string;
  spaceId: string;
};
export function ExcludeRequestDialog({
  decision,
  busy,
  close,
  confirm,
  renderKind,
}: {
  decision: RequestRemovalDecision | null;
  busy: boolean;
  close: () => void;
  confirm: (decision: RequestRemovalDecision) => void;
  renderKind: (kind: CallRequestRow["kind"]) => ReactNode;
}) {
  const { i18n } = useLingui();
  const time = submissionTime(
    (decision?.submittedTimes ?? []).map((submittedAt) => ({ submittedAt })),
    i18n.locale,
  );
  const remaining = (decision?.expectedGroupIds.length ?? 1) - 1;
  return (
    <AlertDialog
      open={!!decision}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>
          <Trans>Exclude from month table?</Trans>
        </AlertDialogTitle>
        <AlertDialogDescription>
          {decision && (
            <>
              {decision.row.name} {decision.row.corpId && <>({decision.row.corpId})</>} /{" "}
              {decision.row.date} / {renderKind(decision.row.kind)}
            </>
          )}
        </AlertDialogDescription>
        {decision && (
          <div className="space-y-2 text-sm">
            {decision.expectedGroupIds.length > 1 && (
              <p>
                <Trans>
                  Submission {decision.position} of {decision.expectedGroupIds.length}
                </Trans>
              </p>
            )}
            <p>
              <Trans>Submitted</Trans>{" "}
              <time dateTime={decision.row.submittedAt} title={decision.row.submittedAt}>
                {time.format(new Date(decision.row.submittedAt))}
              </time>
            </p>
            <p>
              {remaining === 1 ? (
                <Trans>1 request will remain in this group.</Trans>
              ) : (
                <Trans>{remaining} requests will remain in this group.</Trans>
              )}
            </p>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              if (decision) confirm(decision);
            }}
          >
            <Trans>Exclude from month table</Trans>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
