import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerMode } from "@rakazo/contracts";
import { RadioGroup, RadioGroupItem } from "@rakazo/ui-web";
import { Monitor, Users } from "lucide-react";

export function ComputerModePicker({
  value,
  onChange,
  disabled,
}: {
  value: ComputerMode;
  onChange: (value: ComputerMode) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  return (
    <RadioGroup
      aria-label={t`Computer mode`}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === "dedicated" || next === "team") onChange(next);
      }}
      className="grid grid-cols-2 gap-2"
    >
      {/* biome-ignore lint/a11y/noLabelWithoutControl: RadioGroupItem is the wrapped control. */}
      <label className="flex min-h-11 flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-body-sm">
        <RadioGroupItem value="dedicated" />
        <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <Trans>Dedicated</Trans>
      </label>
      {/* biome-ignore lint/a11y/noLabelWithoutControl: RadioGroupItem is the wrapped control. */}
      <label className="flex min-h-11 flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-body-sm">
        <RadioGroupItem value="team" />
        <Users className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <Trans>Team</Trans>
      </label>
    </RadioGroup>
  );
}
