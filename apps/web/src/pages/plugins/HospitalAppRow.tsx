import { Trans } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { ClipboardList, Download } from "lucide-react";
import { useState } from "react";
import { useManagedOperation } from "../../lib/query/use-managed-operation";

export function HospitalAppRow({
  installed,
  change,
}: {
  installed: boolean;
  change: (installed: boolean) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const apply = useManagedOperation();

  return (
    <section className="space-y-2 border-b border-border px-8 py-3">
      {!installed ? (
        <h3 className="text-label text-muted-foreground">
          <Trans>Install apps</Trans>
        </h3>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ClipboardList aria-hidden className="size-4 shrink-0" />
          <span>
            <Trans>Hospital Workflows</Trans>
          </span>
        </div>
        {installed && !confirming ? (
          <Button variant="ghost" onClick={() => setConfirming(true)}>
            <Trans>Uninstall</Trans>
          </Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            {confirming ? (
              <Button disabled={apply.pending} variant="ghost" onClick={() => setConfirming(false)}>
                <Trans>Cancel</Trans>
              </Button>
            ) : null}
            <Button disabled={apply.pending} onClick={() => apply.run(() => change(!installed))}>
              {!installed ? <Download aria-hidden /> : null}
              {installed ? <Trans>Confirm uninstall</Trans> : <Trans>Install</Trans>}
            </Button>
          </div>
        )}
      </div>
      {confirming ? (
        <p className="text-label text-muted-foreground">
          <Trans>
            Hospital shortcuts and doctor links will stop working in this space. Records will be
            kept.
          </Trans>
        </p>
      ) : null}
      {apply.error ? (
        <p role="alert" className="text-label text-muted-foreground">
          <Trans>Could not update Hospital Workflows. Try again.</Trans>
        </p>
      ) : null}
    </section>
  );
}
