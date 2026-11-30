import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  CallRequestKind,
  CallRequestManagerView,
  CallRequestPortalSignIn,
  CallRequestPublicRow,
  CallRequestPublicView,
  CallRequestRow,
  CallRequestSubmitted,
} from "@rakazo/contracts";
import {
  Button,
  Input,
  InputRevealLabelsProvider,
  Label,
  OptionSelect,
  Skeleton,
} from "@rakazo/ui-web";
import { ArrowLeft, Check, Copy, Trash2, Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router-dom";
import {
  CallRequestApiError,
  callMonthText,
  callRequestApi,
  currentCallMonth,
  groupCallRequests,
} from "../lib/call-requests";
import { loadUiCatalog } from "../lib/locale/i18n";
import type { SaveScope } from "../lib/query/query";
import { useManagedOperation } from "../lib/query/use-managed-operation";
import { useEventListener } from "../lib/use-event-listener";
import { CallRequestPortalSettings } from "./call-requests/PortalSettings";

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

function RequestKind({ kind }: { kind: CallRequestRow["kind"] }) {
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
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<"credentials" | "rate-limit" | "expired" | "other" | null>(
    null,
  );
  const signIn = useManagedOperation();
  const busy = signIn.pending;
  const signInAttempt = useRef<AbortController | null>(null);
  useEffect(() => () => signInAttempt.current?.abort(), []);
  const clearExpiredSession = useCallback(() => {
    setError("expired");
    setSessionToken(null);
  }, []);

  // A browser restoring this document must not restore its shared login or private request details.
  useEventListener(window, "pagehide", () => {
    signInAttempt.current?.abort();
    flushSync(() => {
      setSessionToken(null);
      setUsername("");
      setPassword("");
      setError(null);
    });
  });

  function submitSignIn() {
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
        <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
          <h1 className="text-xl font-semibold tracking-tight">
            <Trans>Call preference requests</Trans>
          </h1>
          {sessionToken && (
            <p className="col-span-2 row-start-2 text-center text-sm text-muted-foreground md:col-span-1 md:col-start-2 md:row-start-1">
              <Trans>Up to 5 requests per month.</Trans>
            </p>
          )}
          <div className="col-start-2 row-start-1 flex items-center justify-self-end gap-2 md:col-start-3">
            <OptionSelect
              value={language}
              options={doctorLanguages}
              onValueChange={onLanguageChange}
              aria-label={t`Language`}
              className="w-auto min-w-24 sm:min-w-28"
            />
            {sessionToken && (
              <Button variant="ghost" onClick={() => setSessionToken(null)}>
                <Trans>Sign out</Trans>
              </Button>
            )}
          </div>
        </header>
        {sessionToken ? (
          <DoctorRequestForm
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

function DoctorRequestForm({
  base,
  sessionToken,
  onSessionExpired,
}: {
  base: string;
  sessionToken: string;
  onSessionExpired: () => void;
}) {
  const { i18n, t } = useLingui();
  const [requests, setRequests] = useState<CallRequestPublicRow[] | null>(null);
  const [own, setOwn] = useState(() => new Map<string, CallRequestSubmitted>());
  const [name, setName] = useState("");
  const [date, setDate] = useState("");
  const [kind, setKind] = useState<CallRequestKind | "">("");
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const write = useManagedOperation();
  const busy = write.pending;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pageSignal = usePageSignal();
  const submittedTime = new Intl.DateTimeFormat(i18n.locale || "en", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const showRequestError = useCallback(
    (cause: unknown) => {
      const status = cause instanceof CallRequestApiError ? cause.status : undefined;
      if (status === 401) onSessionExpired();
      else if (status === 409) setError(t`Up to 5 requests per month.`);
      else setError(t`The request could not be completed.`);
    },
    [onSessionExpired, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void callRequestApi<CallRequestPublicView>(base, { sessionToken, signal: controller.signal })
      .then(({ requests }) => {
        if (!controller.signal.aborted) setRequests(requests);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) showRequestError(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [base, loadAttempt, sessionToken, showRequestError]);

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
          if (!requests || !name.trim() || !date || !kind) return;
          run(async (signal, scope) => {
            const response = await callRequestApi<CallRequestSubmitted>(`${base}/requests`, {
              body: { name, date, kind },
              sessionToken,
              signal,
            });
            if (signal.aborted || !scope.isCurrent()) return;
            const { id, name: submittedName, submittedAt } = response.request;
            setRequests((previous) => [
              { id, name: submittedName, submittedAt },
              ...(previous ?? []).filter((row) => row.id !== id),
            ]);
            setOwn((previous) => new Map(previous).set(id, response));
            setDate("");
            setKind("");
            setNotice(t`Request submitted.`);
          });
        }}
      >
        <fieldset
          disabled={busy || !requests}
          className="grid gap-4 md:grid-cols-[repeat(3,minmax(0,1fr))_auto] md:items-end"
        >
          <div className="grid gap-2">
            <Label htmlFor="call-name">
              <Trans context="doctor name">Name</Trans>
            </Label>
            <Input
              id="call-name"
              required
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="call-date">
              <Trans>Target date</Trans>
            </Label>
            <Input
              id="call-date"
              type="date"
              required
              min="1900-01-01"
              max="2199-12-31"
              value={date}
              onChange={(event) => setDate(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="call-kind">
              <Trans>Request category</Trans>
            </Label>
            <OptionSelect
              id="call-kind"
              disabled={busy || !requests}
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
          </div>
          <Button
            type="submit"
            className="justify-self-start"
            disabled={!name.trim() || !date || !kind}
          >
            <Trans>Submit request</Trans>
          </Button>
        </fieldset>
      </form>
      {error && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
          {!requests && !loading && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setError("");
                setLoadAttempt((attempt) => attempt + 1);
              }}
            >
              <Trans>Retry</Trans>
            </Button>
          )}
        </div>
      )}
      <span role="status" className="sr-only">
        {notice}
      </span>
      <section aria-labelledby="call-log-heading">
        <h2 id="call-log-heading" className="text-base font-semibold">
          <Trans>Submission log</Trans>
        </h2>
        {loading ? (
          <Skeleton role="status" aria-label={t`Loading…`} className="mt-3 h-14 w-full" />
        ) : requests?.length ? (
          <ul className="mt-3 divide-y divide-border rounded-xl border border-border">
            {requests.map((row) => {
              const privateEntry = own.get(row.id);
              return (
                <li key={row.id} className="space-y-2 px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <span className="min-w-0 break-words font-medium">{row.name}</span>
                    <time dateTime={row.submittedAt} className="text-muted-foreground">
                      {submittedTime.format(new Date(row.submittedAt))}
                    </time>
                  </div>
                  {privateEntry && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="tabular-nums">{privateEntry.request.date}</span>
                      <span className="font-medium">
                        <RequestKind kind={privateEntry.request.kind} />
                      </span>
                      <Button
                        variant="destructive"
                        className="ms-auto border-destructive/30"
                        disabled={busy}
                        onClick={() =>
                          run(async (signal, scope) => {
                            await callRequestApi(
                              `${base}/requests/${encodeURIComponent(row.id)}/delete`,
                              {
                                body: { withdrawalToken: privateEntry.withdrawalToken },
                                sessionToken,
                                signal,
                              },
                            );
                            if (signal.aborted || !scope.isCurrent()) return;
                            setRequests(
                              (previous) => previous?.filter(({ id }) => id !== row.id) ?? [],
                            );
                            setOwn((previous) => {
                              const next = new Map(previous);
                              next.delete(row.id);
                              return next;
                            });
                            setNotice(t`Request withdrawn.`);
                          })
                        }
                      >
                        <Undo2 aria-hidden="true" data-icon="inline-start" />
                        <Trans>Withdraw</Trans>
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : requests ? (
          <p className="mt-3 text-sm text-muted-foreground">
            <Trans>No submissions yet.</Trans>
          </p>
        ) : null}
      </section>
    </>
  );
}

export function ManagerCallRequestsPage() {
  const { t } = useLingui();
  const [month, setMonth] = useState(currentCallMonth);
  const [loaded, setLoaded] = useState<CallRequestManagerView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const write = useManagedOperation();
  const busy = write.pending;
  const [copied, setCopied] = useState(false);
  const pageSignal = usePageSignal();
  const view = loaded?.month === month ? loaded : null;
  const groups = groupCallRequests(view?.requests ?? []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    setError("");
    setCopied(false);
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
  }, [month]);

  function run(action: (signal: AbortSignal, scope: SaveScope) => Promise<void>) {
    const signal = pageSignal.current?.signal;
    if (!signal) return;
    write.run(async (scope) => {
      setError("");
      setCopied(false);
      try {
        await action(signal, scope);
      } catch (cause) {
        if (!signal.aborted && scope.isCurrent()) {
          setError(cause instanceof Error ? cause.message : t`The request could not be completed.`);
        }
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
        <h1 className="min-w-32 flex-1 text-xl font-semibold tracking-tight">
          <Trans>Call request management</Trans>
        </h1>
      </header>
      <CallRequestPortalSettings />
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
              await navigator.clipboard.writeText(callMonthText(groups));
              if (!signal.aborted && scope.isCurrent()) setCopied(true);
            })
          }
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
          <Trans>Copy month table</Trans>
        </Button>
      </div>
      {copied && (
        <span role="status" className="sr-only">
          <Trans>Copied</Trans>
        </span>
      )}
      {(error || loadError) && (
        <p role="alert" className="text-sm text-destructive">
          {error || loadError}
        </p>
      )}
      {!view && !loadError ? (
        <Skeleton role="status" aria-label={t`Loading…`} className="h-20 w-full" />
      ) : groups.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-start text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-3 pe-3 text-start font-medium">
                  <Trans context="doctor name">Name</Trans>
                </th>
                <th scope="col" className="py-3 pe-3 text-start font-medium">
                  <Trans>Target date</Trans>
                </th>
                <th scope="col" className="py-3 pe-3 text-start font-medium">
                  <Trans>Request category</Trans>
                </th>
                <th scope="col" className="w-9">
                  <span className="sr-only">
                    <Trans>Actions</Trans>
                  </span>
                </th>
              </tr>
            </thead>
            {groups.map(({ key, requests }) => (
              <tbody key={key} className="border-t border-border">
                {requests.map((row, index) => (
                  <tr key={row.id}>
                    {index === 0 && (
                      <th
                        scope="rowgroup"
                        rowSpan={requests.length}
                        className="break-words py-3 pe-3 text-start align-top font-medium"
                      >
                        {row.name}
                      </th>
                    )}
                    <td className="whitespace-nowrap py-3 pe-3 align-top tabular-nums">
                      {row.date}
                    </td>
                    <td className="py-3 pe-3 align-top">
                      <RequestKind kind={row.kind} />
                      {row.legacy?.shift && (
                        <p className="break-words text-muted-foreground">{row.legacy.shift}</p>
                      )}
                      {row.legacy?.text && (
                        <p className="break-words text-muted-foreground">{row.legacy.text}</p>
                      )}
                    </td>
                    <td className="py-1.5 align-top">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={busy}
                        aria-label={t`Delete request from ${row.name} for ${row.date}`}
                        onClick={() =>
                          run(async (signal, scope) => {
                            await callRequestApi(
                              `/manage/requests/${encodeURIComponent(row.id)}/delete`,
                              { manager: true, body: {}, signal, spaceId: scope.spaceId },
                            );
                            if (signal.aborted || !scope.isCurrent()) return;
                            setLoaded(
                              (previous) =>
                                previous && {
                                  ...previous,
                                  requests: previous.requests.filter(({ id }) => id !== row.id),
                                },
                            );
                          })
                        }
                      >
                        <Trash2 size={15} />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      ) : view ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          <Trans>No requests this month.</Trans>
        </p>
      ) : null}
    </Page>
  );
}
