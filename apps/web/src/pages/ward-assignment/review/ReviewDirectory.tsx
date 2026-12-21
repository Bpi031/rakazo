import { Trans, useLingui } from "@lingui/react/macro";
import { Button, buttonVariants, Input } from "@rakazo/ui-web";
import {
  ArrowLeft,
  Download,
  FileInput,
  GripVertical,
  Pencil,
  Plus,
  Search,
  Undo2,
} from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { normalizeAssignmentName } from "../assignment-label";
import { normalizeCorpId } from "../model";
import type { WardReviewDirectory } from "../ward-store";
import { parseDoctorContactWorkbook } from "../workbook";
import {
  AttributeEditor,
  AttributeValueEditor,
  CorpIdCell,
  DoctorEditor,
  matchesDoctor,
} from "./ReviewDirectoryEditors";
import type { ReviewAttribute, ReviewDoctor } from "./review-types";

type Editor =
  | { kind: "doctor"; doctor?: ReviewDoctor }
  | { kind: "attribute"; attribute?: ReviewAttribute }
  | { kind: "value"; doctor: ReviewDoctor; attribute: ReviewAttribute };

function mergeDoctors(before: ReviewDoctor[], incoming: readonly ReviewDoctor[]) {
  const doctors = new Map(before.map((doctor) => [doctor.corpId, doctor]));
  for (const { corpId, name } of incoming) doctors.set(corpId, { corpId, name });
  return [...doctors.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function moveAttribute(attributes: ReviewAttribute[], from: string, to: number) {
  const index = attributes.findIndex(({ id }) => id === from);
  const attribute = attributes[index];
  if (!attribute || index === to || to < 0 || to >= attributes.length) return attributes;
  const reordered = [...attributes];
  reordered.splice(index, 1);
  reordered.splice(to, 0, attribute);
  return reordered;
}

export function ReviewDirectory({
  directory,
  approved,
  showOfficialDirectory,
  back,
  month,
  onMonthChange,
  hasWorkbook,
  values,
  workbookTargets,
  canUndo,
  saving,
  onSave,
  onSaveValue,
  onUndo,
}: {
  directory: WardReviewDirectory;
  approved?: ReadonlyMap<string, string>;
  showOfficialDirectory: boolean;
  back: string;
  month: string;
  onMonthChange: (month: string) => void;
  hasWorkbook: boolean;
  values: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  workbookTargets: ReadonlyMap<string, ReadonlyMap<string, number>>;
  canUndo: boolean;
  saving: boolean;
  onSave: (next: WardReviewDirectory, rename?: { from: string; to: string }) => Promise<void>;
  onSaveValue: (corpId: string, attributeId: string, value: string) => Promise<void>;
  onUndo: () => Promise<void>;
}) {
  const { t } = useLingui();
  const picker = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<Editor & { revision: number }>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [draggedAttribute, setDraggedAttribute] = useState<string>();
  const [dropTarget, setDropTarget] = useState<string>();
  const busy = saving || importing || reordering;
  const canReorder = !approved && directory.attributes.length > 1 && !busy && !editor;
  const key = directory.primaryKey;
  const searchLabel = t`Search by name or ${key.label}`;
  const doctors = [...directory.doctors].sort(
    (a, b) => a.name.localeCompare(b.name) || a[key.field].localeCompare(b[key.field]),
  );
  const matched = doctors.filter((doctor) => matchesDoctor(doctor, search));

  function openEditor(editor: Editor) {
    setEditor({ ...editor, revision: directory.revision });
  }

  function requireRevision(revision: number) {
    if (revision !== directory.revision)
      throw new Error(
        t`The contact list changed in another browser. Open the editor again before saving.`,
      );
  }

  async function importContacts(file: File) {
    setError("");
    setMessage("");
    setImporting(true);
    try {
      const incoming = parseDoctorContactWorkbook(
        new Uint8Array(await file.arrayBuffer()),
        key.label,
      );
      await onSave({ ...directory, doctors: mergeDoctors(directory.doctors, incoming) });
      setMessage(t`Saved ${incoming.length} doctor records.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t`Could not import doctors.`);
    } finally {
      setImporting(false);
    }
  }

  async function saveDoctor(doctor: ReviewDoctor, original?: ReviewDoctor) {
    if (
      directory.doctors.some(
        ({ corpId }) => normalizeCorpId(corpId) === doctor.corpId && corpId !== original?.corpId,
      )
    )
      throw new Error(t`This ${key.label} is already assigned to a doctor.`);
    if (!original || doctor.corpId !== original.corpId || doctor.name !== original.name) {
      const rename =
        original && original.corpId !== doctor.corpId
          ? { from: original.corpId, to: doctor.corpId }
          : undefined;
      const retained = directory.doctors.filter(({ corpId }) => corpId !== original?.corpId);
      await onSave({ ...directory, doctors: mergeDoctors(retained, [doctor]) }, rename);
      setMessage(t`Doctor saved.`);
    }
    setEditor(undefined);
  }

  async function undo() {
    setMessage("");
    setError("");
    try {
      await onUndo();
      setMessage(t`Last change undone.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t`Could not undo the last change.`);
    }
  }

  async function saveAttribute(attribute: ReviewAttribute, position?: number) {
    if (
      directory.attributes.some(
        ({ id, label }) =>
          id !== attribute.id &&
          normalizeAssignmentName(label) === normalizeAssignmentName(attribute.label),
      )
    )
      throw new Error(t`An attribute with this name already exists.`);
    const attributes = directory.attributes.some(({ id }) => id === attribute.id)
      ? directory.attributes.map((existing) =>
          existing.id === attribute.id ? attribute : existing,
        )
      : [...directory.attributes, attribute];
    await onSave({
      ...directory,
      attributes:
        position === undefined ? attributes : moveAttribute(attributes, attribute.id, position),
    });
    setEditor(undefined);
    setMessage(t`Attribute saved.`);
  }

  async function deleteAttribute(attribute: ReviewAttribute) {
    await onSave({
      ...directory,
      attributes: directory.attributes.filter(({ id }) => id !== attribute.id),
    });
    setEditor(undefined);
    setMessage(t`Attribute deleted.`);
  }

  function clearDrag() {
    setDraggedAttribute(undefined);
    setDropTarget(undefined);
  }

  async function reorderAttribute(from: string, to: number) {
    const attributes = moveAttribute(directory.attributes, from, to);
    if (!canReorder || attributes === directory.attributes) return;
    setReordering(true);
    setError("");
    setMessage("");
    try {
      await onSave({ ...directory, attributes });
      setMessage(t`Attribute order saved.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t`Could not save attribute order.`);
    } finally {
      setReordering(false);
    }
  }

  return (
    <main className="h-full overflow-auto bg-background">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5 sm:px-7">
        <header className="flex flex-wrap items-center gap-2">
          <Link
            className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
            aria-label={t`Back to Ward Assignment`}
            to={back}
          >
            <ArrowLeft aria-hidden="true" />
          </Link>
          <h1 className="me-auto text-heading2 font-semibold">
            <Trans>Doctor Contact List</Trans>
          </h1>
          {showOfficialDirectory && (
            <Link
              className={buttonVariants({ variant: "outline", size: "sm" })}
              to={`/app/doctor-directory?month=${month}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Trans>Shared doctor directory</Trans>
            </Link>
          )}
          {!approved && (
            <>
              <input
                ref={picker}
                type="file"
                hidden
                accept=".xlsx"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void importContacts(file);
                }}
              />
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => picker.current?.click()}
              >
                <FileInput aria-hidden="true" data-icon="inline-start" />
                <Trans>Import contact list</Trans>
              </Button>
              <a
                className={buttonVariants({ variant: "outline", size: "sm" })}
                href="/ward-assignment/doctor-roster-template.xlsx"
                download
              >
                <Download aria-hidden="true" data-icon="inline-start" />
                <Trans>Download Excel template</Trans>
              </a>
              <Button size="sm" disabled={busy} onClick={() => openEditor({ kind: "doctor" })}>
                <Pencil aria-hidden="true" data-icon="inline-start" />
                <Trans>Edit doctor</Trans>
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" disabled={!canUndo || busy} onClick={() => void undo()}>
            <Undo2 aria-hidden="true" data-icon="inline-start" />
            <Trans>Undo</Trans>
          </Button>
        </header>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label
            htmlFor="ward-contact-month"
            className="flex items-center gap-2 text-body-sm text-muted-foreground"
          >
            <Trans>Month</Trans>
            <Input
              id="ward-contact-month"
              type="month"
              size="sm"
              className="w-36"
              value={month}
              onChange={(event) => onMonthChange(event.target.value)}
            />
          </label>
          {month && !hasWorkbook && (
            <span className="text-caption text-muted-foreground">
              <Trans>No Ward Assignment uploaded for this month.</Trans>
            </span>
          )}
        </div>
        <div className="relative">
          <Search
            aria-hidden="true"
            size={16}
            className="pointer-events-none absolute top-1/2 start-3 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            className="ps-9"
            value={search}
            aria-label={searchLabel}
            placeholder={searchLabel}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {error && (
          <p role="alert" className="text-body-sm text-destructive">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="text-body-sm text-muted-foreground">
            {message}
          </p>
        )}
        <div className="max-w-full self-start overflow-x-auto rounded-lg border border-border">
          <table
            className="w-max border-collapse text-start text-body-sm leading-snug"
            aria-label={t`Doctors`}
          >
            <thead className="border-b border-border bg-muted/45">
              <tr>
                <th scope="col" className="px-2 py-1 text-start font-medium whitespace-nowrap">
                  <Trans>Name</Trans>
                </th>
                <th
                  scope="col"
                  className="border-s-2 border-foreground/25 px-2 py-1 text-start font-medium whitespace-nowrap"
                >
                  {key.label}
                </th>
                {directory.attributes.map((attribute, index) => (
                  <th
                    scope="col"
                    key={attribute.id}
                    data-drop-target={dropTarget === attribute.id || undefined}
                    className="max-w-56 border-s-2 border-foreground/25 px-2 py-1 text-start font-medium data-drop-target:bg-accent"
                    draggable={canReorder}
                    onDragStart={(event) => {
                      if (!canReorder) return;
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", attribute.id);
                      setDraggedAttribute(attribute.id);
                    }}
                    onDragEnd={clearDrag}
                    onDragOver={(event) => {
                      if (!draggedAttribute || draggedAttribute === attribute.id) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      setDropTarget(attribute.id);
                    }}
                    onDragLeave={(event) => {
                      if (
                        event.relatedTarget instanceof Node &&
                        event.currentTarget.contains(event.relatedTarget)
                      )
                        return;
                      setDropTarget((current) => (current === attribute.id ? undefined : current));
                    }}
                    onDrop={(event) => {
                      if (!draggedAttribute) return;
                      event.preventDefault();
                      clearDrag();
                      void reorderAttribute(draggedAttribute, index);
                    }}
                  >
                    {approved ? (
                      attribute.label
                    ) : (
                      <button
                        type="button"
                        className="max-w-52 truncate align-middle rounded py-0.5 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={t`Edit ${attribute.label} attribute`}
                        disabled={busy}
                        onClick={() => openEditor({ kind: "attribute", attribute })}
                      >
                        {attribute.label}
                      </button>
                    )}
                    {directory.attributes.length > 1 && (
                      <GripVertical
                        aria-hidden="true"
                        size={14}
                        className="ms-1 inline cursor-grab align-middle text-muted-foreground"
                      />
                    )}
                  </th>
                ))}
                <td className="px-0.5 py-0.5 text-end">
                  {!approved && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Add attribute`}
                      disabled={busy}
                      onClick={() => openEditor({ kind: "attribute" })}
                    >
                      <Plus aria-hidden="true" />
                    </Button>
                  )}
                </td>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {matched.map((doctor) => {
                const id = doctor[key.field];
                const attributes = values.get(id);
                return (
                  <tr key={id} className="hover:bg-muted/35">
                    <th
                      scope="row"
                      className="max-w-52 px-2 py-0.5 text-start align-top font-medium"
                    >
                      {approved ? (
                        doctor.name
                      ) : (
                        <button
                          type="button"
                          className="rounded text-start break-words hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                          disabled={busy}
                          onClick={() => openEditor({ kind: "doctor", doctor })}
                        >
                          {doctor.name}
                        </button>
                      )}
                    </th>
                    {approved ? (
                      <td className="border-s-2 border-foreground/25 px-2 py-0.5 align-top">
                        {id}
                      </td>
                    ) : (
                      <CorpIdCell
                        doctor={doctor}
                        label={key.label}
                        revision={directory.revision}
                        disabled={busy}
                        onSave={(corpId, revision) => {
                          requireRevision(revision);
                          return saveDoctor({ ...doctor, corpId }, doctor);
                        }}
                      />
                    )}
                    {directory.attributes.map((attribute) => {
                      const official = approved?.get(id);
                      const texts =
                        official !== undefined
                          ? [official || t`No approved leave`]
                          : attributes?.get(attribute.id);
                      const enabled = approved
                        ? official === undefined && !!workbookTargets.get(id)?.get(attribute.id)
                        : attribute.period !== "monthly" || (!!month && hasWorkbook);
                      const content = texts?.map((text) => (
                        <span className="block" key={text}>
                          {text}
                        </span>
                      ));
                      return (
                        <td
                          key={attribute.id}
                          className="max-w-56 border-s-2 border-foreground/25 p-0 align-top break-words whitespace-pre-wrap"
                        >
                          {enabled ? (
                            <button
                              type="button"
                              className="block min-w-10 w-full rounded px-2 py-0.5 text-start empty:py-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              aria-label={t`Edit ${attribute.label} for ${doctor.name}`}
                              disabled={busy}
                              onClick={() => openEditor({ kind: "value", attribute, doctor })}
                            >
                              {content}
                            </button>
                          ) : (
                            <div className="px-2 py-0.5">
                              {content}
                              {official && (
                                <span className="text-caption text-muted-foreground">
                                  <Trans>Approved</Trans>
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                      );
                    })}
                    <td />
                  </tr>
                );
              })}
              {!matched.length && (
                <tr>
                  <td
                    colSpan={directory.attributes.length + 3}
                    className="px-4 py-5 text-center text-muted-foreground"
                  >
                    {search ? (
                      <Trans>No matching doctors.</Trans>
                    ) : (
                      <Trans>No doctors in this contact list yet.</Trans>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      {editor?.kind === "doctor" && (
        <DoctorEditor
          doctor={editor.doctor}
          doctors={doctors}
          keyLabel={key.label}
          onSave={(doctor, original) => {
            requireRevision(editor.revision);
            return saveDoctor(doctor, original);
          }}
          onClose={() => setEditor(undefined)}
        />
      )}
      {editor?.kind === "attribute" && (
        <AttributeEditor
          attribute={editor.attribute}
          attributes={directory.attributes}
          onSave={(attribute, position) => {
            requireRevision(editor.revision);
            return saveAttribute(attribute, position);
          }}
          onDelete={(attribute) => {
            requireRevision(editor.revision);
            return deleteAttribute(attribute);
          }}
          onClose={() => setEditor(undefined)}
        />
      )}
      {editor?.kind === "value" && (
        <AttributeValueEditor
          doctor={editor.doctor}
          attribute={editor.attribute}
          month={month}
          values={values.get(editor.doctor.corpId)?.get(editor.attribute.id) ?? []}
          targetCount={workbookTargets.get(editor.doctor.corpId)?.get(editor.attribute.id) ?? 0}
          onSave={async (value) => {
            requireRevision(editor.revision);
            await onSaveValue(editor.doctor.corpId, editor.attribute.id, value);
            setEditor(undefined);
          }}
          onClose={() => setEditor(undefined)}
        />
      )}
    </main>
  );
}
