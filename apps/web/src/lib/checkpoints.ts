import type { CheckpointView } from "@rakazo/contracts";
import { checkpointCopy, checkpointHttpError } from "./checkpoint-i18n";
import { recheckSessionOnUnauthorized, withSpaceHeaders } from "./query/rpc";
import { fetchPageRead } from "./rpc-lifecycle";

export async function checkpointApi<T>(
  route: string,
  botId: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
  spaceId?: string | null,
): Promise<T> {
  const base = `/api/checkpoints${route}`;
  const init = {
    credentials: "same-origin",
    mode: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: withSpaceHeaders(
      body === undefined ? {} : { "content-type": "application/json" },
      spaceId,
    ),
  } satisfies RequestInit;
  const response =
    body === undefined
      ? await fetchPageRead(`${base}?botId=${encodeURIComponent(botId)}`, {
          ...init,
          method: "GET",
          signal,
        })
      : await fetch(base, {
          ...init,
          method: "POST",
          signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(310000)]),
          body: JSON.stringify({ ...body, botId }),
        });
  recheckSessionOnUnauthorized(response.status);
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new Error(checkpointCopy().operationError);
  const value = await response.json();
  if (!response.ok) throw new Error(checkpointHttpError(value?.code, value?.error));
  return value as T;
}

/** Ignore in-flight recovery generations; reload only when the workspace is usable again. */
export function checkpointNeedsReload(
  previous: Pick<CheckpointView, "generation" | "blocked">,
  next: Pick<CheckpointView, "generation" | "blocked">,
): boolean {
  return !next.blocked && (previous.blocked || previous.generation !== next.generation);
}
