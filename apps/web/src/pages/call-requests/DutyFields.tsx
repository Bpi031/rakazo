import { Trans, useLingui } from "@lingui/react/macro";
import type { CallRequestKind, CallRequestRow } from "@rakazo/contracts";
import { Field, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";

export function RequestKind({ kind }: { kind: CallRequestRow["kind"] }) {
  switch (kind) {
    case "no_duty":
      return <Trans>No duty</Trans>;
    case "no_call":
      return <Trans>No call</Trans>;
    case "no_round":
      return <Trans>No round</Trans>;
    case "prefer_call":
      return <Trans>Prefer call</Trans>;
    case "prefer_round":
      return <Trans>Prefer round</Trans>;
    case "other":
      return <Trans>Other</Trans>;
  }
}

export function DutyFields({
  date,
  setDate,
  kind,
  setKind,
  disabled,
}: {
  date: string;
  setDate: (value: string) => void;
  kind: CallRequestKind | "";
  setKind: (value: CallRequestKind | "") => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  return (
    <>
      <Field>
        <FieldLabel htmlFor="call-date">
          <Trans>Target date</Trans>
        </FieldLabel>
        <Input
          id="call-date"
          type="date"
          required
          min="1900-01-01"
          max="2199-12-31"
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="call-kind">
          <Trans>Request category</Trans>
        </FieldLabel>
        <OptionSelect
          id="call-kind"
          disabled={disabled}
          required
          value={kind}
          onValueChange={setKind}
          options={[
            { value: "", label: t`Choose a category`, disabled: true },
            { value: "no_duty", label: t`No duty` },
            { value: "no_call", label: t`No call` },
            { value: "no_round", label: t`No round` },
            { value: "prefer_call", label: t`Prefer call` },
            { value: "prefer_round", label: t`Prefer round` },
          ]}
        />
      </Field>
    </>
  );
}
