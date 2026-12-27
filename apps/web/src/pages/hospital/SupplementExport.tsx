import { Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Field,
  FieldLabel,
  Input,
} from "@rakazo/ui-web";
import { Download } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { downloadCsv } from "../../lib/csv";
import { useManagedOperation } from "../../lib/query/use-managed-operation";
import { hospitalApi } from "./api";
import { buildScheduleSupplement, isSupplementMonth } from "./supplement-csv";

type Success = Extract<ReturnType<typeof buildScheduleSupplement>, { ok: true }>;

export function SupplementExport({ mini, spaceId }: { mini: boolean; spaceId: string }) {
  const { t } = useLingui();
  const title = t`Export All Supplement`;
  const monthId = useId();
  const [month, setMonth] = useState(() =>
    new Date(Date.now() + 28800000).toISOString().slice(0, 7),
  );
  const [exported, setExported] = useState<Success["omitted"]>();
  const [review, setReview] = useState<Success["defaulted"]>();
  const job = useManagedOperation();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function exportMonth() {
    if (request.current || job.pending || !isSupplementMonth(month)) return;
    const controller = new AbortController();
    request.current = controller;
    setExported(undefined);
    job.run(async (scope) => {
      const { signal } = controller;
      const current = () => !signal.aborted && scope.isCurrent();
      try {
        const { directory, leave, duty } = await hospitalApi(
          "supplement",
          { month },
          { spaceId, signal },
        );
        if (!current()) return;
        if (directory.spaceId !== spaceId || (scope.spaceId && spaceId !== scope.spaceId))
          throw new Error(t`The workspace changed. Reopen the export and try again.`);
        const result = buildScheduleSupplement(month, directory, leave, duty);
        if (!result.ok) {
          throw new Error(
            result.reason === "ambiguous-doctors"
              ? t`The contact list contains conflicting verified IDs. Resolve them before exporting.`
              : t`The sources did not return the same workspace and month. Reopen the export and try again.`,
          );
        }
        // Re-read under the same lock on confirmation. A different list needs a new decision.
        if (
          result.defaulted.length &&
          JSON.stringify(review) !== JSON.stringify(result.defaulted)
        ) {
          setReview(result.defaulted);
          return;
        }
        setReview(undefined);
        downloadCsv(`Roster-supplement-${month}.csv`, result.csv);
        setExported(result.omitted);
      } catch (error) {
        if (current()) {
          setReview(undefined);
          throw error;
        }
      } finally {
        controller.abort();
        if (request.current === controller) request.current = null;
      }
    });
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) request.current?.abort();
        job.reset();
        setReview(undefined);
        setExported(undefined);
      }}
    >
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size={mini ? "icon" : "lg"}
            className={
              mini ? "mx-auto shrink-0" : "mx-2.5 shrink-0 justify-start gap-2.5 font-normal"
            }
            aria-label={title}
          />
        }
      >
        <Download className="text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        {!mini && title}
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            <Trans>Download contacts, approved leave, and duty requests in one CSV.</Trans>
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          aria-busy={job.pending}
          onSubmit={(event) => {
            event.preventDefault();
            exportMonth();
          }}
        >
          <Field>
            <FieldLabel htmlFor={monthId}>
              <Trans>Roster month</Trans>
            </FieldLabel>
            <Input
              id={monthId}
              type="month"
              min="2000-01"
              max="2099-12"
              value={month}
              required
              disabled={job.pending}
              onChange={(event) => {
                setMonth(event.target.value);
                setReview(undefined);
                setExported(undefined);
                job.reset();
              }}
            />
          </Field>
          {review ? (
            <div className="space-y-2 text-sm">
              <p role="status">
                <Trans>
                  Blank participation ({review.length}). This CSV will count the following doctors
                  as In without changing the contact list.
                </Trans>
              </p>
              <ul className="max-h-40 overflow-y-auto rounded-md border px-3 py-2">
                {review.map(({ id, name, corpId }) => (
                  <li key={id} className="wrap-anywhere">
                    {name} ({corpId})
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              <Trans>
                Tip: If leave spans months, export each relevant month so the Bot can schedule
                across the boundary.
              </Trans>
            </p>
          )}
          {job.error && (
            <p role="alert" className="text-sm text-destructive">
              {job.error.message} <Trans>No CSV was downloaded.</Trans>
            </p>
          )}
          {exported && (
            <div role="status" className="space-y-1 text-sm">
              <p>
                <Trans>CSV download started.</Trans>
              </p>
              {exported.contacts > 0 && (
                <p>
                  <Trans>Inactive or unverified contacts omitted: {exported.contacts}.</Trans>
                </p>
              )}
              {exported.monthly > 0 && (
                <p>
                  <Trans>
                    Monthly records without an active, verified contact: {exported.monthly}. Check
                    Doctor Contact List before scheduling.
                  </Trans>
                </p>
              )}
              {exported.leave > 0 && (
                <p>
                  <Trans>
                    Approved leave records without an active, verified contact: {exported.leave}.
                    Check Leave Management before scheduling.
                  </Trans>
                </p>
              )}
              {exported.duty > 0 && (
                <p>
                  <Trans>
                    Duty requests omitted: {exported.duty}. Check unmatched or legacy entries in
                    Duty Requests before scheduling.
                  </Trans>
                </p>
              )}
              {exported.duplicateDuty > 0 && (
                <p>
                  <Trans>Duplicate submissions combined: {exported.duplicateDuty}.</Trans>
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>
              <Trans>Close</Trans>
            </DialogClose>
            <Button type="submit" disabled={job.pending || !isSupplementMonth(month)}>
              <Download aria-hidden="true" />
              {job.pending ? (
                <Trans>Preparing CSV…</Trans>
              ) : review ? (
                <Trans>Confirm and download</Trans>
              ) : (
                <Trans>Download CSV</Trans>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
