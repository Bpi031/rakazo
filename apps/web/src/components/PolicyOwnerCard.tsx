import { Trans } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import { Button, Field, FieldLabel, Input } from "@rakazo/ui-web";
import { Check, History, Play, RefreshCw, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { RpcClient } from "../lib/query/rpc";
import { useBoundSpaceId } from "../lib/query/space-rpc";
import { useManagedOperation } from "../lib/query/use-managed-operation";
import { withSpaceHeaders } from "../lib/rpc";

type ReviewIdentity = {
  id: string;
  botId: string;
  digest: string;
  expiresAt: string | null;
  approvalMode?: "manager_chat" | "owner_review";
};
type CurrentReview = ReviewIdentity & {
  historical?: false;
  status: string;
  timedRunAvailable?: boolean;
  maximumMinutes?: number;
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
  review: {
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
  const hint =
    review.status === "pending"
      ? review.hints?.requestedMinutes
      : (review.hints?.defaultMinutes ?? review.hints?.lastMinutes);
  return hint && hint <= (review.maximumMinutes ?? 1440) ? String(hint) : "";
}
class RosterBusyError extends Error {}
async function api(path: string, body?: unknown, spaceId?: string | null) {
  const response = await fetch("/api/policy-workflow/" + path, {
    method: body ? "POST" : "GET",
    credentials: "same-origin",
    headers: withSpaceHeaders(body ? { "content-type": "application/json" } : {}, spaceId),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (path === "run" && response.status === 409 && (await response.json()).code === "ROSTER_BUSY")
    throw new RosterBusyError();
  if (!response.ok) throw new Error("Review unavailable or changed");
  return response.json();
}
export function PolicyOwnerCard(props: { botId: string; reviewId: string }) {
  const spaceId = useBoundSpaceId();
  return <ReviewCard key={JSON.stringify([spaceId, props.botId, props.reviewId])} {...props} />;
}
function ReviewCard({ botId, reviewId }: { botId: string; reviewId: string }) {
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [continued, setContinued] = useState(false);
  const [duration, setDuration] = useState("");
  const [queued, setQueued] = useState<false | "waiting" | "requested" | "ended">(false);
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
      if (!edited.current || value.digest !== review?.digest) setDuration(suggestedLimit(value));
      requestId.current = null;
      setQueued(false);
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
    setContinued(false);
    setDuration("");
    setQueued(false);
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
  async function continueInChat(client: RpcClient) {
    await client.threads.followUp({
      botId,
      clientNonce: "policy-approval:" + reviewId,
      text: "Policy approved. Continue the existing request.",
    });
  }
  async function queueRun(current: CurrentReview, space: string | null, approve: boolean) {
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
        ...(approve ? { approve: { confirmed: true } } : {}),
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
      !current.timedRunAvailable ||
      !validDuration ||
      (approve && !confirmed)
    )
      return;
    write.run(async (scope) => {
      setError("");
      try {
        const state = await queueRun(current, scope.spaceId, approve);
        if (scope.isCurrent()) {
          setReview({
            ...current,
            status: "approved",
            expiresAt: null,
            hints: { ...current.hints, lastMinutes: minutes },
          });
          setQueued(state);
          edited.current = false;
          const saved = current.hints?.defaultMinutes;
          setDuration(String(saved && saved <= maxMinutes ? saved : minutes));
          requestId.current = null;
        }
      } catch (error) {
        if (scope.isCurrent())
          setError(
            error instanceof RosterBusyError
              ? "Another request or roster job is active. No new run was queued."
              : "Request not confirmed. Check the review and existing run before retrying.",
          );
      }
    });
  }
  function decide(decision: "approve" | "reject", approveOnly = false) {
    if (!review || review.historical || busy || !confirmed) return;
    const withRun =
      decision === "approve" && !approveOnly && review.timedRunAvailable && duration !== "";
    if (withRun) return requestRun(review, true);
    write.run(async (scope, client) => {
      setError("");
      try {
        const result = await api(
          "decide",
          { id: reviewId, digest: review.digest, decision, confirmed: true },
          scope.spaceId,
        );
        const status = decision === "approve" ? "approved" : "rejected";
        if (result.id !== reviewId || result.digest !== review.digest || result.status !== status)
          throw new Error("Decision changed");
        if (!scope.isCurrent()) return;
        setReview({ ...review, status });
        if (decision === "approve" && !approveOnly) {
          try {
            await continueInChat(client);
            if (scope.isCurrent()) {
              setContinued(true);
            }
          } catch {
            if (scope.isCurrent())
              setError(
                "Approval recorded. Continuation not confirmed; check chat or use Continue in chat.",
              );
          }
        }
      } catch {
        if (scope.isCurrent())
          setError(
            "Decision not confirmed. Refresh and check the exact revision, expiry and your manager account.",
          );
      }
    });
  }
  if (review?.historical)
    return (
      <div className="flex min-w-0 items-start gap-2 text-body-sm text-muted-foreground">
        <History className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p>
          {review.recordedStatus === "approved" ? (
            <Trans>Prior approval. Review the current policy before a new run.</Trans>
          ) : (
            <Trans>Past policy review. No action is available on this version.</Trans>
          )}
        </p>
      </div>
    );
  if (review?.approvalMode === "manager_chat" || (!review && !error)) return null;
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
        onChange={(event) => {
          setDuration(event.target.value);
          edited.current = true;
          requestId.current = null;
        }}
      />
    </Field>
  );
  const details = review && (
    <>
      <div className="min-w-0 text-body">
        <ChatMarkdown>{review.review.reason}</ChatMarkdown>
      </div>
      <details>
        <summary>Source changes</summary>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-label">
          {review.review.snapshot.sourceDiff || "No source difference"}
        </pre>
      </details>
      <details>
        <summary>Controlled-language changes</summary>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-label">
          {review.review.snapshot.cnlDiff || "No controlled-language difference"}
        </pre>
      </details>
      <details>
        <summary>Full candidate policy review</summary>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-label">
          {review.review.snapshot.candidate.cnl}
        </pre>
        <p className="break-all text-label">Digest: {review.digest}</p>
      </details>
      <details>
        <summary>Captured input files</summary>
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
    </>
  );
  if (review?.status === "approved")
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
          <p>Feasibility and workbook validation are separate.</p>
        </details>
        {review.timedRunAvailable && (
          <div className="flex flex-wrap items-end gap-2">
            {durationInput}
            <Button
              type="button"
              variant="outline"
              disabled={busy || !validDuration || !!queued || review.hints?.activeRun === true}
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
            {queued === "ended" ? (
              <span role="status">
                <Trans>Previous request ended. No new run was queued.</Trans>
              </span>
            ) : review.hints?.activeRun ? (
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
        {review.timedRunAvailable && review.hints && (
          <div className="space-y-2 text-body-sm">
            {review.hints.lastElapsedSeconds != null && (
              <p className="text-muted-foreground">
                <Trans>Last solve: {Math.ceil(review.hints.lastElapsedSeconds)} s</Trans>
                {review.hints.medianSeconds != null && (review.hints.sampleCount ?? 0) >= 3 && (
                  <Trans>
                    {" "}
                    · Median: {Math.ceil(review.hints.medianSeconds)} s across{" "}
                    {review.hints.sampleCount} runs
                  </Trans>
                )}
              </p>
            )}
            {(review.hints.defaultMinutes ||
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
                  <Trans>Saved rerun limit: {review.hints.defaultMinutes} min (paused)</Trans>
                ) : (
                  <Trans>
                    Use up to {review.hints.defaultMinutes ?? minutes} min when I say “rerun” for
                    this revision
                  </Trans>
                )}
              </label>
            )}
          </div>
        )}
        {error && (
          <>
            <p role="alert" className="text-destructive">
              {error}
            </p>
            {error.includes("Continuation") && (
              <button
                type="button"
                disabled={busy || continued}
                className="rounded border border-border px-3 py-2 disabled:opacity-40"
                onClick={() =>
                  write.run(async (scope, client) => {
                    try {
                      await continueInChat(client);
                      if (scope.isCurrent()) {
                        setContinued(true);
                        setError("");
                      }
                    } catch {
                      if (scope.isCurrent())
                        setError("Continuation not confirmed. Check chat before retrying.");
                    }
                  })
                }
              >
                Continue in chat
              </button>
            )}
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
          {review?.review.purpose === "person_amendment"
            ? "Review person-specific policy change"
            : review?.review.purpose === "bounded_exception"
              ? "Review bounded rule exception"
              : "Review policy correction"}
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
          <p className="text-body">
            Status: {review.status}. Feasibility and workbook validation are separate.
          </p>
          {review.status === "pending" && (
            <>
              {review.timedRunAvailable && (
                <div className="flex flex-wrap items-end gap-2">
                  {durationInput}
                  {!duration &&
                    review.hints?.lastMinutes != null &&
                    review.hints.lastMinutes <= maxMinutes && (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setDuration(String(review.hints?.lastMinutes))}
                      >
                        <History size={16} aria-hidden="true" />
                        <Trans>Use last limit: {review.hints.lastMinutes} min</Trans>
                      </Button>
                    )}
                </div>
              )}
              <label className="flex items-start gap-2 text-body">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                <Trans>I reviewed this exact revision and its inputs.</Trans>
              </label>
              <div className="flex flex-wrap gap-3">
                <Button
                  type="button"
                  disabled={
                    busy ||
                    !confirmed ||
                    (review.timedRunAvailable && duration !== "" && !validDuration) ||
                    !review.expiresAt ||
                    Date.parse(review.expiresAt) <= Date.now()
                  }
                  onClick={() => void decide("approve")}
                >
                  <Check size={16} />
                  {review.timedRunAvailable && duration ? (
                    <Trans>Approve and run</Trans>
                  ) : (
                    <Trans>Approve and continue</Trans>
                  )}
                </Button>
                {review.timedRunAvailable && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={
                      busy ||
                      !confirmed ||
                      !review.expiresAt ||
                      Date.parse(review.expiresAt) <= Date.now()
                    }
                    onClick={() => decide("approve", true)}
                  >
                    <Trans>Approve only</Trans>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || !confirmed}
                  onClick={() => void decide("reject")}
                >
                  <X size={16} />
                  Reject
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
