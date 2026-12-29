import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  CallRequestDoctorView,
  CallRequestGuestView,
  CallRequestKind,
  CallRequestManagerView,
  CallRequestPortalSignIn,
  CallRequestRow,
  CallRequestSubmitted,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  FieldGroup,
  Input,
  InputRevealLabelsProvider,
  Label,
  OptionSelect,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@rakazo/ui-web";

import { ArrowLeft, CircleMinus, Download, Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router-dom";
import {
  CallRequestApiError,
  callMonthCsv,
  callRequestApi,
  callRequestGroup,
  currentCallMonth,
  duplicateCallRequests,
  groupCallRequests,
  isRosterRequest,
} from "../lib/call-requests";
import { downloadCsv } from "../lib/csv";
import { loadUiCatalog } from "../lib/locale/i18n";
import type { SaveScope } from "../lib/query/query";
import { useManagedOperation } from "../lib/query/use-managed-operation";
import { useEventListener } from "../lib/use-event-listener";
import { DutyFields, RequestKind } from "./call-requests/DutyFields";
import type { RequestRemovalDecision } from "./call-requests/ExcludeRequestDialog";
import { ExcludeRequestDialog } from "./call-requests/ExcludeRequestDialog";
import type { GuestSession } from "./call-requests/GuestRegistration";
import { GuestRegistration } from "./call-requests/GuestRegistration";
import type { ExclusionNotice } from "./call-requests/MonthRequests";
import { MonthRequests } from "./call-requests/MonthRequests";
import { CallRequestPortalSettings } from "./call-requests/PortalSettings";
import { GuestLeave } from "./hospital/leave/GuestLeave";

function useDutyRequestsTitle(guest = false) {
  const { t } = useLingui();
  const title = guest ? t`Duty requests and leave` : t`Duty Requests`;
  useEffect(() => {
    const previous = document.title;
    document.title = title;
    return () => {
      if (document.title === title) document.title = previous;
    };
  }, [title]);
  return title;
}

function Page({ children, doctorLanguage }: { children: ReactNode; doctorLanguage?: string }) {
  return (
    <main
      className="h-full overflow-y-auto bg-background text-foreground"
      lang={doctorLanguage}
      dir={doctorLanguage ? "ltr" : undefined}
    >
      <div className="mx-auto w-full max-w-6xl space-y-7 px-4 py-7 sm:px-8 sm:py-10">
        {children}
      </div>
    </main>
  );
}

function usePageSignal() {
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const next = new AbortController();
    controller.current = next;
    return () => next.abort();
  }, []);
  return controller;
}

const doctorLanguages = [
  { value: "en", label: "English" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "zh-CN", label: "简体中文" },
] as const;
type DoctorLanguage = (typeof doctorLanguages)[number]["value"];

export function DoctorCallRequestsPage({ portalId }: { portalId: string }) {
  const [language, setLanguage] = useState<DoctorLanguage>("en");
  const [portalI18n] = useState(() => setupI18n({ locale: "en" }));

  useEffect(() => {
    let cancelled = false;
    void loadUiCatalog(language).then(
      (messages) => {
        if (!cancelled) {
          portalI18n.load(language, messages);
          portalI18n.activate(language);
        }
      },
      () => {
        if (!cancelled) setLanguage("en");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [language, portalI18n]);

  return (
    <I18nProvider i18n={portalI18n}>
      <DoctorCallRequestsPortal
        key={portalId}
        base={`/${encodeURIComponent(portalId)}`}
        language={language}
        onLanguageChange={setLanguage}
      />
    </I18nProvider>
  );
}

function DoctorCallRequestsPortal({
  base,
  language,
  onLanguageChange,
}: {
  base: string;
  language: DoctorLanguage;
  onLanguageChange: (language: DoctorLanguage) => void;
}) {
  const { i18n, t } = useLingui();
  const title = useDutyRequestsTitle(true);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<"credentials" | "rate-limit" | "expired" | "other" | null>(
    null,
  );
  const signIn = useManagedOperation();
  const signOut = useManagedOperation();
  const busy = signIn.pending || signOut.pending;
  const signInAttempt = useRef<AbortController | null>(null);
  useEffect(() => () => signInAttempt.current?.abort(), []);
  const revoke = useCallback(async () => {
    if (!sessionToken) return;
    try {
      await callRequestApi(`${base}/sign-out`, { body: {}, sessionToken });
    } catch (cause) {
      if (!(cause instanceof CallRequestApiError && cause.status === 401)) throw cause;
    }
  }, [base, sessionToken]);
  const clearExpiredSession = useCallback(() => {
    void bestEffort("end invalid Guest session", revoke());
    setError("expired");
    setSessionToken(null);
    setUsername("");
    setPassword("");
  }, [revoke]);

  // A browser restoring this document must not restore its shared login or private request details.
  useEventListener(window, "pagehide", () => {
    signInAttempt.current?.abort();
    void bestEffort("end Guest session on page exit", revoke());
    flushSync(() => {
      setSessionToken(null);
      setUsername("");
      setPassword("");
      setError(null);
    });
  });

  function submitSignIn() {
    signOut.reset();
    signIn.run(async (scope) => {
      const controller = new AbortController();
      signInAttempt.current = controller;
      setError(null);
      try {
        const response = await callRequestApi<CallRequestPortalSignIn>(`${base}/sign-in`, {
          body: { username, password },
          signal: controller.signal,
        });
        if (!controller.signal.aborted && scope.isCurrent()) {
          setSessionToken(response.sessionToken);
          setPassword("");
        }
      } catch (cause) {
        if (!controller.signal.aborted && scope.isCurrent()) {
          const status = cause instanceof CallRequestApiError ? cause.status : undefined;
          if (status === 401) setError("credentials");
          else if (status === 429) setError("rate-limit");
          else setError("other");
        }
      } finally {
        signInAttempt.current = null;
      }
    });
  }

  return (
    <InputRevealLabelsProvider show={t`Show password`} hide={t`Hide password`}>
      <Page doctorLanguage={i18n.locale || "en"}>
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <div className="flex items-center gap-2">
            <OptionSelect
              value={language}
              options={doctorLanguages}
              onValueChange={onLanguageChange}
              aria-label={t`Language`}
              className="w-auto min-w-24 sm:min-w-28"
            />
            {sessionToken && (
              <Button
                variant="ghost"
                onClick={() => {
                  signOut.run(revoke);
                  setSessionToken(null);
                  setUsername("");
                  setPassword("");
                }}
              >
                <Trans>Sign out</Trans>
              </Button>
            )}
          </div>
        </header>
        {sessionToken ? (
          <GuestRequests
            base={base}
            sessionToken={sessionToken}
            onSessionExpired={clearExpiredSession}
          />
        ) : (
          <form
            className="mx-auto w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5"
            onSubmit={(event) => {
              event.preventDefault();
              if (username.trim() && password) submitSignIn();
            }}
          >
            <p className="text-body font-medium">
              <Trans>Guest sign-in for rotating doctors</Trans>
            </p>
            <div className="space-y-2">
              <Label htmlFor="doctor-portal-username">
                <Trans>Username</Trans>
              </Label>
              <Input
                id="doctor-portal-username"
                autoComplete="off"
                autoCapitalize="none"
                required
                maxLength={80}
                disabled={busy}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="doctor-portal-password">
                <Trans>Password</Trans>
              </Label>
              <Input
                id="doctor-portal-password"
                type="password"
                autoComplete="off"
                required
                maxLength={128}
                disabled={busy}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {signOut.error && (
              <p role="alert" className="text-sm text-destructive">
                <Trans>This page was cleared. The server could not confirm sign-out.</Trans>
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error === "credentials" && <Trans>Incorrect username or password.</Trans>}
                {error === "rate-limit" && (
                  <Trans>Too many sign-in attempts. Try again later.</Trans>
                )}
                {error === "expired" && <Trans>Your session ended. Sign in again.</Trans>}
                {error === "other" && <Trans>The request could not be completed.</Trans>}
              </p>
            )}
            <Button type="submit" disabled={busy || !username.trim() || !password}>
              <Trans>Sign in</Trans>
            </Button>
          </form>
        )}
      </Page>
    </InputRevealLabelsProvider>
  );
}

function GuestRequests(session: GuestSession) {
  const [guest, setGuest] = useState<CallRequestGuestView>();
  const [lost, setLost] = useState(false);
  const [leaveActive, setLeaveActive] = useState(false);
  if (!guest) return <GuestRegistration {...session} onRegistered={setGuest} />;
  if (guest.state !== "registered")
    return (
      <p role="status" className="text-body">
        <Trans>Awaiting manager verification. Sign in again once approved.</Trans>
      </p>
    );
  if (lost)
    return (
      <p role="alert" className="text-body text-destructive">
        <Trans>
          Your profile is no longer available. Sign out and ask your manager to check the Corp ID.
        </Trans>
      </p>
    );
  return (
    <Tabs
      defaultValue="duty"
      className="gap-5"
      onValueChange={(value) => setLeaveActive(value === "leave")}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="duty">
            <Trans>Duty requests</Trans>
          </TabsTrigger>
          <TabsTrigger value="leave">
            <Trans context="doctor time off">Leave</Trans>
          </TabsTrigger>
        </TabsList>
        <p className="wrap-anywhere text-body-sm">
          <span className="font-medium">{guest.name}</span> ({guest.corpId})
        </p>
      </div>
      <TabsContent value="duty" keepMounted className="space-y-4">
        <DoctorRequestForm
          {...session}
          guest={guest}
          onRename={(name) => setGuest({ ...guest, name })}
          onLost={() => setLost(true)}
        />
      </TabsContent>
      <TabsContent value="leave" keepMounted>
        <GuestLeave {...session} active={leaveActive} />
      </TabsContent>
    </Tabs>
  );
}

function DoctorRequestForm({
  base,
  sessionToken,
  onSessionExpired,
  guest,
  onRename,
  onLost,
}: GuestSession & {
  guest: CallRequestGuestView;
  onRename: (name: string) => void;
  onLost: () => void;
}) {
  const { t } = useLingui();
  const { corpId } = guest;
  const pendingOperations = useRef(new Map<string, string>());
  const [own, setOwn] = useState<CallRequestSubmitted[]>([]);
  const [date, setDate] = useState("");
  const [kind, setKind] = useState<CallRequestKind | "">("");
  const write = useManagedOperation();
  const busy = write.pending;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pageSignal = usePageSignal();
  const showRequestError = useCallback(
    (cause: unknown) => {
      const status = cause instanceof CallRequestApiError ? cause.status : undefined;
      if (
        status === 401 ||
        (cause instanceof CallRequestApiError && cause.code === "profile_changed")
      )
        onSessionExpired();
      else if (status === 409)
        setError(
          cause instanceof Error
            ? cause.message
            : t`Review the existing requests before submitting again.`,
        );
      else if (status === 400) setError(t`Check the Corp ID, date and category.`);
      else setError(t`The request could not be completed.`);
    },
    [onSessionExpired, t],
  );

  function run(action: (signal: AbortSignal, scope: SaveScope) => Promise<void>) {
    const signal = pageSignal.current?.signal;
    if (!signal) return;
    write.run(async (scope) => {
      setError("");
      setNotice("");
      try {
        await action(signal, scope);
      } catch (cause) {
        if (!signal.aborted && scope.isCurrent()) showRequestError(cause);
      }
    });
  }

  return (
    <>
      <form
        autoComplete="off"
        className="rounded-xl border border-border bg-card p-4 sm:p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!date || !kind) return;
          run(async (signal, scope) => {
            const input = JSON.stringify([corpId.trim().toUpperCase(), date, kind]);
            if (!pendingOperations.current.has(input))
              pendingOperations.current.set(input, crypto.randomUUID());
            let response: CallRequestSubmitted;
            try {
              response = await callRequestApi<CallRequestSubmitted>(`${base}/requests`, {
                body: {
                  corpId,
                  confirmedName: guest.name,
                  date,
                  kind,
                  operationId: pendingOperations.current.get(input)!,
                },
                sessionToken,
                signal,
              });
            } catch (cause) {
              if (!(cause instanceof CallRequestApiError) || cause.status >= 500) {
                if (!signal.aborted && scope.isCurrent())
                  setError(
                    t`The submission may have been saved. Retry on this page. If you leave or sign in again, ask the manager to check before submitting it again.`,
                  );
                return;
              }
              if (cause.code === "identity_changed" && scope.isCurrent() && !signal.aborted) {
                const current = await callRequestApi<CallRequestDoctorView>(`${base}/doctor`, {
                  sessionToken,
                  signal,
                  body: { corpId },
                });
                if (signal.aborted || !scope.isCurrent()) return;
                if (current.state !== "registered" || !current.name) return onLost();
                onRename(current.name);
              }
              if (cause.status === 404 && !signal.aborted && scope.isCurrent()) return onLost();
              throw cause;
            }
            if (signal.aborted || !scope.isCurrent()) return;
            pendingOperations.current.delete(input);
            if (response.withdrawn) {
              setNotice(t`Request withdrawn.`);
              return;
            }
            setOwn((previous) => [
              response,
              ...previous.filter((item) => item.request.id !== response.request.id),
            ]);
            setDate("");
            setKind("");
            setNotice(t`Submitted. You can withdraw here until you refresh or leave this page.`);
          });
        }}
      >
        <fieldset disabled={busy}>
          <p className="mb-3 text-body-sm text-muted-foreground">
            <Trans>Up to 5 requests per month.</Trans>
          </p>
          <FieldGroup className="grid gap-4 md:grid-cols-[repeat(2,minmax(0,1fr))_auto] md:items-end">
            <DutyFields
              date={date}
              setDate={setDate}
              kind={kind}
              setKind={setKind}
              disabled={busy}
            />
            <Button type="submit" className="justify-self-start" disabled={busy || !date || !kind}>
              <Trans>Submit request</Trans>
            </Button>
          </FieldGroup>
        </fieldset>
      </form>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {own.length > 0 && (
        <section aria-labelledby="call-own-heading">
          <h2 id="call-own-heading" className="text-base font-semibold">
            <Trans>Just submitted</Trans>
          </h2>
          <ul className="mt-2 divide-y divide-border">
            {own.map(({ request, withdrawalToken }) => (
              <li key={request.id} className="flex items-center gap-3 py-2 text-sm">
                <div className="grid min-w-0 gap-x-3 gap-y-1 sm:flex sm:items-center">
                  <span className="break-words font-medium">{request.name}</span>
                  <span className="flex flex-wrap gap-x-2">
                    <span className="tabular-nums">{request.date}</span>
                    <span>
                      <RequestKind kind={request.kind} />
                    </span>
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="ms-auto"
                  disabled={busy}
                  onClick={() =>
                    run(async (signal, scope) => {
                      await callRequestApi(
                        `${base}/requests/${encodeURIComponent(request.id)}/delete`,
                        {
                          body: { withdrawalToken },
                          sessionToken,
                          signal,
                        },
                      );
                      if (signal.aborted || !scope.isCurrent()) return;
                      setOwn((previous) =>
                        previous.filter((item) => item.request.id !== request.id),
                      );
                      setNotice(t`Request withdrawn.`);
                    })
                  }
                >
                  <Undo2 aria-hidden="true" data-icon="inline-start" />
                  <Trans>Withdraw</Trans>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function ManagerCallRequestsPage() {
  const { t } = useLingui();
  const title = useDutyRequestsTitle();
  const [month, setMonth] = useState(currentCallMonth);
  const [loaded, setLoaded] = useState<CallRequestManagerView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const write = useManagedOperation();
  const busy = write.pending;
  const [exclusionNotice, setExclusionNotice] = useState<ExclusionNotice | null>(null);
  const [removing, setRemoving] = useState<RequestRemovalDecision | null>(null);
  const pageSignal = usePageSignal();
  const view = loaded?.month === month ? loaded : null;
  const rows = view?.requests ?? [];
  const groups = groupCallRequests(rows.filter(isRosterRequest));
  const duplicatesCount = duplicateCallRequests(groups).length;
  const unmatched = rows.filter((row) => !isRosterRequest(row));

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    setError("");
    setExclusionNotice(null);
    void callRequestApi<CallRequestManagerView>(`/manage?month=${month}`, {
      manager: true,
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setLoaded(result);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setLoadError(cause.message);
      });
    return () => controller.abort();
  }, [month, reload]);

  function run(action: (signal: AbortSignal, scope: SaveScope) => Promise<void>) {
    const signal = pageSignal.current?.signal;
    if (!signal) return;
    write.run(async (scope) => {
      setError("");
      try {
        await action(signal, scope);
      } catch (cause) {
        if (!signal.aborted && scope.isCurrent()) {
          setError(cause instanceof Error ? cause.message : t`The request could not be completed.`);
        }
      }
    });
  }

  function removeButton(row: CallRequestRow, text = false) {
    const labels = {
      no_duty: t`No duty`,
      no_call: t`No call`,
      no_round: t`No round`,
      prefer_call: t`Prefer call`,
      prefer_round: t`Prefer round`,
      other: t`Other`,
    };
    const group = callRequestGroup(row, rows);
    const position = group.findIndex((item) => item.id === row.id) + 1;
    const doctor = row.corpId ? `${row.name} (${row.corpId})` : row.name;
    return (
      <Button
        type="button"
        variant="ghost"
        size={text ? "sm" : "icon-sm"}
        disabled={busy}
        aria-label={
          group.length > 1
            ? t`Exclude from month table for ${doctor}, ${row.date}, ${labels[row.kind]}, submission ${position} of ${group.length}`
            : t`Exclude from month table for ${doctor}, ${row.date}, ${labels[row.kind]}`
        }
        onClick={() => {
          if (!view) return;
          const group = callRequestGroup(row, rows);
          setRemoving({
            row: { ...row },
            expectedName: row.name,
            expectedGroupIds: group.map((item) => item.id),
            submittedTimes: group.map((item) => item.submittedAt),
            position: group.findIndex((item) => item.id === row.id) + 1,
            month: view.month,
            spaceId: view.spaceId,
          });
        }}
      >
        {text ? <Trans>Exclude</Trans> : <CircleMinus size={15} />}
      </Button>
    );
  }

  function confirmRemoval(decision: RequestRemovalDecision) {
    run(async (signal, scope) => {
      if (scope.spaceId && scope.spaceId !== decision.spaceId) {
        setRemoving(null);
        setLoaded(null);
        setLoadError(t`The workspace changed. Reopen Duty Requests.`);
        return;
      }
      setExclusionNotice(null);
      let changed = false;
      try {
        await callRequestApi(`/manage/requests/${encodeURIComponent(decision.row.id)}/delete`, {
          manager: true,
          body: {
            expectedName: decision.expectedName,
            expectedGroupIds: decision.expectedGroupIds,
          },
          signal,
          spaceId: decision.spaceId,
        });
      } catch (cause) {
        if (!(cause instanceof CallRequestApiError && cause.status === 409)) throw cause;
        changed = true;
      }
      if (signal.aborted || !scope.isCurrent()) return;
      setRemoving(null);
      setLoaded(null);
      setLoadError("");
      try {
        const latest = await callRequestApi<CallRequestManagerView>(
          `/manage?month=${decision.month}`,
          { manager: true, signal, spaceId: decision.spaceId },
        );
        if (signal.aborted || !scope.isCurrent()) return;
        if (latest.spaceId !== decision.spaceId || latest.month !== decision.month)
          throw new Error(t`The workspace changed. Reopen Duty Requests.`);
        setLoaded(latest);
        if (changed)
          setExclusionNotice({
            row: decision.row,
            remaining: callRequestGroup(decision.row, latest.requests).length,
          });
      } catch (cause) {
        if (!signal.aborted && scope.isCurrent())
          setLoadError(
            cause instanceof Error
              ? cause.message
              : t`Could not reload Duty Requests. Retry before making another decision.`,
          );
      }
    });
  }

  return (
    <Page>
      <header className="flex flex-wrap items-center gap-3">
        <Link
          to="/app"
          aria-label={t`Back to Agents`}
          className="-ms-2 inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft size={18} />
        </Link>
        <h1 className="min-w-32 flex-1 text-xl font-semibold tracking-tight">{title}</h1>
      </header>
      <ExcludeRequestDialog
        decision={removing}
        busy={busy}
        close={() => setRemoving(null)}
        confirm={confirmRemoval}
        renderKind={(kind) => <RequestKind kind={kind} />}
      />
      <CallRequestPortalSettings spaceId={view?.spaceId} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input
          type="month"
          aria-label={t`Request month`}
          className="w-44"
          min="1900-01"
          max="2199-12"
          value={month}
          disabled={busy}
          onChange={(event) => {
            const next = event.target.value;
            if (next !== month && /^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(next)) {
              setLoaded(null);
              setMonth(next);
            }
          }}
        />
        <Button
          type="button"
          disabled={!groups.length || busy}
          onClick={() =>
            run(async (signal, scope) => {
              const reviewed = callMonthCsv(groups);
              const latest = await callRequestApi<CallRequestManagerView>(
                `/manage?month=${month}`,
                {
                  manager: true,
                  signal,
                  spaceId: scope.spaceId,
                },
              );
              if (signal.aborted || !scope.isCurrent()) return;
              if (latest.spaceId !== view?.spaceId || latest.month !== month) {
                setLoaded(null);
                setLoadError(t`The workspace changed. Reopen Duty Requests.`);
                return;
              }
              if (
                callMonthCsv(groupCallRequests(latest.requests.filter(isRosterRequest))) !==
                reviewed
              ) {
                setLoaded(latest);
                setExclusionNotice(null);
                setError(t`Requests changed. Review the updated table before exporting.`);
                return;
              }
              downloadCsv(`Duty-requests-${month}.csv`, reviewed);
            })
          }
        >
          <Download size={15} />
          <Trans>Export CSV</Trans>
        </Button>
      </div>
      {(error || loadError) && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            {error || loadError}
          </p>
          {loadError && (
            <Button type="button" variant="outline" onClick={() => setReload((value) => value + 1)}>
              <Trans>Retry</Trans>
            </Button>
          )}
        </div>
      )}
      {duplicatesCount > 0 && (
        <Button
          variant="ghost"
          size="sm"
          type="button"
          className="text-sm font-medium underline underline-offset-4"
          onClick={() => {
            const detail = document.querySelector<HTMLDetailsElement>(".duty-duplicate");
            if (detail) {
              detail.open = true;
              detail.scrollIntoView({ block: "center" });
              detail.querySelector("summary")?.focus();
            }
          }}
        >
          {duplicatesCount === 1 ? (
            <Trans>1 group to review</Trans>
          ) : (
            <Trans>{duplicatesCount} groups to review</Trans>
          )}
        </Button>
      )}
      {!view && !loadError ? (
        <Skeleton role="status" aria-label={t`Loading…`} className="h-20 w-full" />
      ) : groups.length || exclusionNotice ? (
        <MonthRequests
          groups={groups}
          removeButton={removeButton}
          renderKind={(kind) => <RequestKind kind={kind} />}
          notice={exclusionNotice}
        />
      ) : view && !unmatched.length ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          <Trans>No requests this month.</Trans>
        </p>
      ) : null}
      {unmatched.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">
            <Trans>Requests excluded from the month table ({unmatched.length})</Trans>
          </summary>
          <ul className="mt-2 divide-y divide-border">
            {unmatched.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-3 py-2">
                <span>{row.name}</span>
                {row.corpId && <span className="text-muted-foreground">{row.corpId}</span>}
                {row.identity && (
                  <span className="text-warning">
                    {row.identity === "inactive"
                      ? t`Inactive doctor`
                      : row.identity === "unverified"
                        ? t`Identity awaiting verification`
                        : t`Doctor missing from directory`}
                  </span>
                )}
                <span className="tabular-nums">{row.date}</span>
                <span>
                  <RequestKind kind={row.kind} />
                </span>
                {row.legacy?.shift && <span>{row.legacy.shift}</span>}
                {row.legacy?.text && <span>{row.legacy.text}</span>}
                {removeButton(row)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Page>
  );
}
