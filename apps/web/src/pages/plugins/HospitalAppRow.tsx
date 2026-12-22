import { Trans } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { Download } from "lucide-react";
import { useState } from "react";
import { ROW_SHELL } from "../../components/integrations/plugin-marketplace";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { ConnectorIcon } from "./parts";

export function HospitalAppRow({
  name,
  installed,
  change,
  onManage,
}: {
  name: string;
  installed: boolean;
  change: (installed: boolean) => Promise<void>;
  onManage?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const apply = useManagedOperation();

  return (
    <div data-testid="tko-app" className="min-w-0 self-start">
      <div className={ROW_SHELL}>
        <ConnectorIcon name={name} />
        <span className="min-w-0 flex-1 break-words text-body-lg font-medium">{name}</span>
        {installed && onManage ? (
          <Button size="sm" variant="secondary" onClick={onManage}>
            <Trans>Manage</Trans>
          </Button>
        ) : installed && !confirming ? (
          <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
            <Trans>Uninstall</Trans>
          </Button>
        ) : !installed ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={apply.pending}
            onClick={() => apply.run(() => change(true))}
          >
            <Download aria-hidden />
            <Trans>Install</Trans>
          </Button>
        ) : null}
      </div>
      {confirming ? (
        <div className="space-y-2 px-2.5 pb-2">
          <p className="text-label text-muted-foreground">
            <Trans>
              Hospital shortcuts and doctor links will stop working in this space. Records will be
              kept.
            </Trans>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={apply.pending}
              variant="ghost"
              onClick={() => setConfirming(false)}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              size="sm"
              disabled={apply.pending}
              onClick={() => apply.run(() => change(false))}
            >
              <Trans>Confirm uninstall</Trans>
            </Button>
          </div>
        </div>
      ) : null}
      {apply.error ? (
        <p role="alert" className="px-2.5 text-label text-muted-foreground">
          <Trans>Could not update the TKO app. Try again.</Trans>
        </p>
      ) : null}
    </div>
  );
}
