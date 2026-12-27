import { Trans, useLingui } from "@lingui/react/macro";
import type { HospitalInput, HospitalResult, ToolQuestion } from "@rakazo/contracts";
import {
  ContactWorkbookError,
  inspectContactWorkbook,
  mappedContactRows,
} from "@rakazo/core/contact-workbook";
import { Button, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { decodeArtifactBase64 } from "../../lib/pages/artifact-open";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { rpcForSpace, selectedSpaceId } from "../../lib/query/rpc";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import { HospitalAccessError, hospitalApi, hospitalWriteUncertain } from "../../pages/hospital/api";
import {
  ContactReview,
  UncertainContactSave,
  WorkbookScope,
} from "../../pages/hospital/ContactReview";
import type { ImportScope } from "../../pages/hospital/contact-check";
import { contactImport } from "../../pages/hospital/contact-check";
import { IssuedPasswords } from "../../pages/hospital/DoctorAccounts";
import { Notice } from "../Notice";
import type { ColumnChoice } from "./ContactColumns";
import { ContactColumns, WorkbookIssue } from "./ContactColumns";

type Props = {
  review: NonNullable<ToolQuestion["contactReview"]>;
  botId: string;
  messageId: string;
  open: boolean;
  declining: boolean;
  declineFailed: boolean;
  onDecline: () => void;
};
type Scope = { userId: string | null; spaceId: string | null };
type Confirmation = HospitalInput<"confirmContacts">;

class InvalidWorkbook extends Error {}

function workbookBytes(content: string) {
  const limit = 5 * 1024 * 1024;
  if (content.length > Math.ceil(limit / 3) * 4) throw new InvalidWorkbook();
  try {
    const bytes = decodeArtifactBase64(content);
    if (bytes.length > limit) throw new InvalidWorkbook();
    return bytes;
  } catch {
    throw new InvalidWorkbook();
  }
}

export default function ContactQuestion(props: Props) {
  const userId = useQueryUserId();
  const bound = useBoundSpaceId();
  const spaceId = bound === undefined ? selectedSpaceId() : bound;
  const key = JSON.stringify([
    userId,
    spaceId,
    props.botId,
    props.messageId,
    props.review.requestId,
  ]);
  return <ReviewSession key={key} {...props} userId={userId} spaceId={spaceId} />;
}

// The run may close before the confirmation response arrives. Keep credentials outside the
// pending controls and the query cache, scoped to this user, space and message.
function ReviewSession(props: Props & Scope) {
  const { open, userId, spaceId, declining, declineFailed } = props;
  const [saved, setSaved] = useState(false);
  const [issued, setIssued] = useState<HospitalResult<"confirmContacts">["issued"]>([]);
  const confirm = useSave({
    rememberInput: false,
    saveScoped: (input: Confirmation, _rpc, scope) => {
      if (spaceId !== scope.spaceId) throw new HospitalAccessError();
      return hospitalApi("confirmContacts", input, { spaceId });
    },
    stale: [["hospital-directory", userId, spaceId]],
    onSaved(result) {
      setIssued(result.issued);
      setSaved(true);
    },
  });
  const busy = confirm.pending || declining;
  return (
    <>
      {open &&
        (saved ? (
          <Notice tone="success">
            <Trans>Contact list saved</Trans>
          </Notice>
        ) : (
          <div className="mt-3 space-y-3" data-testid="contact-review">
            <Preview
              {...props}
              busy={busy}
              failed={confirm.error}
              onReset={confirm.reset}
              onConfirm={confirm.run}
            />
            {declineFailed && (
              <Notice tone="error">
                <Trans>Could not decline. Try again.</Trans>
              </Notice>
            )}
          </div>
        ))}
      {!open && hospitalWriteUncertain(confirm.error) && (
        <Notice tone="error">
          <UncertainContactSave />
        </Notice>
      )}
      {!!issued.length && <IssuedPasswords issued={issued} onClose={() => setIssued([])} />}
    </>
  );
}

function Preview({
  review,
  botId,
  messageId,
  userId,
  spaceId,
  busy,
  failed,
  onReset,
  onConfirm,
  onDecline,
}: Props &
  Scope & {
    busy: boolean;
    failed: Error | null;
    onReset: () => void;
    onConfirm: (input: Confirmation) => void;
  }) {
  const { t } = useLingui();
  const monthId = useId();
  const { requestId, artifactId, fileName } = review;
  const [month, setMonth] = useState(review.month ?? "");
  const ready = !artifactId || /^20\d\d-(0[1-9]|1[0-2])$/.test(month);
  const [choice, setChoice] = useState<ColumnChoice>();
  const [scope, setScope] = useState<ImportScope>();
  const [previous, setPrevious] = useState<ColumnChoice["view"]>();
  const queryScope = [
    userId,
    spaceId,
    botId,
    messageId,
    requestId,
    artifactId,
    month,
    review.layout,
  ];
  const options = {
    gcTime: 0,
    staleTime: Infinity,
    refetchOnMount: false,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  } as const;
  // Only the selected workspace may fetch the attachment. Matching columns never sends
  // workbook rows to the bot or prepares an import until the manager accepts the mapping.
  const source = useQuery({
    ...options,
    queryKey: ["contact-workbook", ...queryScope],
    enabled: ready && !!artifactId,
    queryFn: async ({ signal }) => {
      if (!artifactId) throw new InvalidWorkbook();
      const directory = await hospitalApi("directory", { month }, { spaceId, signal });
      if (!directory.canManageDirectory || (spaceId && directory.spaceId !== spaceId))
        throw new HospitalAccessError();
      const file = await rpcForSpace(directory.spaceId).artifacts.get(
        { botId, artifactId },
        { signal },
      );
      signal.throwIfAborted();
      const bytes = workbookBytes(file.contentBase64);
      const inspection = inspectContactWorkbook(bytes, review.layout);
      const { standard, sheet, headerRow, mapping } = inspection;
      const rows = standard
        ? mappedContactRows(bytes, { sheet, headerRow, columns: mapping })
        : undefined;
      return { directory, bytes, inspection, rows };
    },
  });
  const file = source.data;
  const rows = file?.rows ?? choice?.rows;
  const hasRotation = !!(choice?.view.mapping ?? file?.inspection.mapping)?.participation;
  const batch =
    file && rows ? contactImport(rows, file.directory.doctors, scope, hasRotation) : undefined;
  const matching = file && !file.inspection.standard && !choice;
  const read = useQuery({
    ...options,
    queryKey: [
      "chat-contacts",
      ...queryScope,
      file?.directory.revision,
      choice?.view.sheet,
      choice?.view.headerRow,
      choice?.view.mapping,
      batch?.scope,
    ],
    enabled: ready && (!artifactId || !!batch),
    queryFn: async ({ signal }) => {
      const input = { requestId, messageId };
      if (!artifactId) {
        return {
          preview: await hospitalApi("chatContacts", input, { spaceId, signal }),
          skipped: [],
        };
      }
      if (!file || !batch) throw new InvalidWorkbook();
      const { directory } = file;
      const { skipped, ...data } = batch;
      if (!data.changes.length) return { skipped, preview: null };
      const workbook = {
        ...data,
        skippedCount: skipped.length,
        revision: directory.revision,
        month,
      };
      const preview = await hospitalApi(
        "chatContacts",
        { ...input, workbook },
        { spaceId: directory.spaceId, signal },
      );
      return { skipped, preview };
    },
  });
  const error = source.error ?? read.error;
  const loading = source.isFetching || read.isFetching;
  const { preview, skipped } = read.data ?? {};
  const decline = (
    <Button variant="outline" disabled={busy} onClick={onDecline}>
      <Trans>Decline</Trans>
    </Button>
  );
  return (
    <>
      {artifactId && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 wrap-anywhere text-body-sm">{fileName}</span>
          <label
            htmlFor={monthId}
            className="flex items-center gap-2 whitespace-nowrap text-body-sm"
          >
            <Trans>Roster month</Trans>
            <Input
              id={monthId}
              type="month"
              required
              placeholder="YYYY-MM"
              min="2000-01"
              max="2099-12"
              value={month}
              disabled={busy}
              onChange={(event) => {
                onReset();
                setScope(undefined);
                setChoice(undefined);
                setPrevious(undefined);
                setMonth(event.target.value);
              }}
            />
          </label>
        </div>
      )}
      {!ready && (
        <p className="text-body-sm">
          <Trans>Select a roster month to review this file.</Trans>
        </p>
      )}
      {matching && (
        <ContactColumns
          key={month}
          initial={previous ?? file.inspection}
          hints={review.layout}
          bytes={file.bytes}
          busy={busy}
          decline={decline}
          onMatch={(next) => {
            onReset();
            setChoice(next);
          }}
        />
      )}
      {choice && (
        <div className="flex items-center justify-between gap-2 text-body-sm">
          <span className="min-w-0 wrap-anywhere">
            <Trans>
              {choice.view.sheet} · Header row {choice.view.headerRow} · {choice.rows.length} rows
            </Trans>
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              onReset();
              setScope(undefined);
              setPrevious(choice.view);
              setChoice(undefined);
            }}
          >
            <Trans>Change columns</Trans>
          </Button>
        </div>
      )}
      {batch && (
        <WorkbookScope
          value={batch.scope}
          disabled={busy || loading}
          hasRotation={hasRotation}
          onChange={(next) => {
            onReset();
            setScope(next);
          }}
        />
      )}
      {ready && loading && (
        <p role="status">
          <Trans>Checking contact list…</Trans>
        </p>
      )}
      {!!skipped?.length && (
        <Notice tone="warning">
          <Trans>Excluded Excel row numbers: {skipped.join(", ")}</Trans>
        </Notice>
      )}
      {error instanceof ContactWorkbookError || error instanceof InvalidWorkbook ? (
        <WorkbookIssue error={error} />
      ) : (
        (error || failed) && (
          <>
            <Notice tone="error">
              {error instanceof HospitalAccessError ? (
                t`Only a manager can review this contact list.`
              ) : hospitalWriteUncertain(failed) ? (
                <UncertainContactSave />
              ) : failed ? (
                t`Could not confirm the changes. Reload the review to check the latest list.`
              ) : (
                t`Could not load the review. If the list changed or the request expired, ask the bot for a new review.`
              )}
            </Notice>
            <Button
              variant="outline"
              disabled={busy || loading}
              onClick={() => {
                onReset();
                if (source.error) void source.refetch();
                else void read.refetch();
              }}
            >
              <Trans>Reload review</Trans>
            </Button>
          </>
        )
      )}
      {preview && !error ? (
        <ContactReview
          key={batch?.scope}
          preview={preview}
          secondaryAction={decline}
          busy={busy || !!failed || loading}
          onConfirm={(selections, deactivate) =>
            onConfirm({
              requestId,
              draftId: preview.draftId,
              reviewKey: preview.reviewKey,
              selections,
              ...(deactivate?.length && { deactivate }),
            })
          }
        />
      ) : (
        !matching && decline
      )}
    </>
  );
}
