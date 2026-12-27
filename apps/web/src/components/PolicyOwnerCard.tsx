import { Trans } from "@lingui/react/macro";
import type { RosterRerunConsentView, RosterRerunSettings } from "@rakazo/contracts";
import { rosterRerunConsentView } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input } from "@rakazo/ui-web";
import { Check, FileCheck, History, Play, RefreshCw, ShieldMinus, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useBoundSpaceId } from "../lib/query/space-rpc";
import { useManagedOperation } from "../lib/query/use-managed-operation";
import { withSpaceHeaders } from "../lib/rpc";
import type { RuleChange } from "./PolicyRuleChanges";
import { PolicyRuleChanges } from "./PolicyRuleChanges";

type ReviewIdentity = {
  id: string;
  botId: string;
  digest: string;
  expiresAt: string | null;
  approvalMode?: "manager_chat" | "owner_review";
  draftRetirement?: { offer: string; reason: "expired" | "superseded"; missingCount: number };
};
type CurrentReview = ReviewIdentity & {
  historical?: false;
  status: string;
  timedRunAvailable?: boolean;
  runUnavailable?: boolean;
  runPhase?:
    | "starting"
    | "monitoring"
    | "checking"
    | "delivered"
    | "infeasible"
    | "stopped"
    | "attention";
  maximumMinutes?: number;
  rerunConsent?: RosterRerunConsentView;
  draftDelivery?: { offer: string; missingCount: number };
  hints?: {
    requestedMinutes?: number;
    defaultMinutes?: number;
    currentForReruns?: boolean;
    activeRun?: boolean;
    lastMinutes?: number;
    lastElapsedSeconds?: number;
    medianSeconds?: number;
    sampleCount?: number;
  };
  ruleChanges?: RuleChange[];
  review: {
    suggestedMinutes?: number;
    reason: string;
    purpose: string;
    snapshot: {
      sourceDiff: string;
      cnlDiff: string;
      candidate: {
        policy: string;
        cnl: string;
        inputs?: { path: string; sha256: string }[];
        dependencies?: { path: string; sha256: string }[];
      };
    };
  };
};
type Review = CurrentReview | (ReviewIdentity & { historical: true; recordedStatus: string });
function suggestedLimit(review: Review) {
  if (review.historical || !review.timedRunAvailable) return "";
  if (review.hints?.currentForReruns === false) return "";
  const saved = review.rerunConsent?.grant?.preferredSeconds;
  const defaultMinutes = saved ? saved / 60 : undefined;
  const max = review.maximumMinutes ?? 1440;
  const explicit =
    review.status === "pending"
      ? review.hints?.requestedMinutes
      : (defaultMinutes ?? review.hints?.defaultMinutes);
  if (explicit !== undefined)
    return Number.isInteger(explicit) && explicit > 0 && explicit <= max ? String(explicit) : "";
  // Only a suggestion. The manager must still choose the run action.
  const measured = review.hints?.medianSeconds ?? review.hints?.lastElapsedSeconds;
  const estimate = measured ? Math.ceil((measured * 1.25) / 60) : 10;
  const hint = review.review.suggestedMinutes ?? review.hints?.lastMinutes ?? estimate;
  return String(Math.min(max, Math.max(1, hint)));
}
function ExceptionStatus({ status }: { status: string }) {
  switch (status) {
    case "approved":
      return <Trans>Exception approved. Application pending.</Trans>;
    case "applying":
      return <Trans>Applying the rule exception. Completion is not confirmed.</Trans>;
    case "applied":
      return <Trans>Rule exception applied. No roster was started.</Trans>;
    case "needs_attention":
      return (
        <Trans>
          Could not confirm whether the exception was applied. Check the existing result before
          continuing.
        </Trans>
      );
    case "expired":
      return <Trans>Exception review expired.</Trans>;
    case "rejected":
      return <Trans>Rule exception rejected.</Trans>;
    default:
      return <Trans>Refresh to check the exception.</Trans>;
  }
}
class RosterBusyError extends Error {}
class RosterRulesPendingError extends Error {}
async function api(path: string, body?: unknown, spaceId?: string | null) {
  const response = await fetch("/api/policy-workflow/" + path, {
    method: body ? "POST" : "GET",
    credentials: "same-origin",
    headers: withSpaceHeaders(body ? { "content-type": "application/json" } : {}, spaceId),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (path === "run" && response.status === 409) {
    const { code } = await response.json();
    if (code === "ROSTER_BUSY") throw new RosterBusyError();
    if (code === "ROSTER_RULES_PENDING") throw new RosterRulesPendingError();
  }
  if (!response.ok) throw new Error("Review unavailable or changed");
  return response.json();
}
type CardProps = { botId: string; reviewId: string; running?: boolean };
export function PolicyOwnerCard(props: CardProps) {
  const spaceId = useBoundSpaceId();
  return <ReviewCard key={JSON.stringify([spaceId, props.botId, props.reviewId])} {...props} />;
}
function ReviewCard({ botId, reviewId, running }: CardProps) {
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<React.ReactNode>("");
  const [duration, setDuration] = useState("");
  const [delegateMinutes, setDelegateMinutes] = useState<number | null>(null);
  const [queued, setQueued] = useState<false | "waiting" | "requested" | "ended">(false);
  const [deliveryQueued, setDeliveryQueued] = useState(false);
  const [deliveryRetired, setDeliveryRetired] = useState(false);
  const deliveryRequest = useRef<{ offer: string; id: string } | null>(null);
  const requestId = useRef<string | null>(null);
  const edited = useRef(false);
  const durationId = useId();
  const minutes = Number(duration);
  const maxMinutes = review && !review.historical ? (review.maximumMinutes ?? 1440) : 1440;
  const validDuration = Number.isInteger(minutes) && minutes > 0 && minutes <= maxMinutes;
  const write = useManagedOperation();
  const [refreshing, setRefreshing] = useState(false);
  const busy = write.pending || refreshing;
  const spaceId = useBoundSpaceId();
  async function refresh() {
    if (busy) return;
    setRefreshing(true);
    try {
      const value = await api("review/" + reviewId, undefined, spaceId);
      if (value.botId !== botId || value.id !== reviewId)
        throw new Error("Review ownership changed");
      setConfirmed(false);
      setDelegateMinutes(null);
      if (value.digest !== review?.digest || review?.historical || value.status !== review?.status)
        edited.current = false;
      if (!edited.current) setDuration(suggestedLimit(value));
      requestId.current = null;
      setQueued(false);
      setDeliveryQueued(false);
      setDeliveryRetired(false);
      setError("");
      setReview(value);
    } finally {
      setRefreshing(false);
    }
  }
  useEffect(() => {
    let live = true;
    setReview(null);
    setConfirmed(false);
    setDuration("");
    setDelegateMinutes(null);
    setQueued(false);
    setDeliveryQueued(false);
    setDeliveryRetired(false);
    deliveryRequest.current = null;
    requestId.current = null;
    setError("");
    void api("review/" + reviewId, undefined, spaceId)
      .then((v) => {
        if (v.id !== reviewId || v.botId !== botId) throw new Error("Review ownership changed");
        if (live) {
          setReview(v);
          setDuration(suggestedLimit(v));
        }
      })
      .catch(() => {
        if (live) setError("Review unavailable. Refresh or check the existing review.");
      });
    return () => {
      live = false;
    };
  }, [botId, reviewId, spaceId]);
  // Reconcile decisions at turn end as well as tracking existing runs.
  // Thread activity arrives over the live subscription; no polling or chat send.
  const lastSignal = useRef(running);
  const approved = review && !review.historical && review.status === "approved";
  const applying = review && !review.historical && review.status === "applying";
  const pending = review && !review.historical && review.status === "pending";
  const canTimeRun = review && !review.historical && review.timedRunAvailable;
  useEffect(() => {
    if (busy || pending === null || running === undefined || running === lastSignal.current) return;
    lastSignal.current = running;
    if (!approved && !applying && !(pending && !running)) return;
    let live = true;
    void api("review/" + reviewId, undefined, spaceId)
      .then((value) => {
        if (
          !live ||
          value.botId !== botId ||
          value.id !== reviewId ||
          value.digest !== review?.digest
        )
          return;
        if (
          pending &&
          (value.historical ||
            value.status !== "pending" ||
            value.timedRunAvailable !== canTimeRun ||
            value.hints?.currentForReruns === false)
        ) {
          setConfirmed(false);
          setDelegateMinutes(null);
          requestId.current = null;
          edited.current = false;
          setDuration(suggestedLimit(value));
        }
        setReview(value);
        if (!value.hints?.activeRun && value.runPhase) setQueued(false);
      })
      .catch(() => {
        if (live) setError("Run status unavailable. Refresh to check.");
      });
    return () => {
      live = false;
    };
  }, [
    approved,
    applying,
    pending,
    canTimeRun,
    botId,
    reviewId,
    review?.digest,
    spaceId,
    running,
    busy,
  ]);
  function changeDraftDelivery(current: Review, retire = false) {
    const offer = retire
      ? current.draftRetirement?.offer
      : current.historical
        ? undefined
        : current.draftDelivery?.offer;
    if (!offer || busy || deliveryQueued || deliveryRetired) return;
    if (deliveryRequest.current?.offer !== offer)
      deliveryRequest.current = { offer, id: crypto.randomUUID() };
    const id = deliveryRequest.current.id;
    write.run(async (scope) => {
      setError("");
      try {
        const result = await api(
          retire ? "retire-delivery" : "resume-delivery",
          {
            reviewId: current.id,
            botId,
            digest: current.digest,
            offer,
            requestId: id,
            confirmed: true,
          },
          scope.spaceId,
        );
        if (result.status !== "recorded" || result.requestId !== id)
          throw new Error("Draft delivery not confirmed");
        if (scope.isCurrent()) {
          if (retire) setDeliveryRetired(true);
          else setDeliveryQueued(true);
        }
      } catch {
        if (scope.isCurrent()) setError("Draft delivery not confirmed. Refresh to check.");
      }
    });
  }
  function changePreference(current: CurrentReview) {
    const selected = current.hints?.defaultMinutes ? null : minutes;
    if (busy || (selected !== null && !validDuration)) return;
    write.run(async (scope) => {
      setError("");
      try {
        const result = await api(
          "preference",
          { id: current.id, digest: current.digest, botId, minutes: selected },
          scope.spaceId,
        );
        if (
          result.id !== current.id ||
          result.digest !== current.digest ||
          result.minutes !== selected
        )
          throw new Error("Unexpected preference");
        if (scope.isCurrent())
          setReview({
            ...current,
            hints: { ...current.hints, defaultMinutes: selected ?? undefined },
          });
      } catch {
        if (scope.isCurrent()) setError("Rerun preference not confirmed. Refresh to check.");
      }
    });
  }
  function changeDelegation(current: CurrentReview, revoke = false) {
    if (busy || !current.rerunConsent || (!revoke && !validDuration)) return;
    const settings = revoke
      ? null
      : { preferredSeconds: minutes * 60, maximumSeconds: minutes * 60 };
    write.run(async (scope) => {
      setError("");
      try {
        const result = await api(
          "delegation",
          {
            id: current.id,
            digest: current.digest,
            botId,
            confirmed: true,
            settings,
          },
          scope.spaceId,
        );
        const view = rosterRerunConsentView.parse(result.rerunConsent);
        if (
          result.id !== current.id ||
          result.digest !== current.digest ||
          view.grant?.maximumSeconds !== settings?.maximumSeconds ||
          view.grant?.preferredSeconds !== settings?.preferredSeconds
        )
          throw new Error("Saved rerun consent not confirmed");
        if (scope.isCurrent()) setReview({ ...current, rerunConsent: view });
      } catch {
        if (scope.isCurrent()) setError("Saved rerun limit not confirmed. Refresh to check.");
      }
    });
  }
  function newConsent(current: CurrentReview): RosterRerunSettings | undefined {
    if (!current.rerunConsent || !validDuration || delegateMinutes !== minutes) return;
    return { preferredSeconds: minutes * 60, maximumSeconds: minutes * 60 };
  }
  async function readSavedConsent(
    current: CurrentReview,
    space: string | null,
    consent: RosterRerunSettings,
  ) {
    const result = await api("review/" + reviewId, undefined, space);
    const view = rosterRerunConsentView.parse(result.rerunConsent);
    if (
      result.id !== reviewId ||
      result.botId !== botId ||
      result.digest !== current.digest ||
      result.status !== "approved" ||
      view.grant?.preferredSeconds !== consent.preferredSeconds ||
      view.grant?.maximumSeconds !== consent.maximumSeconds
    )
      throw new Error("Saved rerun consent not confirmed");
    return view;
  }
  async function queueRun(
    current: CurrentReview,
    space: string | null,
    approve: boolean,
    consent?: RosterRerunSettings,
  ) {
    requestId.current ??= crypto.randomUUID();
    const nonce = requestId.current;
    const response = await api(
      "run",
      {
        id: reviewId,
        botId,
        digest: current.digest,
        minutes,
        requestId: nonce,
        ...(approve
          ? { approve: { confirmed: true, ...(consent ? { delegation: consent } : {}) } }
          : {}),
      },
      space,
    );
    if (response.id !== reviewId || response.requestId !== nonce)
      throw new Error("Run request not confirmed");
    if (response.digest !== current.digest || response.status !== "approved")
      throw new Error("Approval not confirmed");
    if (response.queued === false && response.alreadyEnded === true) return "ended";
    if (response.queued !== true || response.alreadyEnded)
      throw new Error("Run request not confirmed");
    return response.waiting === true ? "waiting" : "requested";
  }
  function requestRun(current: CurrentReview, approve = false) {
    if (
      busy ||
      queued ||
      current.hints?.activeRun ||
      current.hints?.currentForReruns === false ||
      !current.timedRunAvailable ||
      !validDuration ||
      (approve && !confirmed)
    )
      return;
    write.run(async (scope) => {
      setError("");
      const consent = approve ? newConsent(current) : undefined;
      try {
        const state = await queueRun(current, scope.spaceId, approve, consent);
        if (scope.isCurrent()) {
          const approved = {
            ...current,
            runPhase: undefined,
            status: "approved",
            expiresAt: null,
            hints: { ...current.hints, lastMinutes: minutes },
          };
          setReview(approved);
          setQueued(state);
          edited.current = false;
          setDuration(suggestedLimit(approved) || String(minutes));
          setDelegateMinutes(null);
          requestId.current = null;
          if (consent) {
            const view = await readSavedConsent(current, scope.spaceId, consent).catch(
              () => undefined,
            );
            if (scope.isCurrent()) {
              if (view) setReview({ ...approved, rerunConsent: view });
              else setError("Run request recorded. The saved rerun limit could not be confirmed.");
            }
          }
        }
      } catch (error) {
        if (scope.isCurrent())
          setError(
            error instanceof RosterRulesPendingError ? (
              <Trans>Some rule changes still need review. No new run was queued.</Trans>
            ) : error instanceof RosterBusyError ? (
              "Another request or roster job is active. No new run was queued."
            ) : (
              "Request not confirmed. Check the review and existing run before retrying."
            ),
          );
      }
    });
  }
  function canDecide() {
    return !busy && confirmed && Date.parse(review?.expiresAt ?? "") > Date.now();
  }
  function decide(decision: "approve" | "reject", approveOnly = false) {
    if (!review || review.historical || review.status !== "pending" || !canDecide()) return;
    const withRun =
      decision === "approve" && !approveOnly && review.timedRunAvailable && duration !== "";
    if (withRun) return requestRun(review, true);
    write.run(async (scope) => {
      setError("");
      const consent = decision === "approve" ? newConsent(review) : undefined;
      try {
        const result = await api(
          "decide",
          {
            id: reviewId,
            digest: review.digest,
            decision,
            confirmed: true,
            ...(consent ? { delegation: consent } : {}),
          },
          scope.spaceId,
        );
        const status = decision === "approve" ? "approved" : "rejected";
        if (result.id !== reviewId || result.digest !== review.digest || result.status !== status)
          throw new Error("Decision changed");
        if (!scope.isCurrent()) return;
        const decided = { ...review, status };
        setReview(decided);
        setDelegateMinutes(null);
        if (consent) {
          const view = await readSavedConsent(review, scope.spaceId, consent).catch(
            () => undefined,
          );
          if (!scope.isCurrent()) return;
          if (view) setReview({ ...decided, rerunConsent: view });
          else setError("Approval recorded. The saved rerun limit could not be confirmed.");
        }
      } catch {
        if (scope.isCurrent())
          setError(
            "Decision not confirmed. Refresh and check the exact revision, expiry and your manager account.",
          );
      }
    });
  }
  const retirement = review?.draftRetirement && (
    <div className="min-w-0 space-y-2 text-body-sm">
      {deliveryRetired ? (
        <p role="status">
          <Trans>Pending delivery closed. Existing files were kept. No solve started.</Trans>
        </p>
      ) : (
        <details className="space-y-2">
          <summary className="cursor-pointer">
            <Trans>Close pending draft delivery</Trans>
          </summary>
          <p>
            {review.draftRetirement.reason === "expired" ? (
              <Trans>The approval for this draft expired.</Trans>
            ) : (
              <Trans>A newer policy was approved.</Trans>
            )}{" "}
            <Trans>
              Closing stops delivery of the remaining drafts and keeps existing files. It does not
              start a new solve.
            </Trans>
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => changeDraftDelivery(review, true)}
          >
            <Check size={16} aria-hidden="true" />
            <Trans>Confirm close delivery</Trans>
          </Button>
        </details>
      )}
      {review.historical && error && <p role="alert">{error}</p>}
    </div>
  );
  if (review?.historical)
    return (
      <div className="flex min-w-0 items-start gap-2 text-body-sm text-muted-foreground">
        <History className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-2">
          <p>
            {review.recordedStatus === "approved" ? (
              <Trans>Prior approval. Review the current policy before a new run.</Trans>
            ) : (
              <Trans>Past policy review. No action is available on this version.</Trans>
            )}
          </p>
          {retirement}
        </div>
      </div>
    );
  if (review?.approvalMode === "manager_chat" || (!review && !error)) return null;
  function changeDuration(value: string) {
    setDuration(value);
    setDelegateMinutes(null);
    edited.current = true;
    requestId.current = null;
  }
  const durationInput = (
    <Field className="max-w-52">
      <FieldLabel htmlFor={durationId}>
        <Trans>Time limit (minutes)</Trans>
      </FieldLabel>
      <Input
        id={durationId}
        type="number"
        min={1}
        max={maxMinutes}
        step={1}
        inputMode="numeric"
        disabled={busy}
        value={duration}
        onChange={(event) => changeDuration(event.target.value)}
      />
    </Field>
  );
  const timeOptions = review && (
    <details className="min-w-0 text-body-sm">
      <summary className="cursor-pointer py-1 font-medium">
        {validDuration ? (
          !edited.current && review.status === "pending" && !review.hints?.requestedMinutes ? (
            <Trans>Suggested limit: {minutes} min</Trans>
          ) : (
            <Trans>Run limit: {minutes} min</Trans>
          )
        ) : duration ? (
          <Trans>Choose 1 to {maxMinutes} minutes</Trans>
        ) : review.status === "pending" ? (
          <Trans>Add a run</Trans>
        ) : (
          <Trans>Choose a run limit</Trans>
        )}
      </summary>
      <div className="flex flex-wrap items-end gap-2 py-2">
        {durationInput}
        {review.hints?.lastMinutes != null &&
          review.hints.lastMinutes > 0 &&
          review.hints.lastMinutes <= maxMinutes &&
          review.hints.lastMinutes !== minutes && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => changeDuration(String(review.hints?.lastMinutes))}
            >
              <History size={16} aria-hidden="true" />
              <Trans>Use last limit: {review.hints.lastMinutes} min</Trans>
            </Button>
          )}
      </div>
    </details>
  );
  const details = review && (
    <>
      <PolicyRuleChanges reason={review.review.reason} changes={review.ruleChanges} />
      <details className="space-y-2 text-body-sm">
        <summary className="cursor-pointer text-muted-foreground">
          <Trans>Full rules and supporting files</Trans>
        </summary>
        <details>
          <summary>
            <Trans>Source changes</Trans>
          </summary>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-label">
            {review.review.snapshot.sourceDiff || "No source difference"}
          </pre>
        </details>
        <details>
          <summary>
            <Trans>Rule text changes</Trans>
          </summary>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-label">
            {review.review.snapshot.cnlDiff || "No controlled-language difference"}
          </pre>
        </details>
        <details>
          <summary>
            <Trans>Full proposed rules</Trans>
          </summary>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-label">
            {review.review.snapshot.candidate.cnl}
          </pre>
          <p className="break-all text-label">Digest: {review.digest}</p>
        </details>
        <details>
          <summary>
            <Trans>Input files</Trans>
          </summary>
          <ul className="max-h-60 overflow-auto text-label">
            {[
              ...(review.review.snapshot.candidate.inputs ?? []),
              ...(review.review.snapshot.candidate.dependencies ?? []),
            ].map((pin, index) => (
              <li key={index} className="py-1 break-all">
                {pin.path}
                <br />
                SHA-256: {pin.sha256}
              </li>
            ))}
          </ul>
        </details>
      </details>
    </>
  );
  const unavailable = review?.runUnavailable && (
    <p role="status" className="text-body-sm text-muted-foreground">
      <Trans>
        Automatic running is unavailable for this revision. Approval saves the rules only.
      </Trans>
    </p>
  );
  if (review?.status === "approved" && review.review.purpose !== "bounded_exception")
    return (
      <section
        aria-label="Recorded policy change"
        className="w-full min-w-0 max-w-3xl space-y-2 text-body"
      >
        <details className="space-y-3">
          <summary className="cursor-pointer">
            <Check className="mr-2 inline-block" size={16} />
            Policy change recorded
          </summary>
          {details}
          <p>
            <Trans>Approval covers the rules, not a finished roster.</Trans>
          </p>
        </details>
        {retirement}
        {unavailable}
        {review.runPhase && !review.draftDelivery && !review.draftRetirement && (
          <p role="status" className="text-body-sm">
            {review.runPhase === "starting" && <Trans>Starting the roster</Trans>}
            {review.runPhase === "monitoring" && <Trans>Monitoring the roster</Trans>}
            {review.runPhase === "checking" && (
              <Trans>Checking the roster and preparing files</Trans>
            )}
            {review.runPhase === "delivered" && (
              <Trans>Roster checked. Verified files attached.</Trans>
            )}
            {review.runPhase === "infeasible" && <Trans>No roster meets all approved rules.</Trans>}
            {review.runPhase === "stopped" && (
              <Trans>Stopped without a roster. A rule conflict was not proved.</Trans>
            )}
            {review.runPhase === "attention" && (
              <Trans>Check the existing job before starting another run.</Trans>
            )}
          </p>
        )}
        {review.draftDelivery && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy || deliveryQueued}
              onClick={() => changeDraftDelivery(review)}
            >
              <FileCheck size={16} aria-hidden="true" />
              <Trans>Resume draft delivery</Trans>
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Refresh draft delivery status"
              disabled={busy}
              onClick={() => void refresh().catch(() => setError("Review unavailable."))}
            >
              <RefreshCw aria-hidden="true" />
            </Button>
            <span role="status" className="text-muted-foreground">
              {deliveryQueued ? (
                <Trans>Draft delivery requested</Trans>
              ) : (
                <Trans>Uses the completed roster. No new solve.</Trans>
              )}
            </span>
          </div>
        )}
        {!review.draftDelivery && !review.draftRetirement && review.timedRunAvailable && (
          <div className="flex flex-wrap items-center gap-2">
            {timeOptions}
            <Button
              type="button"
              variant="outline"
              disabled={
                busy ||
                !validDuration ||
                !!queued ||
                review.hints?.activeRun === true ||
                review.hints?.currentForReruns === false
              }
              onClick={() => requestRun(review)}
            >
              <Play size={16} aria-hidden="true" />
              <Trans>Run again</Trans>
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Refresh run status"
              title="Refresh run status"
              disabled={busy}
              onClick={() => void refresh().catch(() => setError("Review unavailable."))}
            >
              <RefreshCw aria-hidden="true" />
            </Button>
            {review.hints?.currentForReruns === false ? (
              <span role="status">
                <Trans>Use the latest approved rules to run again.</Trans>
              </span>
            ) : queued === "ended" ? (
              <span role="status">
                <Trans>Previous request ended. No new run was queued.</Trans>
              </span>
            ) : review.runPhase ? null : review.hints?.activeRun ? (
              <span role="status">
                <Trans>Another request or roster job is active.</Trans>
              </span>
            ) : (
              queued && (
                <span role="status">
                  {queued === "waiting" ? (
                    <Trans>Queued behind the current reply</Trans>
                  ) : (
                    <Trans>Run requested</Trans>
                  )}
                  {review.hints?.lastMinutes && (
                    <Trans> · {review.hints.lastMinutes} min limit</Trans>
                  )}
                </span>
              )
            )}
          </div>
        )}
        {!review.draftDelivery &&
          !review.draftRetirement &&
          review.timedRunAvailable &&
          (review.rerunConsent || review.hints) && (
            <details className="space-y-2 text-body-sm">
              <summary className="cursor-pointer text-muted-foreground">
                <Trans>Rerun settings and history</Trans>
              </summary>
              {review.rerunConsent && (
                <div className="space-y-1.5 text-body-sm">
                  {review.rerunConsent.grant ? (
                    <p>
                      {review.rerunConsent.grant.maximumSeconds % 60 === 0 ? (
                        <Trans>
                          Saved chat rerun limit: {review.rerunConsent.grant.maximumSeconds / 60}{" "}
                          min
                        </Trans>
                      ) : (
                        <Trans>
                          Saved chat rerun limit: {review.rerunConsent.grant.maximumSeconds} s
                        </Trans>
                      )}
                    </p>
                  ) : null}
                  <p className="text-muted-foreground">
                    <Trans>
                      Only when you ask in this chat, for the same policy and inputs. Drafts stay
                      here.
                    </Trans>{" "}
                    {review.rerunConsent.grant ? (
                      <Trans>
                        Expires {new Date(review.rerunConsent.grant.expiresAt).toLocaleDateString()}
                        .
                      </Trans>
                    ) : (
                      <Trans>Applies for 30 days.</Trans>
                    )}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => changeDelegation(review)}
                      disabled={
                        busy ||
                        !validDuration ||
                        (review.rerunConsent.grant?.maximumSeconds === minutes * 60 &&
                          review.rerunConsent.grant.preferredSeconds === minutes * 60)
                      }
                    >
                      <Check size={16} aria-hidden="true" />
                      {review.rerunConsent.grant ? (
                        <Trans>Update rerun limit</Trans>
                      ) : (
                        <Trans>Save rerun limit</Trans>
                      )}
                    </Button>
                    {review.rerunConsent.grant && (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => changeDelegation(review, true)}
                      >
                        <ShieldMinus size={16} aria-hidden="true" />
                        <Trans>Revoke rerun limit</Trans>
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {review.timedRunAvailable && review.hints && (
                <div className="space-y-2 text-body-sm">
                  {review.hints.lastElapsedSeconds != null && (
                    <p className="text-muted-foreground">
                      <Trans>Last solve: {Math.ceil(review.hints.lastElapsedSeconds)} s</Trans>
                      {review.hints.medianSeconds != null &&
                        (review.hints.sampleCount ?? 0) >= 3 && (
                          <Trans>
                            {" "}
                            · Median: {Math.ceil(review.hints.medianSeconds)} s across{" "}
                            {review.hints.sampleCount} runs
                          </Trans>
                        )}
                    </p>
                  )}
                  {!review.rerunConsent &&
                    (review.hints.defaultMinutes ||
                      (validDuration && review.hints.currentForReruns !== false)) && (
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={!!review.hints.defaultMinutes}
                          onChange={() => changePreference(review)}
                        />
                        {review.hints.defaultMinutes &&
                        (review.hints.defaultMinutes > maxMinutes ||
                          review.hints.currentForReruns === false) ? (
                          <Trans>
                            Saved rerun limit: {review.hints.defaultMinutes} min (paused)
                          </Trans>
                        ) : (
                          <Trans>
                            Use up to {review.hints.defaultMinutes ?? minutes} min when I say
                            “rerun” for this revision
                          </Trans>
                        )}
                      </label>
                    )}
                </div>
              )}
            </details>
          )}
        {error && (
          <>
            <p role="alert" className="text-destructive">
              {error}
            </p>
          </>
        )}
      </section>
    );
  return (
    <section
      aria-label="Manager policy approval"
      className="w-full min-w-0 max-w-3xl space-y-3 rounded-lg border border-border p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-body-lg font-semibold">
          {review?.review.purpose === "person_amendment" ? (
            <Trans>Review an individual rule change</Trans>
          ) : review?.review.purpose === "bounded_exception" ? (
            <Trans>Review a rule exception</Trans>
          ) : review?.review.purpose === "new_policy" ? (
            <Trans>Review new roster rules</Trans>
          ) : (
            <Trans>Review roster changes</Trans>
          )}
        </h3>
        <button
          type="button"
          title="Refresh approval"
          aria-label="Refresh approval"
          disabled={busy}
          onClick={() => void refresh().catch(() => setError("Review unavailable."))}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      {error && (
        <p role="alert" className="text-body text-destructive">
          {error}
        </p>
      )}
      {!review && !error && <p role="status">Loading review...</p>}
      {review && (
        <>
          {details}
          {review.status !== "pending" && (
            <p role="status" className="text-body">
              {review.review.purpose === "bounded_exception" ? (
                <ExceptionStatus status={review.status} />
              ) : (
                <Trans>Status: {review.status}</Trans>
              )}
            </p>
          )}
          {review.status === "pending" && (
            <>
              {unavailable}
              {review.timedRunAvailable && (
                <div className="border-t border-border pt-2">{timeOptions}</div>
              )}
              {review.timedRunAvailable && review.rerunConsent && validDuration && (
                <label className="flex items-start gap-2 text-body-sm">
                  <input
                    type="checkbox"
                    checked={delegateMinutes !== null}
                    disabled={busy || !validDuration}
                    onChange={(event) => {
                      requestId.current = null;
                      setDelegateMinutes(event.target.checked ? minutes : null);
                    }}
                  />
                  <Trans>
                    Optional: For 30 days, allow reruns up to {minutes} min each when I ask here.
                    Rules and inputs must stay the same.
                  </Trans>
                </label>
              )}
              <label className="flex items-start gap-2 text-body">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                <Trans>I reviewed these rules and input files.</Trans>
              </label>
              <div className="flex flex-wrap gap-2">
                {review.timedRunAvailable && duration !== "" && (
                  <Button
                    type="button"
                    className="max-sm:w-full"
                    disabled={
                      !canDecide() ||
                      !validDuration ||
                      review.hints?.activeRun ||
                      review.hints?.currentForReruns === false
                    }
                    onClick={() => void decide("approve")}
                  >
                    <Check size={16} />
                    <Trans>Approve and run</Trans>
                  </Button>
                )}
                <Button
                  type="button"
                  className="max-sm:flex-1"
                  variant={duration ? "ghost" : "default"}
                  disabled={!canDecide()}
                  onClick={() => decide("approve", true)}
                >
                  <Trans>Approve only</Trans>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="max-sm:flex-1"
                  disabled={!canDecide()}
                  onClick={() => void decide("reject")}
                >
                  <X size={16} />
                  <Trans>Reject</Trans>
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
