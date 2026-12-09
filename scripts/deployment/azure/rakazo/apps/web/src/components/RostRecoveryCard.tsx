import { CircleHelp, RefreshCw } from "lucide-react";
import { Button } from "@rakazo/ui-web";
import { useId, useRef, useState } from "react";

const labels: Record<string, string> = {
  queued: "Queued",
  checking: "Checking a trial",
  searching: "Searching for a feasible roster",
  draining: "Finishing the previous check",
  checked_feasible: "Checked feasible",
  scope_proved_infeasible: "No feasible roster in the tested scope",
  scope_unresolved: "No verified result",
  budget_exhausted: "Search time exhausted",
  technical_failure: "Technical failure",
  input_drift: "Inputs changed",
  cancelled: "Cancelled",
  recovery_required: "Worker recovery required",
  untested: "Not tested",
  original_proven_infeasible: "Proved infeasible",
  original_checked_feasible: "Checked feasible",
  indeterminate: "Unresolved",
};

export type RecoveryChoice = { revision: number; option: string; key: string; action: "choose" };
export type RecoverySnapshot = {
  phase: string;
  revision: number;
  can_choose: boolean;
  selection: string | null;
  options: { id: string; title: string; detail: string; status: string }[];
};

export function RostRecoveryCard({ snapshot, mayDecide, onChoice, onRefresh }: {
  snapshot: RecoverySnapshot;
  mayDecide: boolean;
  onChoice: (command: RecoveryChoice) => Promise<void>;
  onRefresh: () => void;
}) {
  const title = useId();
  const pending = useRef<RecoveryChoice | null>(null);
  const sending = useRef(false);
  const [submittedRevision, setSubmittedRevision] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function choose(option: string) {
    if (sending.current || !snapshot.can_choose || !mayDecide || submittedRevision === snapshot.revision) return;
    if (pending.current?.revision !== snapshot.revision || pending.current.option !== option) {
      pending.current = { revision: snapshot.revision, option, key: crypto.randomUUID(), action: "choose" };
    }
    sending.current = true;
    setBusy(true);
    setError(false);
    try {
      await onChoice(pending.current);
      setSubmittedRevision(snapshot.revision);
    } catch {
      setError(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={title} className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 id={title} className="flex items-center gap-2 text-sm font-medium">
            <CircleHelp className="size-4 shrink-0" aria-hidden="true" />
            Roster recovery
          </h3>
          <p className="text-sm text-muted-foreground" role="status">{labels[snapshot.phase] ?? "Status unavailable"}</p>
        </div>
        <Button variant="ghost" size="icon" title="Refresh recovery" aria-label="Refresh recovery" onClick={onRefresh}>
          <RefreshCw className="size-4" aria-hidden="true" />
        </Button>
      </header>
      {snapshot.options.length > 0 && (
        <ul className="space-y-2">
          {snapshot.options.map(option => (
            <li key={option.id} className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-t border-border pt-2">
              <div className="min-w-0 flex-1 break-words text-sm">
                <div className="font-medium">{option.title}</div>
                <div className="text-muted-foreground">{option.detail}</div>
                <div className="text-xs text-muted-foreground">{labels[option.status] ?? "Status unavailable"}</div>
              </div>
              {mayDecide && snapshot.can_choose && (
                <Button variant="outline"
                  disabled={busy || submittedRevision === snapshot.revision || snapshot.selection === option.id}
                  aria-label={`Investigate ${option.title}`} onClick={() => void choose(option.id)}>
                  {snapshot.selection === option.id ? "Selected" : "Investigate"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="text-sm text-destructive">Choice not confirmed. Refresh and check the current options.</p>}
    </section>
  );
}
