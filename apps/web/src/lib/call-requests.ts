import type { CallRequestRow } from "@rakazo/contracts";
import { encodeCsv } from "./csv";
import { withSpaceHeaders } from "./query/rpc";

export class CallRequestApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export async function callRequestApi<T>(
  route: string,
  options: {
    body?: unknown;
    manager?: boolean;
    sessionToken?: string;
    signal?: AbortSignal;
    spaceId?: string | null;
  } = {},
): Promise<T> {
  const headers = new Headers(
    options.body === undefined ? {} : { "content-type": "application/json" },
  );
  if (options.sessionToken) headers.set("authorization", `Bearer ${options.sessionToken}`);
  // Only the public password check uses the first-party browser throttle cookie.
  const portalSignIn =
    options.body !== undefined && /^\/[A-Za-z0-9_-]{1,160}\/sign-in$/.test(route);
  const response = await fetch(`/api/call-requests${route}`, {
    method: options.body === undefined ? "GET" : "POST",
    credentials: options.manager ? "include" : portalSignIn ? "same-origin" : "omit",
    cache: "no-store",
    keepalive: route.endsWith("/sign-out"),
    headers: options.manager ? withSpaceHeaders(headers, options.spaceId) : headers,
    signal: options.signal,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new CallRequestApiError(
      "Call requests are unavailable. Please try again.",
      response.status,
    );
  }
  const result = await response.json();
  if (!response.ok) {
    throw new CallRequestApiError(
      typeof result?.error === "string" ? result.error : "The request could not be completed.",
      response.status,
      typeof result?.code === "string" ? result.code : undefined,
    );
  }
  return result as T;
}

export function currentCallMonth(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

const callTypeLabels = {
  no_duty: "No duty",
  no_call: "No call",
  no_round: "No round",
  prefer_call: "Prefer call",
  prefer_round: "Prefer round",
  other: "Other",
} satisfies Record<CallRequestRow["kind"], string>;

export function isRosterRequest(row: Pick<CallRequestRow, "corpId" | "identity" | "kind">) {
  return Boolean(
    row.corpId && !row.identity && row.kind !== "other" && Object.hasOwn(callTypeLabels, row.kind),
  );
}

export function groupCallRequests(rows: readonly CallRequestRow[]) {
  const groups = new Map<string, CallRequestRow[]>();
  for (const row of rows) {
    // A name is never sufficient evidence to attach an old entry to a registered doctor.
    const key = row.corpId ?? `legacy:${row.id}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups]
    .sort(
      ([left, a], [right, b]) => a[0]!.name.localeCompare(b[0]!.name) || left.localeCompare(right),
    )
    .map(([key, requests]) => ({
      key,
      requests: requests.sort(
        (left, right) =>
          left.date.localeCompare(right.date) ||
          left.submittedAt.localeCompare(right.submittedAt) ||
          left.id.localeCompare(right.id),
      ),
    }));
}

export function callRequestGroup(row: CallRequestRow, requests: readonly CallRequestRow[]) {
  return requests
    .filter((candidate) =>
      row.corpId && row.identity !== "missing"
        ? candidate.identity !== "missing" &&
          candidate.corpId === row.corpId &&
          candidate.date === row.date &&
          candidate.kind === row.kind
        : candidate.id === row.id,
    )
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id));
}

export function callMonthCsv(groups: ReturnType<typeof groupCallRequests>): string {
  return encodeCsv([
    ["Corp ID", "Name", "Target date", "Request category"],
    ...groups.flatMap(({ requests }) =>
      requests
        .filter(isRosterRequest)
        .map((row) => [row.corpId!, row.name, row.date, callTypeLabels[row.kind]]),
    ),
  ]);
}

export function duplicateCallRequests(groups: ReturnType<typeof groupCallRequests>) {
  const matching = new Map<string, CallRequestRow[]>();
  for (const { requests } of groups)
    for (const row of requests.filter(isRosterRequest)) {
      const key = JSON.stringify([row.corpId, row.date, row.kind]);
      const rows = matching.get(key) ?? [];
      rows.push(row);
      matching.set(key, rows);
    }
  return [...matching.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([key, requests]) => ({ key, requests }));
}
