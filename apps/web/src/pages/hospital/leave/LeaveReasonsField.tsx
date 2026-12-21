import { Trans, useLingui } from "@lingui/react/macro";
import {
  leaveCategoryCodes,
  leaveReasonKey,
  leaveTypeLabel,
  maxAdditionalLeaveReasons,
} from "@rakazo/contracts";
import { Button, Combobox, Field, FieldDescription, FieldLabel, Input } from "@rakazo/ui-web";
import { Check, ChevronDown, X } from "lucide-react";
import { useId, useState } from "react";

const none: string[] = [];
export function LeaveReasonsField({
  type,
  reasons = none,
  onChange,
  disabled,
}: {
  type: string;
  reasons?: string[];
  onChange: (reasons: string[]) => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const id = useId();
  const [query, setQuery] = useState("");
  const primary = leaveReasonKey(leaveTypeLabel(type));
  const labels = new Map(
    leaveCategoryCodes.map((code) => [leaveTypeLabel(code), leaveTypeLabel(code, true)]),
  );
  const choices = new Map(
    ["AIM interim", ...labels.keys(), ...reasons]
      .filter((choice) => leaveReasonKey(choice) !== primary || reasons.includes(choice))
      .map((choice) => [leaveReasonKey(choice), choice]),
  );
  const typed = query.trim();
  const typedKey = leaveReasonKey(typed);
  const custom = typedKey && typedKey !== primary && !choices.has(typedKey) ? typed : undefined;
  if (custom) choices.set(typedKey, custom);
  const limit = reasons.length >= maxAdditionalLeaveReasons;
  return (
    <Field>
      <FieldLabel htmlFor={id}>
        <Trans>Additional reasons</Trans>
      </FieldLabel>
      <Combobox.Root<string, true>
        multiple
        items={Array.from(choices.values())}
        value={reasons}
        inputValue={query}
        onInputValueChange={setQuery}
        onValueChange={(next) => {
          if (next.length <= maxAdditionalLeaveReasons) onChange(next);
          setQuery("");
        }}
        filter={(choice, input) =>
          leaveReasonKey(labels.get(choice) ?? choice).includes(leaveReasonKey(input))
        }
        disabled={disabled || limit}
        openOnInputClick
      >
        <Combobox.InputGroup className="relative min-w-0">
          <Combobox.Input
            id={id}
            render={<Input className="pe-9" />}
            maxLength={48}
            placeholder={limit ? t`Reason limit reached` : t`Select or type a reason`}
            aria-describedby={reasons.length ? `${id}-limits` : undefined}
          />
          <Combobox.Trigger
            type="button"
            className="absolute inset-y-0 end-0 grid w-9 place-items-center rounded-e-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t`Show leave reasons`}
            hidden={limit}
          >
            <ChevronDown size={16} aria-hidden="true" />
          </Combobox.Trigger>
        </Combobox.InputGroup>
        <Combobox.Portal>
          <Combobox.Positioner sideOffset={4} className="z-[60] outline-none">
            <Combobox.Popup className="w-(--anchor-width) overflow-hidden rounded-md border border-border bg-popover shadow-md">
              <Combobox.Empty className="px-3 py-2 text-body-sm text-muted-foreground empty:hidden">
                <Trans>No additional reasons match</Trans>
              </Combobox.Empty>
              <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-auto p-1 empty:hidden">
                {(value: string) => (
                  <Combobox.Item
                    key={leaveReasonKey(value)}
                    value={value}
                    className="flex cursor-default items-center justify-between gap-2 rounded px-2 py-1.5 text-body-sm outline-none data-highlighted:bg-muted"
                  >
                    {value === custom ? <Trans>Add “{value}”</Trans> : (labels.get(value) ?? value)}
                    <Combobox.ItemIndicator>
                      <Check size={14} aria-hidden="true" />
                    </Combobox.ItemIndicator>
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
      {reasons.length > 0 && (
        <>
          <ul className="flex flex-wrap gap-1.5">
            {reasons.map((reason) => (
              <li
                key={leaveReasonKey(reason)}
                className="flex items-center gap-0.5 rounded-md border border-border ps-2 text-body-sm"
              >
                <span className="break-words">{reason}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled}
                  aria-label={t`Remove reason ${reason}`}
                  onClick={() => onChange(reasons.filter((item) => item !== reason))}
                >
                  <X aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
          <FieldDescription id={`${id}-limits`}>
            <Trans>Only the leave type above counts towards the allowance.</Trans>
          </FieldDescription>
        </>
      )}
    </Field>
  );
}
