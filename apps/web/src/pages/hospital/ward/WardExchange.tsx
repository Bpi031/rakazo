import { Trans, useLingui } from "@lingui/react/macro";
import type {
  HospitalInput,
  HospitalResult,
  HospitalWardDoctor,
  HospitalWardView,
} from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Checkbox,
  Field,
  FieldLabel,
} from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { zipSync } from "fflate";
import { useEffect, useId, useState } from "react";
import { readFileAsBase64 } from "../../../lib/composer/pending-attachments";
import { decodeArtifactBase64, downloadArtifactBytes } from "../../../lib/pages/artifact-open";
import { useSave } from "../../../lib/query/query";
import { useEventListener } from "../../../lib/use-event-listener";
import type { WardMonth } from "../../ward-assignment/model";
import type { ReviewAnalysis, ReviewPatch } from "../../ward-assignment/review/review-types";
import { exportReviewedWardXlsx } from "../../ward-assignment/review/review-xlsx";
import { WardAgentHandoff } from "../../ward-assignment/ward-agent-handoff";
import { hospitalApi } from "../api";
import { contactWorkbook, workbookMime } from "./contact-workbook";
import { wardMonthKey } from "./use-ward-months";
import type { WardReviewBaseline } from "./ward-review-state";
import {
  canDownloadWardFile,
  changedWardDoctors,
  existingWardBaseline,
  readWardDownloadPin,
  rememberWardBaseline,
  rememberWardDownloadPin,
  reviewedWardFileHash,
  wardBaselineChanged,
  wardDownloadKey,
} from "./ward-review-state";

type Destination = "contacts" | "workbook" | "agent" | "pair";
class WardDownloadBatchChanged extends Error {}
type PreparedWardReview = {
  payload: Omit<HospitalInput<"publish">, "acknowledgedUnconfirmed">;
  source: Uint8Array;
  workbook: WardMonth;
  reviewKey: string;
  toConfirm: HospitalWardDoctor[];
};

function xlsx(bytes: Uint8Array, name: string) {
  return new File([new Uint8Array(bytes)], name, { type: workbookMime });
}

export function WardExchange({
  scope,
  month,
  view,
  workbook,
  analysis,
  patches,
  ready,
  onPublished,
}: {
  scope: string;
  month: string;
  view: HospitalWardView;
  workbook?: WardMonth;
  analysis?: Pick<ReviewAnalysis, "assignments">;
  patches: readonly ReviewPatch[];
  ready: boolean;
  onPublished: () => void;
}) {
  const { t } = useLingui();
  const client = useQueryClient();
  const key = wardMonthKey(scope, month);
  const [confirming, setConfirming] = useState(false);
  const [files, setFiles] = useState<{ batchId: string; files: readonly File[] }>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [reviewed, setReviewed] = useState<{ source: Uint8Array; baseline: WardReviewBaseline }>();
  const [prepared, setPrepared] = useState<PreparedWardReview>();
  const [downloadPin, setDownloadPin] = useState(() => readWardDownloadPin(scope, month));
  const syncPin = () => setDownloadPin(readWardDownloadPin(scope, month));
  useEventListener(window, "storage", (event) => {
    if (event.key === null || event.key === wardDownloadKey(scope, month)) syncPin();
  });
  useEventListener(window, "pageshow", syncPin);
  useEffect(() => setDownloadPin(readWardDownloadPin(scope, month)), [scope, month]);
  const acknowledgementId = useId();
  const source = workbook?.nativeWorkbook;
  const contactName = `Doctor locations - ${month}.xlsx`;
  const { handoff, pendingContactCount = 0 } = view;
  const located = new Set(analysis?.assignments.map((entry) => entry.corpId));
  const unlocated = view.doctors.filter((doctor) => !located.has(doctor.corpId));
  const toConfirm = view.doctors.filter(
    (doctor) => doctor.monthConfirmed === false || !located.has(doctor.corpId),
  );
  const baseline = reviewed?.source === source?.bytes ? reviewed?.baseline : undefined;
  const reviewKey = JSON.stringify([
    view.publicationToken,
    view.doctors,
    source?.fileName,
    source?.edits,
    analysis?.assignments,
    patches,
  ]);
  useEffect(() => {
    if (source && !baseline)
      setReviewed({
        source: source.bytes,
        baseline: existingWardBaseline(scope, month, source.bytes, view),
      });
  }, [source, baseline, scope, month, view]);
  useEffect(() => setAcknowledged(false), [reviewKey]);
  const reviewRequired =
    (!!baseline && wardBaselineChanged(baseline, view)) ||
    (confirming &&
      !!prepared &&
      (!baseline || prepared.reviewKey !== reviewKey || prepared.source !== source?.bytes));
  useEffect(() => {
    if (files && (files.batchId !== handoff?.batchId || handoff?.stale)) setFiles(undefined);
  }, [files, handoff?.batchId, handoff?.stale]);
  const refresh = () => void client.invalidateQueries({ queryKey: key, exact: true });
  const prepare = useSave<void, PreparedWardReview>({
    rememberInput: false,
    saveScoped: async (_, _rpc, { isCurrent }) => {
      if (
        !workbook ||
        !analysis ||
        !source ||
        !ready ||
        !view.canPublish ||
        pendingContactCount > 0 ||
        !baseline ||
        reviewRequired
      )
        throw new Error(t`Review the workbook before sharing.`);
      const filename = patches.length
        ? source.fileName.replace(/\.xlsx$/i, " - reviewed.xlsx")
        : source.fileName;
      const bytes = exportReviewedWardXlsx(source.bytes, patches);
      const contacts = contactWorkbook(month, view.doctors, workbook, analysis);
      if (Math.max(bytes.byteLength, contacts.byteLength) > 8 * 1024 * 1024)
        throw new Error(t`Each workbook must be 8 MB or smaller.`);
      const [workbook64, contacts64] = await Promise.all([
        readFileAsBase64(xlsx(bytes, filename)),
        readFileAsBase64(xlsx(contacts, contactName)),
      ]);
      const [workbookHash, contactsHash] = await Promise.all([
        reviewedWardFileHash(bytes),
        reviewedWardFileHash(contacts),
      ]);
      if (!isCurrent()) throw new Error(t`Reopen the workbook in the original workspace.`);
      return {
        payload: {
          month,
          revision: baseline.revision,
          publicationToken: baseline.publicationToken,
          filename,
          workbook: workbook64,
          contacts: contacts64,
          reviewedFiles: { workbookHash, contactsHash },
          unlocatedDoctors: unlocated.map((doctor) => doctor.corpId),
        },
        source: source.bytes,
        workbook,
        reviewKey,
        toConfirm: structuredClone(toConfirm),
      };
    },
    onSaved: (snapshot) => {
      setPrepared(snapshot);
      setAcknowledged(false);
      setConfirming(true);
    },
  });
  const publish = useSave<void, HospitalResult<"publish">>({
    rememberInput: false,
    stale: [key],
    save: async () => {
      if (
        !prepared ||
        reviewRequired ||
        prepared.reviewKey !== reviewKey ||
        (prepared.toConfirm.length > 0 && !acknowledged)
      )
        throw new Error(t`Review the latest changes before sharing these files.`);
      return hospitalApi("publish", {
        ...prepared.payload,
        acknowledgedUnconfirmed: acknowledged
          ? prepared.toConfirm.map((doctor) => doctor.corpId)
          : [],
      });
    },
    onSaved: (saved) => {
      setConfirming(false);
      setPrepared(undefined);
      setAcknowledged(false);
      // A refresh after our own publish can already include another secretary's replacement.
      const latest = client.getQueryData<HospitalWardView>(key);
      if (
        prepared &&
        latest &&
        latest.handoff?.batchId === saved.batchId &&
        !latest.handoff.stale
      ) {
        setReviewed({
          source: prepared.source,
          baseline: rememberWardBaseline(scope, month, prepared.source, latest),
        });
      }
      if (prepared?.workbook === workbook) onPublished();
    },
    onFailed: refresh,
  });
  const separateDownloads = !!navigator.locks && downloadPin.available;
  function deliver(
    destination: Destination,
    {
      batchId,
      filename,
      contactsFilename,
      workbook,
      contacts,
      archived,
    }: HospitalResult<"download">,
  ) {
    if (!archived && (destination === "contacts" || destination === "workbook")) {
      const pin = rememberWardDownloadPin(scope, month, batchId);
      setDownloadPin(pin);
      if (!pin.available)
        throw new Error(
          t`Cannot track separate downloads in this browser. Download both files together.`,
        );
    }
    if (destination === "agent") {
      setFiles({
        batchId,
        files: [
          xlsx(decodeArtifactBase64(workbook), filename),
          xlsx(decodeArtifactBase64(contacts), contactsFilename),
        ],
      });
    } else if (destination === "contacts")
      downloadArtifactBytes(contactsFilename, workbookMime, decodeArtifactBase64(contacts));
    else if (destination === "workbook")
      downloadArtifactBytes(filename, workbookMime, decodeArtifactBase64(workbook));
    else
      downloadArtifactBytes(
        `${archived ? "Historical - " : ""}Ward handoff - ${month} - ${batchId.slice(0, 8)}.zip`,
        "application/zip",
        zipSync({
          [filename]: decodeArtifactBase64(workbook),
          [contactsFilename]: decodeArtifactBase64(contacts),
        }),
      );
    if (!archived && destination === "pair")
      setDownloadPin(rememberWardDownloadPin(scope, month, batchId));
  }
  const retrieve = useSave<{ destination: Destination; batchId: string; archive?: boolean }>({
    rememberInput: false,
    saveScoped: async ({ destination, batchId, archive = false }, _rpc, { isCurrent }) => {
      const single = destination === "contacts" || destination === "workbook";
      const ensureSameBatch = () => {
        const pin = readWardDownloadPin(scope, month);
        setDownloadPin(pin);
        if (!navigator.locks || !canDownloadWardFile(pin, batchId))
          throw new WardDownloadBatchChanged(
            t`Download both files together before taking another separate file.`,
          );
      };
      if (single) ensureSameBatch();
      const result = await hospitalApi("download", { month, batchId, archive });
      if (!isCurrent()) return;
      const finish = () => {
        if (!isCurrent()) return;
        if (single) ensureSameBatch();
        deliver(destination, result);
      };
      // Do not hold a lock across the network. A second tab may have taken a
      // different batch while this response was in flight.
      if (!archive && destination !== "agent" && navigator.locks)
        await navigator.locks.request(wardDownloadKey(scope, month), finish);
      else finish();
    },
    onFailed: refresh,
  });
  const disabled = prepare.pending || publish.pending || retrieve.pending;
  const singleDownloadAllowed =
    !!handoff && separateDownloads && canDownloadWardFile(downloadPin, handoff.batchId);
  const downloadError =
    retrieve.error instanceof WardDownloadBatchChanged && !singleDownloadAllowed
      ? null
      : retrieve.error;
  const error = prepare.error ?? publish.error ?? downloadError;
  const replaceLocalPair = separateDownloads && !singleDownloadAllowed;
  const reviewChanges = baseline ? changedWardDoctors(baseline, view) : [];
  const reviewAction = (
    <Button
      size="sm"
      variant={confirming ? "default" : "outline"}
      disabled={disabled}
      onClick={() => {
        if (!source) return;
        setReviewed({
          source: source.bytes,
          baseline: rememberWardBaseline(scope, month, source.bytes, view),
        });
        setPrepared(undefined);
        setAcknowledged(false);
        setConfirming(false);
        prepare.reset();
        publish.reset();
      }}
    >
      <Trans>Review updated workbook</Trans>
    </Button>
  );
  const reviewNotice = reviewRequired ? (
    <div className="w-full space-y-2 text-body-sm" role="status">
      {!confirming && (
        <p className="font-medium">
          <Trans>Workbook kept. Review the changes before sharing.</Trans>
        </p>
      )}
      {handoff && (
        <p>
          {handoff.publisher ?? t`A secretary`} / {handoff.filename} /{" "}
          {new Date(handoff.updatedAt).toLocaleString()}
        </p>
      )}
      {reviewChanges.length ? (
        <ul className="max-h-40 list-disc overflow-auto ps-5">
          {reviewChanges.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
      ) : (
        <p>
          <Trans>A published batch, workbook location or other reviewed record changed.</Trans>
        </p>
      )}
      {!confirming && reviewAction}
    </div>
  ) : null;
  const confirmationRows = prepared && (
    <ul className="max-h-40 list-disc overflow-auto ps-5">
      {prepared.toConfirm.map((doctor) => (
        <li key={doctor.corpId}>
          {doctor.name} ({doctor.corpId}){doctor.participation && ` / ${doctor.participation}`}
          {doctor.monthConfirmed === false ? t` / Monthly settings not confirmed` : ""}
          {prepared.payload.unlocatedDoctors?.includes(doctor.corpId)
            ? t` / Not found in this workbook`
            : ""}
        </li>
      ))}
    </ul>
  );
  if (
    !handoff &&
    !pendingContactCount &&
    !(view.canPublish && source && view.doctors.length) &&
    !view.legacyHandoff &&
    !view.history?.length
  )
    return null;
  return (
    <section
      aria-label={t`Monthly handoff`}
      className={
        !source
          ? "mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-4 overflow-auto px-4 py-6 text-body-sm"
          : handoff
            ? "flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-body-sm"
            : "flex shrink-0 flex-wrap items-center gap-2 px-4 pt-2 text-body-sm"
      }
    >
      {pendingContactCount > 0 && (
        <p role="status" className="w-full text-body-sm text-warning">
          <Trans>
            Missing doctors for {month}: {pendingContactCount}. A manager needs to review them in
            Doctor Contact List before sharing the current files.
          </Trans>
        </p>
      )}
      {handoff && (
        <>
          <div className={source ? "me-auto min-w-0 max-w-full" : "space-y-1"}>
            <h2 className={source ? "font-semibold" : "text-heading2 font-semibold"}>
              <Trans>{month} handoff</Trans>
            </h2>
            <p>
              <Trans>Ward Assignment + doctor locations</Trans>
            </p>
            <p className="break-words text-body-sm text-muted-foreground">{handoff.filename}</p>
            <time className="text-caption text-muted-foreground" dateTime={handoff.updatedAt}>
              {new Date(handoff.updatedAt).toLocaleString()}
            </time>
          </div>
          {pendingContactCount ? null : handoff.stale ? (
            <span role="status" className="text-warning">
              <Trans>Monthly data changed. Review and share a new copy.</Trans>
            </span>
          ) : (
            view.canDownload && (
              <div className="flex w-full flex-wrap items-center gap-2">
                {!singleDownloadAllowed && (
                  <p className="w-full text-body-sm text-warning" role="status">
                    {separateDownloads ? (
                      <Trans>Your local copies are from an older batch.</Trans>
                    ) : (
                      <Trans>
                        This browser cannot track separate downloads. Download the pair together.
                      </Trans>
                    )}
                  </p>
                )}
                <Button
                  variant={!source || replaceLocalPair ? "default" : "outline"}
                  size="sm"
                  disabled={disabled}
                  onClick={() => retrieve.run({ destination: "pair", batchId: handoff.batchId })}
                >
                  {replaceLocalPair ? (
                    <Trans>Download latest pair (.zip)</Trans>
                  ) : (
                    <Trans>Download pair (.zip)</Trans>
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => retrieve.run({ destination: "agent", batchId: handoff.batchId })}
                >
                  <Trans>Add pair to Agent draft</Trans>
                </Button>
                {singleDownloadAllowed && (
                  <details className="w-full text-body-sm">
                    <summary className="cursor-pointer py-1">
                      <Trans>Individual files</Trans>
                    </summary>
                    <div className="flex flex-wrap gap-2 pt-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() =>
                          retrieve.run({ destination: "workbook", batchId: handoff.batchId })
                        }
                      >
                        <Trans>Download Ward Assignment</Trans>
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() =>
                          retrieve.run({ destination: "contacts", batchId: handoff.batchId })
                        }
                      >
                        <Trans>Download doctor locations</Trans>
                      </Button>
                    </div>
                  </details>
                )}
              </div>
            )
          )}
        </>
      )}
      {!confirming && reviewNotice}
      {view.legacyHandoff && (
        <p role="status" className="text-body-sm text-warning">
          <Trans>This older handoff has no batch record. Review and publish a new pair.</Trans>
        </p>
      )}
      {view.history?.length && view.canDownload ? (
        <details className="w-full text-body-sm">
          <summary className="cursor-pointer">
            <Trans>Published handoffs</Trans>
          </summary>
          <p className="py-2 text-muted-foreground">
            <Trans>Historical copies are read-only and may differ from current records.</Trans>
          </p>
          {[...view.history].reverse().map((entry) => (
            <div key={entry.batchId} className="flex flex-wrap items-center gap-2 py-1">
              <time dateTime={entry.updatedAt}>{new Date(entry.updatedAt).toLocaleString()}</time>
              <span className="break-words text-muted-foreground">{entry.filename}</span>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() =>
                  retrieve.run({ destination: "pair", batchId: entry.batchId, archive: true })
                }
              >
                <Trans>Download historical pair</Trans>
              </Button>
            </div>
          ))}
        </details>
      ) : null}
      {view.canPublish && source && view.doctors.length > 0 && (
        <Button
          size="sm"
          className="ms-auto"
          disabled={disabled || !ready || !baseline || reviewRequired || pendingContactCount > 0}
          onClick={() => {
            setAcknowledged(false);
            prepare.reset();
            publish.reset();
            prepare.run();
          }}
        >
          {publish.pending ? <Trans>Sharing…</Trans> : <Trans>Share with roster manager</Trans>}
        </Button>
      )}
      {error && (
        <p className="w-full text-destructive" role="alert">
          {error.message}
        </p>
      )}
      {files && (
        <WardAgentHandoff
          files={files.files}
          onClose={() => setFiles(undefined)}
          beforeOpen={async () => {
            try {
              const current = await hospitalApi("download", { month, batchId: files.batchId });
              return [
                xlsx(decodeArtifactBase64(current.workbook), current.filename),
                xlsx(decodeArtifactBase64(current.contacts), current.contactsFilename),
              ];
            } catch (error) {
              await client.invalidateQueries({ queryKey: key, exact: true });
              throw error;
            }
          }}
        />
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {reviewRequired ? (
                <Trans>Workbook kept. Review the changes before sharing.</Trans>
              ) : (
                <Trans>Share the {month} workbook and doctor locations?</Trans>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {reviewRequired ? (
                <Trans>Review the changed values below, then return to the workbook.</Trans>
              ) : handoff ? (
                <Trans>
                  This publishes a new pair for {month}. Earlier handoffs remain in history.
                </Trans>
              ) : (
                <Trans>
                  The roster manager will receive the complete workbook and a separate file with
                  doctor locations and monthly eligibility from the Doctor Contact List.
                </Trans>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirming && reviewNotice}
          {(prepared?.toConfirm.length ?? 0) > 0 &&
            (reviewRequired ? (
              <details className="text-body-sm">
                <summary className="cursor-pointer">
                  <Trans>Previous confirmation details</Trans>
                </summary>
                <div className="pt-2">{confirmationRows}</div>
              </details>
            ) : (
              <div className="space-y-3 text-body-sm">
                <p>
                  <Trans>
                    Review monthly participation and missing workbook locations for these doctors.
                  </Trans>
                </p>
                {confirmationRows}
                <Field orientation="horizontal">
                  <Checkbox
                    id={acknowledgementId}
                    checked={acknowledged}
                    onCheckedChange={setAcknowledged}
                  />
                  <FieldLabel htmlFor={acknowledgementId}>
                    <Trans>I reviewed these participation settings and missing locations.</Trans>
                  </FieldLabel>
                </Field>
              </div>
            ))}
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            {reviewRequired ? (
              reviewAction
            ) : (
              <AlertDialogAction
                disabled={
                  !ready ||
                  disabled ||
                  !prepared ||
                  pendingContactCount > 0 ||
                  reviewRequired ||
                  (prepared.toConfirm.length > 0 && !acknowledged)
                }
                onClick={() => {
                  retrieve.reset();
                  publish.run();
                }}
              >
                <Trans>Share files</Trans>
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
