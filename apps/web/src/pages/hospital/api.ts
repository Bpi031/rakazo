import type { HospitalAction, HospitalInput, HospitalResult } from "@rakazo/contracts";
import { withSpaceHeaders } from "../../lib/query/rpc";

// Held only by this tab. Different doctors may share a browser.
const sessions = new Map<string, string>();
// Superseded sign-ins must not replace the next doctor's token on a shared device.
const attempts = new Map<string, symbol>();
export function forgetDoctorSession(spaceId: string) {
  sessions.delete(spaceId);
  attempts.delete(spaceId);
}
export class HospitalAccessError extends Error {}
export class HospitalRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
export function hospitalWriteUncertain(error: unknown) {
  return (
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    (error instanceof HospitalRequestError && (error.status < 400 || error.status >= 500))
  );
}
export async function hospitalApi<K extends HospitalAction>(
  action: K,
  input: HospitalInput<K>,
  options: { spaceId?: string | null; signal?: AbortSignal } = {},
): Promise<HospitalResult<K>> {
  const publicSpace = "spaceId" in input ? input.spaceId : undefined;
  if (publicSpace && action === "doctorLogin") {
    forgetDoctorSession(publicSpace);
    attempts.set(publicSpace, Symbol());
  }
  const attempt = publicSpace ? attempts.get(publicSpace) : undefined;
  const currentToken = publicSpace ? sessions.get(publicSpace) : undefined;
  const headers = publicSpace
    ? new Headers({ "content-type": "application/json" })
    : withSpaceHeaders(new Headers({ "content-type": "application/json" }), options.spaceId);
  if (currentToken) headers.set("authorization", `Bearer ${currentToken}`);
  const response = await fetch(`/api/hospital/${action}`, {
    method: "POST",
    // Only password checks need the first-party throttle cookie. Doctor sessions stay tab-local.
    credentials: !publicSpace ? "include" : action === "doctorLogin" ? "same-origin" : "omit",
    cache: "no-store",
    headers,
    signal: options.signal,
    body: JSON.stringify(input),
  });
  if (publicSpace) {
    if (attempt !== attempts.get(publicSpace) || currentToken !== sessions.get(publicSpace))
      throw new HospitalAccessError("This session has ended.");
    const session = response.headers.get("x-leave-session");
    if (session) sessions.set(publicSpace, session);
    if (action === "logout" || response.status === 401) forgetDoctorSession(publicSpace);
  }
  if (response.status === 401 || response.status === 403) {
    const denial = await response.json().catch((cause) => {
      throw new HospitalAccessError("Access denied", { cause });
    });
    throw new HospitalAccessError(denial?.error ?? "Access denied");
  }
  const body = await response.json();
  if (!response.ok)
    throw new HospitalRequestError(
      body.error ?? "Unable to complete the operation.",
      response.status,
    );
  return body;
}
