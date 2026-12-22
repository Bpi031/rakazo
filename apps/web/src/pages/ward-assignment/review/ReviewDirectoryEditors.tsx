import { Trans, useLingui } from "@lingui/react/macro";
import {
  Combobox,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Textarea,
} from "@rakazo/ui-web";
import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { normalizeAssignmentName } from "../assignment-label";
import { normalizeCorpId } from "../model";
import { DirectoryEditor } from "./DirectoryEditor";
import type { ReviewAttribute, ReviewAttributeType, ReviewDoctor } from "./review-types";
import { isPlannedLeave, plannedLeaveAttribute } from "./review-types";
import { comparableReviewValue } from "./review-values";

export function matchesDoctor({ name, corpId }: ReviewDoctor, query: string) {
  const text = normalizeAssignmentName(`${name} ${corpId}`);
  return normalizeAssignmentName(query)
    .split(" ")
    .every((term) => text.includes(term));
}

export function DoctorEditor({
  doctor,
  doctors,
  keyLabel,
  onSave,
  onClose,
}: {
  doctor?: ReviewDoctor;
  doctors: readonly ReviewDoctor[];
  keyLabel: string;
  onSave: (doctor: ReviewDoctor, original?: ReviewDoctor) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [selected, setSelected] = useState(doctor);
  const [query, setQuery] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [corpIdDraft, setCorpIdDraft] = useState<{ original?: string; value: string }>();
  const [name, setName] = useState(doctor?.name ?? "");
  const finding = !selected;
  const typedName = query.trim();
  const normalizedName = normalizeAssignmentName(typedName);
  const normalizedId = normalizeCorpId(typedName);
  const exact =
    finding && typedName
      ? doctors.filter(
          ({ name, corpId }) =>
            normalizeAssignmentName(name) === normalizedName ||
            normalizeCorpId(corpId) === normalizedId,
        )
      : [];
  const original = selected ?? (exact.length === 1 ? exact[0] : undefined);
  const creating = finding && !!typedName && !exact.length;
  const showChoices =
    !original && (!typedName || doctors.some((item) => matchesDoctor(item, query)));
  const corpId =
    corpIdDraft && corpIdDraft.original === original?.corpId
      ? corpIdDraft.value
      : (original?.corpId ?? "");

  return (
    <DirectoryEditor
      title={t`Edit doctor`}
      onClose={onClose}
      submitLabel={creating ? t`Create a new doctor` : t`Save changes`}
      canSubmit={(!!original || creating) && validDoctorId(normalizeCorpId(corpId))}
      onSubmit={async () => {
        const key = normalizeCorpId(corpId);
        const editedName = (finding ? (original?.name ?? typedName) : name).trim();
        if (!validDoctorId(key) || !editedName)
          throw new Error(t`Enter a valid ${keyLabel} and name.`);
        await onSave({ corpId: key, name: editedName }, original);
      }}
    >
      <FieldGroup>
        {finding ? (
          <Field>
            <FieldLabel htmlFor={`${id}-doctor`}>
              <Trans>Name or {keyLabel}</Trans>
            </FieldLabel>
            <Combobox.Root<ReviewDoctor>
              items={doctors}
              inputValue={query}
              onInputValueChange={(next, { reason }) => {
                if (reason !== "input-change") return;
                setQuery(next);
                setCorpIdDraft(undefined);
              }}
              value={null}
              onValueChange={(matched) => {
                if (!matched) return;
                setSelected(matched);
                setName(matched.name);
              }}
              open={pickerOpen && showChoices}
              onOpenChange={setPickerOpen}
              openOnInputClick
              itemToStringLabel={(item) => item.name}
              itemToStringValue={(item) => item.corpId}
              filter={matchesDoctor}
            >
              <div className="relative">
                <Combobox.Input
                  id={`${id}-doctor`}
                  render={<Input className={showChoices ? "pe-9" : undefined} />}
                  maxLength={160}
                  autoComplete="off"
                  placeholder={t`Search doctors`}
                />
                {showChoices && (
                  <Combobox.Trigger
                    className="absolute inset-y-0 end-0 grid w-9 place-items-center rounded-e-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={t`Show doctor choices`}
                  >
                    <ChevronDown aria-hidden="true" size={16} />
                  </Combobox.Trigger>
                )}
              </div>
              <Combobox.Portal>
                <Combobox.Positioner side="bottom" sideOffset={4} className="z-[60] outline-none">
                  <Combobox.Popup className="w-(--anchor-width) min-w-48 overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md">
                    <Combobox.Empty className="px-3 py-2 text-body-sm text-muted-foreground empty:hidden">
                      <Trans>No matching doctors</Trans>
                    </Combobox.Empty>
                    <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-auto p-1 empty:hidden">
                      {(item: ReviewDoctor) => (
                        <Combobox.Item
                          key={item.corpId}
                          value={item}
                          className="flex cursor-default items-center gap-2 rounded px-2 py-1.5 text-body-sm outline-none data-highlighted:bg-muted"
                        >
                          <span className="min-w-0 flex-1 truncate">{item.name}</span>
                          <span className="shrink-0 text-caption text-muted-foreground">
                            {item.corpId}
                          </span>
                        </Combobox.Item>
                      )}
                    </Combobox.List>
                  </Combobox.Popup>
                </Combobox.Positioner>
              </Combobox.Portal>
            </Combobox.Root>
            {exact.length > 1 && (
              <FieldDescription>
                <Trans>Choose the doctor by {keyLabel}.</Trans>
              </FieldDescription>
            )}
          </Field>
        ) : (
          <Field>
            <FieldLabel htmlFor={`${id}-name`}>
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              id={`${id}-name`}
              required
              maxLength={160}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        )}
        {(original || creating) && (
          <Field>
            <FieldLabel htmlFor={`${id}-key`}>{keyLabel}</FieldLabel>
            <Input
              id={`${id}-key`}
              required
              maxLength={64}
              value={corpId}
              onChange={(event) =>
                setCorpIdDraft({ original: original?.corpId, value: event.target.value })
              }
            />
          </Field>
        )}
      </FieldGroup>
    </DirectoryEditor>
  );
}

function validDoctorId(id: string) {
  return /^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(id);
}

export function CorpIdCell({
  doctor,
  label,
  revision,
  disabled,
  onSave,
}: {
  doctor: ReviewDoctor;
  label: string;
  revision: number;
  disabled: boolean;
  onSave: (corpId: string, revision: number) => Promise<void>;
}) {
  const { t } = useLingui();
  const errorId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(doctor.corpId);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const restoreFocus = useRef(false);
  const originalRevision = useRef(revision);

  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      button.current?.focus();
    }
  }, [editing]);

  function open() {
    originalRevision.current = revision;
    setDraft(doctor.corpId);
    setError("");
    setEditing(true);
  }

  function close(focus: boolean) {
    restoreFocus.current = focus;
    setEditing(false);
  }

  async function save() {
    if (pending.current) return;
    const id = normalizeCorpId(draft);
    if (id === doctor.corpId) return close(true);
    setError("");
    if (!validDoctorId(id)) {
      setError(t`Enter a valid ${label}.`);
      return;
    }
    pending.current = true;
    try {
      await onSave(id, originalRevision.current);
      close(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t`Could not save ${label}.`);
    } finally {
      pending.current = false;
    }
  }

  return (
    <td className="max-w-40 border-s-2 border-foreground/25 px-2 py-0.5 align-top break-all text-muted-foreground tabular-nums">
      {editing ? (
        <>
          <Input
            ref={input}
            size="sm"
            maxLength={64}
            aria-label={t`${label} for ${doctor.name}`}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
            readOnly={disabled}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              if (error) setError("");
            }}
            onBlur={() => {
              if (!pending.current) close(false);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || pending.current) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void save();
              } else if (event.key === "Escape") {
                event.preventDefault();
                close(true);
              }
            }}
          />
          {error && (
            <p id={errorId} role="alert" className="text-caption leading-tight text-destructive">
              {error}
            </p>
          )}
        </>
      ) : (
        <button
          ref={button}
          type="button"
          className="block w-full rounded text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t`Edit ${label} for ${doctor.name}`}
          aria-keyshortcuts="Enter F2"
          title={t`Double-click to edit ${label}`}
          disabled={disabled}
          onDoubleClick={open}
          onClick={(event) => {
            if (event.detail === 0) open();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "F2") return;
            event.preventDefault();
            open();
          }}
        >
          {doctor.corpId}
        </button>
      )}
    </td>
  );
}

export function AttributeValueEditor({
  doctor,
  attribute,
  month,
  values,
  targetCount,
  onSave,
  onClose,
}: {
  doctor: ReviewDoctor;
  attribute: ReviewAttribute;
  month: string;
  values: readonly string[];
  targetCount: number;
  onSave: (value: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const options =
    attribute.type === "single-select"
      ? (attribute.choices ?? []).map((choice) => ({ value: choice, label: choice }))
      : attribute.type === "boolean"
        ? [
            { value: "TRUE", label: t`True` },
            { value: "FALSE", label: t`False` },
          ]
        : undefined;
  const plannedLeave = isPlannedLeave(attribute);
  const [value, setValue] = useState(() => {
    const initial = values.length === 1 ? (values[0] ?? "") : "";
    const comparable = comparableReviewValue(attribute, initial, month);
    return attribute.type === "text" ? initial : (comparable ?? "");
  });
  const numeric = attribute.type === "whole-number" || attribute.type === "decimal";
  return (
    <DirectoryEditor
      title={t`Edit ${attribute.label} for ${doctor.name}`}
      onClose={onClose}
      onSubmit={() => onSave(value)}
      canSubmit={!!value.trim()}
      clear={values.some((text) => text.trim()) ? () => onSave("") : undefined}
    >
      <Field>
        <FieldLabel htmlFor={id}>{attribute.label}</FieldLabel>
        {options ? (
          <OptionSelect id={id} options={options} value={value || null} onValueChange={setValue} />
        ) : (
          <Input
            id={id}
            value={value}
            type={
              attribute.type === "date" || attribute.type === "time"
                ? attribute.type
                : numeric
                  ? "number"
                  : "text"
            }
            step={
              attribute.type === "whole-number"
                ? 1
                : numeric || attribute.type === "time"
                  ? "any"
                  : undefined
            }
            placeholder={plannedLeave ? "2–7, 12AM, 18PM" : undefined}
            onChange={(event) => setValue(event.target.value)}
          />
        )}
        <FieldDescription>
          {targetCount === 1 ? (
            <Trans>Updates one Excel cell on export.</Trans>
          ) : targetCount > 1 ? (
            <Trans>Updates {targetCount} Excel cells on export.</Trans>
          ) : (
            <Trans>Saves to the contact list.</Trans>
          )}
        </FieldDescription>
      </Field>
    </DirectoryEditor>
  );
}

export function AttributeEditor({
  attribute,
  attributes,
  onSave,
  onDelete,
  onClose,
}: {
  attribute?: ReviewAttribute;
  attributes: readonly ReviewAttribute[];
  onSave: (attribute: ReviewAttribute, position?: number) => Promise<void>;
  onDelete: (attribute: ReviewAttribute) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [label, setLabel] = useState(attribute?.label ?? "");
  const [position, setPosition] = useState(() =>
    String(attributes.findIndex(({ id }) => id === attribute?.id)),
  );
  const [type, setType] = useState<ReviewAttributeType>(attribute?.type ?? "text");
  const [period, setPeriod] = useState<ReviewAttribute["period"]>(
    attribute?.period ?? "per-doctor",
  );
  const [choices, setChoices] = useState(attribute?.choices?.join("\n") ?? "");
  const [onWorksheet, setOnWorksheet] = useState(attribute?.onWorksheet ?? true);
  const [checkOnUpload, setCheckOnUpload] = useState(attribute?.checkOnUpload ?? true);
  const restorePlannedLeave =
    !attribute &&
    !attributes.some(isPlannedLeave) &&
    normalizeAssignmentName(label) === normalizeAssignmentName(plannedLeaveAttribute.label);
  const plannedLeave = isPlannedLeave(attribute) || restorePlannedLeave;
  const selectedType = plannedLeave ? plannedLeaveAttribute.type : type;
  const selectedPeriod = plannedLeave ? plannedLeaveAttribute.period : period;
  const types: { value: ReviewAttributeType; label: string }[] = [
    { value: "text", label: t`Text` },
    { value: "single-select", label: t`Single select` },
    { value: "whole-number", label: t`Whole number` },
    { value: "decimal", label: t`Decimal number` },
    { value: "date", label: t`Date` },
    { value: "time", label: t`Time` },
    { value: "boolean", label: t`True / false` },
  ];
  return (
    <DirectoryEditor
      title={attribute ? t`Edit attribute` : t`Add attribute`}
      onClose={onClose}
      deletion={
        attribute ? { label: attribute.label, onConfirm: () => onDelete(attribute) } : undefined
      }
      onSubmit={async () => {
        const entered = choices
          .split(/\r?\n/u)
          .map((choice) => choice.trim())
          .filter(Boolean);
        const unique = [
          ...new Map(entered.map((choice) => [normalizeAssignmentName(choice), choice])).values(),
        ];
        if (!label.trim()) throw new Error(t`Enter an attribute name.`);
        if (selectedType === "single-select" && !unique.length)
          throw new Error(t`Enter at least one choice.`);
        await onSave(
          {
            id:
              attribute?.id ??
              (restorePlannedLeave ? plannedLeaveAttribute.id : crypto.randomUUID()),
            label: label.trim(),
            period: selectedPeriod,
            type: selectedType,
            ...(selectedType === "single-select" && { choices: unique }),
            onWorksheet,
            checkOnUpload: onWorksheet && checkOnUpload,
          },
          attribute ? Number(position) : undefined,
        );
      }}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${id}-label`}>
            <Trans>Attribute name</Trans>
          </FieldLabel>
          <Input
            id={`${id}-label`}
            required
            maxLength={80}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor={`${id}-type`}>
              <Trans>Attribute type</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${id}-type`}
              options={types}
              value={selectedType}
              onValueChange={setType}
              disabled={plannedLeave}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-period`}>
              <Trans>Frequency</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${id}-period`}
              options={[
                { value: "per-doctor", label: t`Per doctor` },
                { value: "monthly", label: t`Monthly` },
              ]}
              value={selectedPeriod}
              onValueChange={setPeriod}
              disabled={plannedLeave}
            />
          </Field>
        </div>
        {selectedType === "single-select" && (
          <Field>
            <FieldLabel htmlFor={`${id}-choices`}>
              <Trans>Choices, one per line</Trans>
            </FieldLabel>
            <Textarea
              id={`${id}-choices`}
              rows={3}
              value={choices}
              onChange={(event) => setChoices(event.target.value)}
            />
          </Field>
        )}
        {attribute && (
          <Field>
            <FieldLabel htmlFor={`${id}-position`}>
              <Trans>Position</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${id}-position`}
              options={attributes.map((_, index) => ({
                value: String(index),
                label: String(index + 1),
              }))}
              value={position}
              onValueChange={setPosition}
              disabled={attributes.length < 2}
            />
            {attributes.length < 2 && (
              <FieldDescription>
                <Trans>Add a second attribute to change the order.</Trans>
              </FieldDescription>
            )}
          </Field>
        )}
        <div className="flex flex-wrap gap-4 text-body-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={onWorksheet}
              onChange={(event) => setOnWorksheet(event.target.checked)}
            />
            <Trans>Appears in Excel</Trans>
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={!onWorksheet}
              checked={onWorksheet && checkOnUpload}
              onChange={(event) => setCheckOnUpload(event.target.checked)}
            />
            <Trans>Check on upload</Trans>
          </label>
        </div>
      </FieldGroup>
    </DirectoryEditor>
  );
}
