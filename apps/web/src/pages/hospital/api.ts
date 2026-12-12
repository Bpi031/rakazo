import type { HospitalAction, HospitalInput, HospitalResult } from "@rakazo/contracts";
import { withSpaceHeaders } from "../../lib/query/rpc";

// Held only by this tab. Different doctors may share a browser.
const sessions = new Map<string, string>();
export async function hospitalApi<K extends HospitalAction>(
  action: K,
  input: HospitalInput<K>,
): Promise<HospitalResult<K>> {
  const publicSpace = "spaceId" in input ? input.spaceId : undefined;
  const headers = publicSpace
    ? new Headers({ "content-type": "application/json" })
    : withSpaceHeaders(new Headers({ "content-type": "application/json" }));
  if (publicSpace && sessions.has(publicSpace))
    headers.set("authorization", `Bearer ${sessions.get(publicSpace)}`);
  const response = await fetch(`/api/hospital/${action}`, {
    method: "POST",
    credentials: publicSpace ? "omit" : "include",
    cache: "no-store",
    headers,
    body: JSON.stringify(input),
  });
  if (publicSpace) {
    const session = response.headers.get("x-leave-session");
    if (session) sessions.set(publicSpace, session);
    if (action === "logout" || response.status === 401) sessions.delete(publicSpace);
  }
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Unable to complete the operation.");
  return body;
}
