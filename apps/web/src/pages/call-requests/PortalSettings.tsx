import { Trans, useLingui } from "@lingui/react/macro";
import type {
  CallRequestPortal,
  CallRequestPortalPassword,
  CallRequestPortalView,
} from "@rakazo/contracts";
import { Button, Dialog, DialogContent, DialogTitle, Input, Label, Skeleton } from "@rakazo/ui-web";
import { Check, KeyRound, Link2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { CallRequestApiError, callRequestApi } from "../../lib/call-requests";
import { dutyRequestsPortalPath } from "../../lib/hospital-routes";
import type { SaveScope } from "../../lib/query/query";
import { useManagedOperation } from "../../lib/query/use-managed-operation";

const portalRoute = "/manage/portal";

async function copyPassword(signal: AbortSignal, spaceId: string | null) {
  const clipboard = navigator.clipboard;
  if (!clipboard) throw new Error("Clipboard access is unavailable.");
  const password = callRequestApi<CallRequestPortalPassword>(`${portalRoute}/password`, {
    manager: true,
    signal,
    spaceId,
  }).then((result) => result.password);
  if (typeof ClipboardItem === "function" && typeof clipboard.write === "function") {
    // Start clipboard access in the click handler, even when retrieving the password takes time.
    const data = password.then((value) => new Blob([value], { type: "text/plain" }));
    await Promise.all([data, clipboard.write([new ClipboardItem({ "text/plain": data })])]);
  } else {
    const value = await password;
    if (!signal.aborted) await clipboard.writeText(value);
  }
}

export function CallRequestPortalSettings({ spaceId }: { spaceId?: string | null }) {
  const { t } = useLingui();
  const [portal, setPortal] = useState<CallRequestPortal | null | undefined>(undefined);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [available, setAvailable] = useState(true);
  const [error, setError] = useState("");
  const write = useManagedOperation();
  const wrongSpace = !!portal && !!spaceId && portal.spaceId !== spaceId;
  const busy = write.pending || wrongSpace || !spaceId;
  const [dialog, setDialog] = useState<"generate" | "password" | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState<"link" | "password" | "updated" | null>(null);
  const action = useRef<AbortController | null>(null);

  useEffect(() => () => action.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    void callRequestApi<CallRequestPortalView>(portalRoute, {
      manager: true,
      signal: controller.signal,
    }).then(
      (result) => {
        if (!controller.signal.aborted) setPortal(result.portal);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        if (
          cause instanceof CallRequestApiError &&
          (cause.status === 401 || cause.status === 403)
        ) {
          setAvailable(false);
          return;
        }
        setLoadError(
          cause instanceof Error ? cause.message : t`The request could not be completed.`,
        );
      },
    );
    return () => controller.abort();
  }, [loadAttempt, t]);

  function openDialog(next: typeof dialog) {
    setDialog(next);
    setError("");
    setNotice(null);
    setUsername("");
    setPassword("");
  }

  function run(task: (signal: AbortSignal, scope: SaveScope) => Promise<void>) {
    write.run(async (scope) => {
      const controller = new AbortController();
      action.current = controller;
      setError("");
      setNotice(null);
      try {
        await task(controller.signal, scope);
      } catch (cause) {
        if (!controller.signal.aborted && scope.isCurrent())
          setError(cause instanceof Error ? cause.message : t`The request could not be completed.`);
      } finally {
        if (action.current === controller) action.current = null;
      }
    });
  }

  function generate() {
    run(async (signal, scope) => {
      const result = await callRequestApi<CallRequestPortalView>(portalRoute, {
        manager: true,
        body: { username },
        signal,
        spaceId: scope.spaceId,
      });
      if (!signal.aborted && scope.isCurrent()) {
        setPortal(result.portal);
        openDialog(null);
      }
    });
  }

  function changePassword(next: string | undefined) {
    run(async (signal, scope) => {
      await callRequestApi<CallRequestPortalPassword>(`${portalRoute}/password`, {
        manager: true,
        body: next === undefined ? {} : { password: next },
        signal,
        spaceId: scope.spaceId,
      });
      if (!signal.aborted && scope.isCurrent()) {
        openDialog(null);
        setNotice("updated");
      }
    });
  }

  if (!available) return null;
  if (loadError) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
        <Button variant="outline" size="sm" onClick={() => setLoadAttempt((value) => value + 1)}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  }
  if (portal === undefined) {
    return <Skeleton role="status" aria-label={t`Loading…`} className="h-9 w-48" />;
  }

  return (
    <section aria-label={t`Doctor submission page`} className="space-y-2">
      {wrongSpace && (
        <p role="status" className="text-sm text-warning">
          <Trans>
            This submission page belongs to {portal?.spaceName || t`another workspace`}. Switch to
            that workspace to copy its link or manage its password.
          </Trans>
        </p>
      )}
      {portal ? (
        <div className="flex flex-wrap items-start gap-3">
          {" "}
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              run(async (signal, scope) => {
                const url = new URL(dutyRequestsPortalPath(portal.id), window.location.origin);
                await navigator.clipboard.writeText(url.href);
                if (!signal.aborted && scope.isCurrent()) setNotice("link");
              })
            }
          >
            {notice === "link" ? <Check /> : <Link2 />}
            <Trans>Copy submission link</Trans>
          </Button>
          <details className="text-sm">
            <summary className="cursor-pointer rounded-lg px-3 py-2 font-medium">
              <Trans>Manage submission page</Trans>
            </summary>
            <div className="mt-2 space-y-3 rounded-lg border border-border p-4">
              <p className="break-all text-muted-foreground">
                <Trans>Username</Trans>{" "}
                <span className="font-medium text-foreground">{portal.username}</span>
              </p>
              <div className="flex flex-wrap gap-2">
                {" "}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    run(async (signal, scope) => {
                      await copyPassword(signal, scope.spaceId);
                      if (!signal.aborted && scope.isCurrent()) setNotice("password");
                    })
                  }
                >
                  {notice === "password" ? <Check /> : <KeyRound />}
                  <Trans>Copy password</Trans>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => openDialog("password")}
                >
                  <Trans>Change password</Trans>
                </Button>
              </div>
            </div>
          </details>
        </div>
      ) : (
        <Button variant="outline" onClick={() => openDialog("generate")}>
          <Trans>Generate doctor submission page</Trans>
        </Button>
      )}
      {notice && (
        <span
          role="status"
          className={notice === "updated" ? "text-sm text-muted-foreground" : "sr-only"}
        >
          {notice === "updated" ? <Trans>Password updated</Trans> : <Trans>Copied</Trans>}
        </span>
      )}
      {error && !dialog && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={dialog !== null}
        onOpenChange={(next) => {
          if (!next && !busy) openDialog(null);
        }}
      >
        <DialogContent>
          <DialogTitle className="pe-7">
            {dialog === "generate" ? (
              <Trans>Generate doctor submission page</Trans>
            ) : (
              <Trans>Change password</Trans>
            )}
          </DialogTitle>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (dialog === "generate" && username.trim()) generate();
              if (dialog === "password" && password.trim() && password.length >= 12)
                changePassword(password);
            }}
          >
            {dialog === "generate" ? (
              <div className="space-y-2">
                <Label htmlFor="new-portal-username">
                  <Trans>Username</Trans>
                </Label>
                <Input
                  id="new-portal-username"
                  autoComplete="off"
                  required
                  maxLength={80}
                  disabled={busy}
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                />
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="new-portal-password">
                  <Trans>New password</Trans>
                </Label>
                <Input
                  id="new-portal-password"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  maxLength={128}
                  aria-describedby="portal-password-length"
                  disabled={busy}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <p id="portal-password-length" className="text-sm text-muted-foreground">
                  <Trans>Use at least 12 characters.</Trans>
                </p>
              </div>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {dialog === "password" && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => changePassword(undefined)}
                >
                  <Trans>Generate random password</Trans>
                </Button>
              )}
              <Button
                type="submit"
                disabled={
                  busy ||
                  (dialog === "generate"
                    ? !username.trim()
                    : !password.trim() || password.length < 12)
                }
              >
                {dialog === "generate" ? <Trans>Generate page</Trans> : <Trans>Save</Trans>}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
