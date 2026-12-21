import { Trans, useLingui } from "@lingui/react/macro";
import { Combobox, Input } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { Check, ChevronDown, X } from "lucide-react";
import type { ComponentProps, Ref } from "react";
import { useState } from "react";
import type { DoctorChoice, DoctorFilterValue } from "./doctor-search";
import { doctorChoiceKey, doctorChoiceLabel, matchesDoctor } from "./doctor-search";

type CommonProps<T extends DoctorChoice> = Pick<
  ComponentProps<typeof Input>,
  | "id"
  | "aria-label"
  | "aria-invalid"
  | "aria-describedby"
  | "className"
  | "size"
  | "disabled"
  | "placeholder"
> & {
  doctors: readonly T[];
  getKey?: (doctor: T) => string;
  inputRef?: Ref<HTMLInputElement>;
};
const control =
  "absolute inset-y-0 grid w-8 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

export function DoctorCombobox<T extends DoctorChoice>({
  doctors,
  getKey = doctorChoiceKey,
  value,
  onValueChange,
  text,
  className,
  inputRef,
  size,
  required,
  disabled,
  placeholder,
  ...inputProps
}: CommonProps<T> & {
  value: T | null;
  onValueChange: (value: T | null) => void;
  text?: { value: string; onChange: (text: string) => void; showAll?: boolean };
  required?: boolean;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState("");
  const inputValue = text?.value ?? (value ? doctorChoiceLabel(value) : draft);
  const clearable = !disabled && !!inputValue;
  return (
    <Combobox.Root<T>
      items={doctors}
      value={value}
      inputValue={inputValue}
      onInputValueChange={(next, { reason }) => {
        if (reason !== "input-change") return;
        if (text) text.onChange(next);
        else {
          setDraft(next);
          if (value) onValueChange(null);
        }
      }}
      onValueChange={(next, { reason }) => {
        if (reason !== "item-press" && reason !== "clear-press") return;
        setDraft("");
        onValueChange(next);
      }}
      openOnInputClick
      itemToStringLabel={doctorChoiceLabel}
      itemToStringValue={getKey}
      isItemEqualToValue={(left, right) => getKey(left) === getKey(right)}
      filter={text?.showAll ? null : matchesDoctor}
      disabled={disabled}
      required={required}
    >
      <Combobox.InputGroup className={cn("relative min-w-0", className)}>
        <Combobox.Input
          {...inputProps}
          ref={inputRef}
          render={<Input size={size} className={clearable ? "pe-16" : "pe-8"} />}
          maxLength={160}
          autoComplete="off"
          placeholder={placeholder ?? t`Name or Corp ID`}
        />
        {clearable && (
          <Combobox.Clear
            keepMounted
            type="button"
            tabIndex={0}
            aria-label={t`Clear doctor`}
            className={cn(control, "end-8")}
          >
            <X size={15} aria-hidden="true" />
          </Combobox.Clear>
        )}
        {!disabled && (
          <Combobox.Trigger
            type="button"
            className={cn(control, "end-0")}
            aria-label={t`Show doctor choices`}
          >
            <ChevronDown size={16} aria-hidden="true" />
          </Combobox.Trigger>
        )}
      </Combobox.InputGroup>
      <Combobox.Portal>
        <Combobox.Positioner side="bottom" sideOffset={4} className="z-[60] outline-none">
          <Combobox.Popup className="w-(--anchor-width) min-w-48 max-w-(--available-width) overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md">
            <Combobox.Empty className="px-3 py-2 text-body-sm text-muted-foreground empty:hidden">
              <Trans>No matching doctors</Trans>
            </Combobox.Empty>
            <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-auto p-1 empty:hidden">
              {(doctor: T) => (
                <Combobox.Item
                  key={getKey(doctor)}
                  value={doctor}
                  aria-label={doctorChoiceLabel(doctor)}
                  className="flex cursor-default items-center gap-2 rounded px-2 py-1.5 text-body-sm outline-none data-highlighted:bg-muted"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block break-words">{doctor.name || doctor.corpId}</span>
                    {doctor.name && doctor.name !== doctor.corpId && (
                      <span className="block break-words text-caption text-muted-foreground">
                        {doctor.corpId}
                      </span>
                    )}
                  </span>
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
  );
}

export function DoctorFilter<T extends DoctorChoice>({
  value,
  onChange,
  doctors,
  getKey = doctorChoiceKey,
  ...props
}: CommonProps<T> & {
  value: DoctorFilterValue;
  onChange: (value: DoctorFilterValue) => void;
}) {
  return (
    <DoctorCombobox
      {...props}
      doctors={doctors}
      getKey={getKey}
      value={doctors.find((doctor) => getKey(doctor) === value.key) ?? null}
      text={{ value: value.query, onChange: (query) => onChange({ query }) }}
      onValueChange={(doctor) =>
        onChange(doctor ? { query: doctorChoiceLabel(doctor), key: getKey(doctor) } : { query: "" })
      }
    />
  );
}
