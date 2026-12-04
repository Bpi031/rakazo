import type {
  RosterDeclineEmail,
  RosterDoctorView,
  RosterMailPreview,
  RosterMailSelection,
  RosterManagerView,
  RosterRequestItem,
} from "@rakazo/contracts";
import { rosterMailSelection, rosterMonth } from "@rakazo/contracts";
import { Button, Input, Label, Skeleton } from "@rakazo/ui-web";
import {
  ArrowLeft,
  Check,
  Clipboard,
  Link2,
  Mail,
  RefreshCw,
  Send,
  UserRoundPlus,
  X,
} from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { withSpaceHeaders } from "../lib/query/rpc";
import { DoctorRequestForm } from "./roster-requests/DoctorRequestForm";
import { RequestCalendar } from "./roster-requests/RequestCalendar";

const labels: Record<RosterRequestItem["kind"], string> = {
  leave: "Leave",
  no_duty: "No duty",
  no_call: "No call",
  no_round: "No round",
  prefer_call: "Request on-call",
  prefer_round: "Prefer round",
  other: "Other",
};
const statuses = {
  unreviewed: "Legacy: unverified",
  pending: "Pending",
  approved: "Approved",
  declined: "Declined",
};
const mailStatuses = {
  not_sent: "Not sent",
  pending: "Awaiting provider",
  sent: "Accepted",
  expired: "Expired",
};
const declineEmailLabels: Record<RosterDeclineEmail, string> = {
  not_requested: "",
  pending: "Decline email not confirmed",
  accepted: "Decline email accepted for delivery",
  expired: "Decline email retry expired",
  unavailable: "Decline email recipient unavailable",
};
const control = "min-h-9 min-w-0 rounded-md border border-input bg-background px-3 py-1.5 text-sm";
const cell = "px-3 py-2 text-start align-top";
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Unable to complete the operation";
const hongKong = new Intl.DateTimeFormat("en-HK", {
  timeZone: "Asia/Hong_Kong",
  dateStyle: "medium",
  timeStyle: "short",
});
const hongKongMonth = () =>
  new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
  }).format(new Date());

class RosterApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function api<T>(
  path: string,
  options: { body?: unknown; manager?: boolean; space?: string; signal?: AbortSignal } = {},
) {
  const { body, manager, space, signal } = options;
  const headers = new Headers(body === undefined ? {} : { "content-type": "application/json" });
  const result = await fetch(`/api/roster-requests${path}`, {
    cache: "no-store",
    credentials: "same-origin",
    signal,
    headers: manager ? withSpaceHeaders(headers, space) : headers,
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  const data = await result.json().catch(() => null);
  if (!result.ok || !data)
    throw new RosterApiError(
      typeof data?.error === "string" ? data.error : "Roster requests are unavailable",
      result.status,
    );
  return data as T;
}

function Page({ children, doctor }: { children: ReactNode; doctor?: boolean }) {
  return (
    <main className="h-full min-w-0 overflow-y-auto bg-background text-foreground">
      <div
        className={`mx-auto w-full space-y-6 px-4 py-6 sm:px-8 ${doctor ? "max-w-xl" : "max-w-6xl"}`}
      >
        {children}
      </div>
    </main>
  );
}

function RequestDate({ row }: { row: RosterRequestItem }) {
  return row.endDate && row.endDate !== row.date ? `${row.date} to ${row.endDate}` : row.date;
}

type LinkInfo = { month: string; register: boolean; remembered: boolean };

export function DoctorCallRequestsPage({ portalId }: { portalId: string }) {
  const base = `/doctor/${encodeURIComponent(portalId)}`;
  const [invitation, setInvitation] = useState(() =>
    new URLSearchParams(window.location.hash.slice(1)).get("token"),
  );
  const [linkRevision, setLinkRevision] = useState(0);
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [view, setView] = useState<RosterDoctorView | null>(null);
  const [month, setMonth] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    function nextLink() {
      const next = new URLSearchParams(window.location.hash.slice(1)).get("token");
      if (!next) return;
      setView(null);
      setInfo(null);
      setError("");
      setNotice("");
      setLoading(true);
      setInvitation(next);
      setLinkRevision((current) => current + 1);
    }
    window.addEventListener("hashchange", nextLink);
    return () => window.removeEventListener("hashchange", nextLink);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (invitation)
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname + window.location.search,
      );
    void (async () => {
      try {
        const next = invitation
          ? await api<LinkInfo>(`${base}/link`, { body: { token: invitation }, signal })
          : null;
        if (signal.aborted) return;
        setInfo(next);
        if (next) setMonth(next.month);
        if (next && !next.remembered) return;
        const loaded = await api<RosterDoctorView>(base, { signal });
        if (!signal.aborted) setView(loaded);
      } catch (cause) {
        if (!signal.aborted && (!(cause instanceof RosterApiError) || cause.status !== 401))
          setError(errorMessage(cause));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [base, invitation, linkRevision]);

  const selectedMonth = view?.windows.some((item) => item.month === month)
    ? month
    : (view?.windows[0]?.month ?? "");
  const closesAt = view?.windows.find((item) => item.month === selectedMonth)?.closesAt;
  function changeMonth(value: string) {
    setMonth(value);
    setError("");
    setNotice("");
  }
  function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    return action()
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  }

  function signIn(event: FormEvent) {
    event.preventDefault();
    const registering = Boolean(info?.register && invitation);
    run(async () => {
      await api(`${base}/${registering ? "register" : "sign-in"}`, {
        body: { username, password, ...(registering ? { token: invitation } : {}) },
      });
      setPassword("");
      setInfo(null);
      setView(await api<RosterDoctorView>(base));
    });
  }

  return (
    <Page doctor>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">Roster requests</h1>
          {view && <p className="break-words text-sm text-muted-foreground">{view.name}</p>}
        </div>
        {view && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api(`${base}/sign-out`, { body: {} });
                setView(null);
              })
            }
          >
            Sign out
          </Button>
        )}
      </header>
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
      {loading ? (
        <Skeleton aria-label="Loading roster requests" className="h-20" />
      ) : !view ? (
        <form onSubmit={signIn} className="max-w-sm space-y-3">
          <h2 className="font-medium">
            {info?.register ? "Create your doctor account" : "Doctor sign-in"}
          </h2>
          <Label htmlFor="roster-username">Username</Label>
          <Input
            id="roster-username"
            autoComplete="username"
            autoCapitalize="none"
            minLength={3}
            maxLength={48}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
          />
          <Label htmlFor="roster-password">Password</Label>
          <Input
            id="roster-password"
            type="password"
            autoComplete={info?.register ? "new-password" : "current-password"}
            minLength={info?.register ? 12 : 1}
            maxLength={128}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <Button type="submit" disabled={busy}>
            {info?.register ? "Create account" : "Sign in"}
          </Button>
        </form>
      ) : (
        <>
          {selectedMonth ? (
            <DoctorRequestForm
              month={selectedMonth}
              months={view.windows.map(({ month }) => month)}
              used={
                view.requests.filter(
                  (row) =>
                    row.date.startsWith(`${selectedMonth}-`) &&
                    (row.status === "pending" || row.status === "approved"),
                ).length
              }
              closesLabel={
                closesAt ? `Closes ${hongKong.format(new Date(closesAt))} HKT` : undefined
              }
              labels={labels}
              busy={busy}
              onMonthChange={changeMonth}
              onSubmit={async (requests) => {
                let saved = false;
                await run(async () => {
                  await api(`${base}/requests/batch`, { body: { month: selectedMonth, requests } });
                  saved = true;
                  setNotice(
                    requests.length === 1
                      ? "Submitted for manager review."
                      : `${requests.length} requests submitted for manager review.`,
                  );
                  setView(await api<RosterDoctorView>(base));
                });
                return saved;
              }}
            />
          ) : (
            <p className="border-y border-border py-4 text-sm text-muted-foreground">
              No open request periods.
            </p>
          )}
          {selectedMonth && (
            <RequestCalendar
              month={selectedMonth}
              view={{
                mode: "doctor",
                counts: view.onCallCounts ?? [],
                ownRequests: view.requests,
                kindLabels: labels,
                statusLabels: statuses,
              }}
              availableMonths={view.windows.map(({ month }) => month)}
              onMonthChange={changeMonth}
              disabled={busy}
            />
          )}
          <section className="space-y-2">
            <h2 className="font-medium">My requests</h2>
            {!view.requests.length && (
              <p className="text-sm text-muted-foreground">No requests submitted.</p>
            )}
            {view.requests.map((row) => (
              <div
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2 text-sm"
              >
                <div>
                  <p>{labels[row.kind]}</p>
                  <p className="text-muted-foreground">
                    <RequestDate row={row} /> · {statuses[row.status]}
                  </p>
                  {row.comment && (
                    <p className="mt-1 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {row.comment}
                    </p>
                  )}
                </div>
                {row.status === "pending" &&
                  view.windows.some((item) => row.date.startsWith(item.month)) && (
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await api(`${base}/requests/${row.id}/withdraw`, { body: {} });
                          setView(await api<RosterDoctorView>(base));
                          setNotice("Request withdrawn.");
                        })
                      }
                    >
                      Withdraw
                    </Button>
                  )}
              </div>
            ))}
          </section>
        </>
      )}
    </Page>
  );
}

function localTime(value: string) {
  return new Date(Date.parse(value) + 8 * 3600_000).toISOString().slice(0, 16);
}

function clipboardTable(rows: RosterRequestItem[]) {
  const neutral = (value: string) => {
    const text = value.replace(/[\t\r\n]+/g, " ").trim();
    return /^[=+@-]/u.test(text) ? `'${text}` : text;
  };
  return [
    ["Doctor code", "Doctor", "Start date", "End date", "Request"],
    ...rows.map((row) => [
      row.doctorCode ?? "",
      row.name,
      row.date,
      row.endDate ?? "",
      labels[row.kind],
    ]),
  ]
    .map((row) => row.map(neutral).join("\t"))
    .join("\n");
}

function rosterFromPaste(value: string) {
  return value
    .trim()
    .split(/\r?\n/u)
    .map((row, index) => {
      const columns = row.split("\t").map((column) => column.trim());
      if (columns.length !== 3 || columns.some((column) => !column))
        throw new Error(
          `Row ${index + 1} must contain doctor code, name and work email separated by tabs.`,
        );
      const [code, name, email] = columns;
      return { code, name, email };
    });
}

export function ManagerCallRequestsPage() {
  const [query, setQuery] = useSearchParams();
  const rawMonth = query.get("month");
  const month = rawMonth && rosterMonth.safeParse(rawMonth).success ? rawMonth : hongKongMonth();
  const space = query.get("rosterSpace") ?? undefined;
  return (
    <ManagerRosterCalendar
      key={space ?? ""}
      month={month}
      space={space}
      setMonth={(value) =>
        setQuery(space ? { month: value, rosterSpace: space } : { month: value })
      }
      initial={
        rosterMailSelection.safeParse({
          month,
          kind: query.get("kind"),
          code: query.get("code") ?? undefined,
        }).data
      }
    />
  );
}

function ManagerRosterCalendar({
  month,
  space,
  setMonth,
  initial,
}: {
  month: string;
  space?: string;
  setMonth: (month: string) => void;
  initial?: RosterMailSelection;
}) {
  const [busy, setBusy] = useState(false);
  const [calendarFeedback, setCalendarFeedback] = useState<{
    month: string;
    error?: string;
    notice?: string;
  }>();
  const [loaded, setLoaded] = useState<{
    month: string;
    view?: RosterManagerView;
    error?: string;
  }>();
  const current = loaded?.month === month ? loaded : undefined;
  const view = current?.view;

  useEffect(() => {
    const controller = new AbortController();
    void api<RosterManagerView>(`/manage?month=${month}`, {
      manager: true,
      space,
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) setLoaded({ month, view: data });
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setLoaded({ month, error: errorMessage(failure) });
      });
    return () => controller.abort();
  }, [month, space]);

  async function reload() {
    const next = await api<RosterManagerView>(`/manage?month=${month}`, { manager: true, space });
    setLoaded((previous) => (previous?.month === month ? { month, view: next } : previous));
  }

  async function approveRequest(id: string) {
    await api(`/manage/review/${id}`, { manager: true, space, body: { status: "approved" } });
    await reload();
  }

  async function declineRequest(id: string) {
    const { rejectionEmail } = await api<{ rejectionEmail: RosterDeclineEmail }>(
      `/manage/review/${id}`,
      { manager: true, space, body: { status: "declined" } },
    );
    await reload();
    return rejectionEmail === "not_requested"
      ? "Request declined."
      : `Request declined. ${declineEmailLabels[rejectionEmail]}.`;
  }

  async function retryDeclineEmail(id: string) {
    const { rejectionEmail } = await api<{ rejectionEmail: RosterDeclineEmail }>(
      `/manage/decline-email/${id}`,
      { manager: true, space, body: {} },
    );
    await reload();
    return `${declineEmailLabels[rejectionEmail]}.`;
  }

  function runCalendarReview(action: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    setCalendarFeedback(undefined);
    void action()
      .then((notice) => setCalendarFeedback({ month, notice }))
      .catch((error) => setCalendarFeedback({ month, error: errorMessage(error) }))
      .finally(() => setBusy(false));
  }

  const reviewFeedback = calendarFeedback?.month === month ? calendarFeedback : undefined;

  return (
    <Page>
      <header className="flex flex-wrap items-center gap-3">
        <Link
          to="/app"
          aria-label="Back to agents"
          title="Back to agents"
          className="grid size-9 place-items-center rounded-md hover:bg-accent"
        >
          <ArrowLeft size={18} />
        </Link>
        <h1 className="min-w-0 flex-1 text-xl font-semibold">Roster requests</h1>
        <Input
          className="w-44"
          type="month"
          aria-label="Roster month"
          value={month}
          disabled={busy}
          onChange={(event) => {
            if (rosterMonth.safeParse(event.target.value).success) setMonth(event.target.value);
          }}
        />
      </header>
      {current?.error && (
        <p role="alert" className="text-sm text-destructive">
          {current.error}
        </p>
      )}
      {!current?.error && (
        <RequestCalendar
          month={month}
          view={{
            mode: "manager",
            requests: view?.requests ?? [],
            kindLabels: labels,
            statusLabels: statuses,
            declineEmailLabels,
            canSendEmail: view?.emailEnabled ?? false,
            onReview: (id, status) =>
              runCalendarReview(async () => {
                if (status === "declined") return declineRequest(id);
                await approveRequest(id);
                return "Request approved.";
              }),
            onRetryEmail: (id) => runCalendarReview(() => retryDeclineEmail(id)),
          }}
          onMonthChange={setMonth}
          disabled={busy}
          loading={!view}
        />
      )}
      {reviewFeedback?.error && (
        <p role="alert" className="text-sm text-destructive">
          {reviewFeedback.error}
        </p>
      )}
      {reviewFeedback?.notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {reviewFeedback.notice}
        </p>
      )}
      {view && (
        <ManagerRosterMonth
          key={month}
          month={month}
          space={space}
          view={view}
          initial={initial}
          busy={busy}
          setBusy={setBusy}
          reload={reload}
          approveRequest={approveRequest}
          declineRequest={declineRequest}
          retryDeclineEmail={retryDeclineEmail}
        />
      )}
    </Page>
  );
}

function ManagerRosterMonth({
  month,
  space,
  view,
  initial,
  busy,
  setBusy,
  reload,
  approveRequest,
  declineRequest,
  retryDeclineEmail,
}: {
  month: string;
  space?: string;
  view: RosterManagerView;
  initial?: RosterMailSelection;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  reload: () => Promise<void>;
  approveRequest: (id: string) => Promise<void>;
  declineRequest: (id: string) => Promise<string>;
  retryDeclineEmail: (id: string) => Promise<string>;
}) {
  // Month-specific drafts and receipts must not carry over when the calendar advances.
  const [cutoff, setCutoff] = useState(() => (view.closesAt ? localTime(view.closesAt) : ""));
  const [bulk, setBulk] = useState("");
  const [selection, setSelection] = useState<RosterMailSelection>(
    initial ?? { month, kind: "monthly" },
  );
  const [preview, setPreview] = useState<RosterMailPreview | null>(null);
  const [connectorKey, setConnectorKey] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const approved = view.requests.filter((row) => row.status === "approved" && row.doctorCode);
  const shown = view.requests.filter((row) => filter === "all" || row.status === filter);
  const needle = search.trim().toLowerCase();
  const doctors = view.doctors.filter(
    ({ code, name, email }) =>
      !needle || [code, name, email].some((value) => value.toLowerCase().includes(needle)),
  );
  const conflicts = new Set(view.conflicts.flatMap(({ requestIds }) => requestIds));

  function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    void action()
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  }
  const mutate = <T,>(path: string, body: unknown) => api<T>(path, { body, manager: true, space });
  async function confirmMail(path: string, body: unknown) {
    const result = await mutate<{ accepted: boolean; count: number }>(path, body);
    setPreview(null);
    await reload();
    setNotice(
      result.accepted
        ? `Resend accepted ${result.count} email${result.count === 1 ? "" : "s"} for delivery.`
        : "Resend did not confirm the batch. Retry it from Email batches.",
    );
  }
  function updateSelection(next: RosterMailSelection) {
    setSelection(next);
    setPreview(null);
  }

  return (
    <>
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
      <section className="space-y-3 border-y border-border py-5">
        <h2 className="font-medium">Request period</h2>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            run(async () => {
              await mutate("/manage/window", {
                month,
                closesAt: new Date(`${cutoff}:00+08:00`).toISOString(),
              });
              setPreview(null);
              await reload();
              setNotice("Cutoff saved.");
            });
          }}
        >
          <label htmlFor="roster-cutoff" className="grid min-w-0 gap-1 text-sm">
            Submission cutoff (HKT)
            <Input
              id="roster-cutoff"
              type="datetime-local"
              value={cutoff}
              onChange={(event) => setCutoff(event.target.value)}
              required
            />
          </label>
          <Button type="submit" variant="outline" disabled={busy}>
            <Check size={15} /> Save cutoff
          </Button>
        </form>
        {view.closesAt && (
          <p className="text-xs text-muted-foreground">
            Saved cutoff: {hongKong.format(new Date(view.closesAt))} HKT
          </p>
        )}
      </section>
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-medium">
            Doctors <span className="text-muted-foreground">({view.doctors.length})</span>
          </h2>
          <Input
            className="w-full sm:w-64"
            aria-label="Search doctors"
            placeholder="Search doctors"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <details className="border-b border-border pb-3">
          <summary className="cursor-pointer text-sm">Add doctors</summary>
          <form
            className="mt-3 space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              run(async () => {
                const result = await mutate<{ count: number }>("/manage/doctors", {
                  doctors: rosterFromPaste(bulk),
                });
                setBulk("");
                setPreview(null);
                await reload();
                setNotice(`${result.count} doctor records saved.`);
              });
            }}
          >
            <Label htmlFor="roster-doctors">Doctor code, name and work email (tab-separated)</Label>
            <textarea
              id="roster-doctors"
              className={`${control} block w-full max-w-xl`}
              rows={3}
              value={bulk}
              placeholder={"D001\tDoctor Name\tdoctor@example.org"}
              onChange={(event) => setBulk(event.target.value)}
              required
            />
            <Button type="submit" variant="outline" disabled={busy}>
              <UserRoundPlus size={15} /> Save doctors
            </Button>
          </form>
        </details>
        {doctors.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-muted-foreground">
                <tr>
                  {[
                    "Doctor",
                    "Account",
                    "Invite",
                    "Monthly link",
                    "Submitted",
                    "Approved",
                    "Access",
                  ].map((label) => (
                    <th key={label} scope="col" className={cell}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {doctors.map((doctor) => (
                  <tr key={doctor.id} className="border-t border-border">
                    <th scope="row" className={`${cell} min-w-40 font-medium`}>
                      {doctor.name}
                      <p className="max-w-72 text-xs font-normal text-muted-foreground [overflow-wrap:anywhere]">
                        {doctor.code} · {doctor.email}
                      </p>
                    </th>
                    <td className={cell}>{doctor.registered ? "Registered" : "Not registered"}</td>
                    <td className={cell}>{mailStatuses[doctor.invitation]}</td>
                    <td className={cell}>{mailStatuses[doctor.monthlyLink]}</td>
                    <td className={cell}>{doctor.requests}</td>
                    <td className={cell}>{doctor.approved}</td>
                    <td className={cell}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          if (
                            doctor.active &&
                            !window.confirm(`Revoke portal access for ${doctor.name}?`)
                          )
                            return;
                          run(async () => {
                            await mutate(`/manage/doctors/${doctor.id}`, {
                              active: !doctor.active,
                            });
                            setPreview(null);
                            await reload();
                          });
                        }}
                      >
                        {doctor.active ? "Deactivate" : "Reactivate"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {needle ? "No matching doctors." : "No doctors added."}
          </p>
        )}
      </section>
      <section className="space-y-3 border-y border-border py-5">
        <h2 className="font-medium">Invitation and monthly emails</h2>
        {!view.emailEnabled && (
          <p className="text-sm text-muted-foreground">Email delivery is not configured.</p>
        )}
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            run(async () =>
              setPreview(await mutate<RosterMailPreview>("/manage/preview", selection)),
            );
          }}
        >
          <label className="grid gap-1 text-sm">
            Email type
            <select
              className={control}
              value={selection.kind}
              onChange={(event) =>
                updateSelection({
                  ...selection,
                  kind: event.target.value as RosterMailSelection["kind"],
                })
              }
            >
              <option value="monthly">Monthly submission link</option>
              <option value="invite">New doctor invitation</option>
            </select>
          </label>
          <label className="grid min-w-0 gap-1 text-sm">
            Recipients
            <select
              className={control}
              value={selection.code ?? ""}
              onChange={(event) =>
                updateSelection({ ...selection, code: event.target.value || undefined })
              }
            >
              <option value="">All eligible doctors</option>
              {view.doctors
                .filter(({ active }) => active)
                .map(({ code, name }) => (
                  <option key={code} value={code}>
                    {name} ({code})
                  </option>
                ))}
            </select>
          </label>
          <Button type="submit" variant="outline" disabled={busy || !view.closesAt}>
            <Mail size={15} /> Preview emails
          </Button>
        </form>
        {preview && (
          <div className="space-y-2 rounded-md border border-border p-3">
            <p className="text-sm font-medium">
              {preview.recipients.length} recipients · Expires{" "}
              {hongKong.format(new Date(preview.expiresAt))} HKT
            </p>
            <ul className="max-h-36 overflow-auto text-sm">
              {preview.recipients.map(({ code, name, email }) => (
                <li key={code} className="break-words">
                  {name} · {email}
                </li>
              ))}
            </ul>
            {preview.moreEligible && (
              <p className="text-xs text-muted-foreground">
                More doctors remain for another batch.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy || !view.emailEnabled || !preview.recipients.length}
                onClick={() =>
                  run(() => confirmMail("/manage/send", { ...selection, receipt: preview.receipt }))
                }
              >
                <Send size={15} /> Confirm and send
              </Button>
              <Button variant="outline" onClick={() => setPreview(null)} disabled={busy}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {view.batches.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm">Email batches</summary>
            <ul className="mt-2 text-sm">
              {view.batches.map((batch) => (
                <li
                  key={batch.id}
                  className="flex flex-wrap items-center gap-2 border-b border-border py-2"
                >
                  <span>
                    {batch.count} recipients · {batch.sent ? "Accepted by Resend" : "Not confirmed"}
                  </span>
                  {batch.canRetry && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !view.emailEnabled}
                      onClick={() => run(() => confirmMail(`/manage/retry/${batch.id}`, {}))}
                    >
                      <RefreshCw size={14} /> Retry
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-medium">Review submissions</h2>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className={control}
              aria-label="Review status"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            >
              <option value="all">All statuses</option>
              {Object.entries(statuses).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <Button
              variant="outline"
              disabled={busy || !approved.length}
              onClick={() =>
                run(async () => {
                  await navigator.clipboard.writeText(clipboardTable(approved));
                  setNotice("Approved requests copied.");
                })
              }
            >
              <Clipboard size={15} /> Copy approved
            </Button>
          </div>
        </div>
        {!shown.length && <p className="text-sm text-muted-foreground">No matching submissions.</p>}
        {shown.map((row) => (
          <div
            key={row.id}
            className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2 text-sm"
          >
            <div className="min-w-0 break-words">
              <p>
                {row.name} · {labels[row.kind]}
              </p>
              <p className="text-muted-foreground">
                <RequestDate row={row} /> · {statuses[row.status]}
              </p>
              {row.comment && (
                <p className="mt-1 max-w-prose whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {row.comment}
                </p>
              )}
              {row.status === "declined" && row.rejectionEmail !== "not_requested" && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {declineEmailLabels[row.rejectionEmail]}
                </p>
              )}
              {conflicts.has(row.id) && (
                <p className="text-xs font-medium text-destructive">
                  Overlaps with an opposing request
                </p>
              )}
            </div>
            {row.status !== "unreviewed" && (
              <div className="flex flex-wrap gap-2">
                {row.status !== "approved" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => run(() => approveRequest(row.id))}
                  >
                    <Check size={14} /> Approve
                  </Button>
                )}
                {row.status !== "declined" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => run(async () => setNotice(await declineRequest(row.id)))}
                  >
                    <X size={14} /> Decline
                  </Button>
                )}
                {row.status === "declined" && row.rejectionEmail === "pending" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || !view.emailEnabled}
                    onClick={() => run(async () => setNotice(await retryDeclineEmail(row.id)))}
                  >
                    <Mail size={14} /> Retry email
                  </Button>
                )}
              </div>
            )}
          </div>
        ))}
      </section>
      <details className="border-y border-border py-4">
        <summary className="cursor-pointer font-medium">Bot integration</summary>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const { token } = await mutate<{ token: string }>("/manage/connector/enable", {});
                setConnectorKey(token);
                await reload();
              })
            }
          >
            <Link2 size={15} /> {view.connectorEnabled ? "Replace bearer key" : "Create bearer key"}
          </Button>
          {view.connectorEnabled && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await mutate("/manage/connector/disable", {});
                  setConnectorKey("");
                  await reload();
                })
              }
            >
              Revoke key
            </Button>
          )}
        </div>
        <Label className="mt-3 block" htmlFor="roster-openapi">
          OpenAPI URL
        </Label>
        <Input
          id="roster-openapi"
          className="mt-1 max-w-lg"
          readOnly
          value={`${window.location.origin}/api/roster-requests/openapi.json`}
        />
        {connectorKey && (
          <>
            <Label className="mt-3 block" htmlFor="roster-connector-key">
              Bearer key (shown once)
            </Label>
            <Input
              id="roster-connector-key"
              className="mt-1 max-w-lg"
              readOnly
              value={connectorKey}
            />
          </>
        )}
      </details>
    </>
  );
}
