import type { HospitalAction, HospitalInput, HospitalResult } from "@rakazo/contracts";
import { withSpaceHeaders } from "../../lib/query/rpc";

export class HospitalAccessError extends Error {}
export async function hospitalApi<K extends HospitalAction>(
  action: K,
  input: HospitalInput<K>,
  options: { spaceId?: string | null; signal?: AbortSignal } = {},
): Promise<HospitalResult<K>> {
  const headers = withSpaceHeaders(
    new Headers({ "content-type": "application/json" }),
    options.spaceId,
  );
  const response = await fetch(`/api/hospital/${action}`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers,
    signal: options.signal,
    body: JSON.stringify(input),
  });
  if (response.status === 401 || response.status === 403) {
    const denial = await response.json().catch((cause) => {
      throw new HospitalAccessError("Access denied", { cause });
    });
    throw new HospitalAccessError(denial?.error ?? "Access denied");
  }
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Unable to complete the operation.");
  return body;
}
