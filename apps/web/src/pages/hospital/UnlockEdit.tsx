import { Trans } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { LockKeyholeOpen } from "lucide-react";

export function UnlockEdit({ onUnlock }: { onUnlock: () => void }) {
  return (
    <Button type="button" variant="destructive" onClick={onUnlock}>
      <LockKeyholeOpen aria-hidden="true" />
      <Trans>Unlock Edit</Trans>
    </Button>
  );
}
