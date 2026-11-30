import type { CallRequestRow } from "@rakazo/contracts";
import { withSpaceHeaders } from "./query/rpc";

export class CallRequestApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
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
  const response = await fetch(`/api/call-requests${route}`, {
    method: options.body === undefined ? "GET" : "POST",
    credentials: options.manager ? "include" : "omit",
    cache: "no-store",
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

export function groupCallRequests(rows: readonly CallRequestRow[]) {
  const groups = new Map<string, CallRequestRow[]>();
  for (const row of rows) {
    const key = row.name;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups]
    .sort(([left], [right]) => left.localeCompare(right))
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

/** Neutralize spreadsheet formulas when the operator pastes a user-provided name. */
function spreadsheetName(value: string) {
  const name = value.replace(/[\t\r\n]+/g, " ").trim();
  return /^[=+@-]/.test(name) ? `'${name}` : name;
}

export function callMonthText(groups: ReturnType<typeof groupCallRequests>): string {
  return [
    "Name\tTarget date\tRequest category",
    ...groups.flatMap(({ requests }) =>
      requests.map((row) =>
        [spreadsheetName(row.name), row.date, callTypeLabels[row.kind]].join("\t"),
      ),
    ),
  ].join("\n");
}
