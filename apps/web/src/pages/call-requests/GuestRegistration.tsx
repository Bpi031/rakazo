import { Trans, useLingui } from "@lingui/react/macro";
import type {
  CallRequestDoctorView,
  CallRequestGuestView,
  CallRequestPublicView,
} from "@rakazo/contracts";
import { callRequestGuestInput } from "@rakazo/contracts";
import { Button, Checkbox, Field, FieldGroup, FieldLabel, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Notice } from "../../components/Notice";
import { CallRequestApiError, callRequestApi } from "../../lib/call-requests";
import { useManagedOperation } from "../../lib/query/use-managed-operation";

export type GuestSession = {
  base: string;
  sessionToken: string;
  onSessionExpired: () => void;
};

export function GuestRegistration({
  base,
  sessionToken,
  onSessionExpired,
  onRegistered,
}: GuestSession & { onRegistered: (guest: CallRequestGuestView) => void }) {
  const { t } = useLingui();
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const [error, setError] = useState("");
  const write = useManagedOperation();
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  const corpId = code.trim().toUpperCase();
  const validId = /^[A-Z0-9_.-]{1,48}$/.test(corpId);
  // A different login in this browser must not reuse the previous guest's lookup.
  const login = useId();
  const lookup = useQuery({
    queryKey: ["call-request-doctor", base, login, corpId],
    enabled: validId,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const doctor = await callRequestApi<CallRequestDoctorView>(`${base}/doctor`, {
        body: { corpId },
        sessionToken,
        signal,
      });
      if (doctor.state !== "personal") return { doctor };
      const { spaceId } = await callRequestApi<CallRequestPublicView>(base, {
        sessionToken,
        signal,
      });
      return { doctor, href: `/leave/${encodeURIComponent(spaceId)}` };
    },
  });
  useEffect(() => {
    if (lookup.error instanceof CallRequestApiError && lookup.error.status === 401)
      onSessionExpired();
  }, [lookup.error, onSessionExpired]);

  const doctor = lookup.isSuccess && !lookup.isFetching ? lookup.data.doctor : undefined;
  const missing = doctor?.state === "missing";
  const confirmedName = missing
    ? name.trim()
    : doctor?.state === "registered"
      ? (doctor.name ?? "")
      : "";
  const address = callRequestGuestInput.shape.email.safeParse(email);
  const canSubmit =
    validId && address.success && !!confirmedName && confirmed === confirmedName && !write.pending;

  function submit() {
    if (!canSubmit) return;
    write.run(async (scope) => {
      setError("");
      const controller = new AbortController();
      attempt.current = controller;
      const { signal } = controller;
      try {
        const guest = await callRequestApi<CallRequestGuestView>(`${base}/register`, {
          body: { corpId, email: email.trim(), confirmedName },
          sessionToken,
          signal,
        });
        if (signal.aborted || !scope.isCurrent()) return;
        if (
          guest.corpId !== corpId ||
          (guest.state === "registered" && guest.name !== confirmedName)
        ) {
          onSessionExpired();
          return;
        }
        onRegistered(guest);
      } catch (cause) {
        if (signal.aborted || !scope.isCurrent()) return;
        if (cause instanceof CallRequestApiError && cause.status === 401) return onSessionExpired();
        if (
          cause instanceof CallRequestApiError &&
          (cause.code === "identity_changed" || cause.code === "profile_changed")
        ) {
          setConfirmed("");
          setName("");
          setError(
            cause.code === "identity_changed"
              ? t`The doctor details changed. Check the current name before continuing.`
              : "",
          );
          await lookup.refetch();
          return;
        }
        setError(
          cause instanceof CallRequestApiError && cause.status === 429
            ? t`Too many attempts. Try again later.`
            : t`Could not confirm your details. Check your Corp ID and email or contact your manager.`,
        );
      }
    });
  }

  return (
    <form
      className="mx-auto w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h2 className="text-body font-medium">
        <Trans>Confirm your details</Trans>
      </h2>
      <fieldset disabled={write.pending} className="space-y-4">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="call-corp-id">
              <Trans>Corp ID</Trans>
            </FieldLabel>
            <Input
              id="call-corp-id"
              required
              maxLength={48}
              autoCapitalize="characters"
              spellCheck={false}
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setName("");
                setConfirmed("");
                setError("");
              }}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="call-email">
              <Trans>Email</Trans>
            </FieldLabel>
            <Input
              id="call-email"
              type="email"
              required
              maxLength={254}
              autoCapitalize="none"
              spellCheck={false}
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                setConfirmed("");
                setError("");
              }}
            />
          </Field>
          {missing && (
            <Field>
              <FieldLabel htmlFor="call-name">
                <Trans>Full name</Trans>
              </FieldLabel>
              <Input
                id="call-name"
                required
                maxLength={120}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setConfirmed("");
                  setError("");
                }}
              />
            </Field>
          )}
        </FieldGroup>
        <div aria-live="polite" className="text-body-sm empty:hidden">
          {corpId && !validId ? (
            <Trans>Check the Corp ID.</Trans>
          ) : lookup.isFetching ? (
            <Trans>Checking doctor…</Trans>
          ) : lookup.isError ? (
            <div className="flex flex-wrap items-center gap-2">
              <Trans>Could not check the doctor.</Trans>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void lookup.refetch()}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : doctor?.state === "personal" ? (
            <a className="text-link underline" href={lookup.data?.href}>
              <Trans>Sign in with your personal doctor account</Trans>
            </a>
          ) : doctor?.state === "conflict" ? (
            <Trans>Ask your manager to resolve the duplicate Corp ID in Doctor Contact List.</Trans>
          ) : doctor?.state === "inactive" ? (
            <Trans>This doctor is inactive. Contact your manager.</Trans>
          ) : doctor?.state === "unverified" ? (
            <Trans>Awaiting manager verification. Sign in again once approved.</Trans>
          ) : missing ? (
            <Trans>Corp ID not found. Check the ID or register for manager verification.</Trans>
          ) : null}
        </div>
        {!!confirmedName && (
          <div className="space-y-1">
            <Field orientation="horizontal">
              <Checkbox
                id="call-confirm-name"
                checked={confirmed === confirmedName}
                disabled={write.pending || !address.success}
                onCheckedChange={(next) => setConfirmed(next === true ? confirmedName : "")}
              />
              <FieldLabel
                htmlFor="call-confirm-name"
                className="min-w-0 flex-col items-start gap-1 wrap-anywhere"
              >
                <span>
                  <Trans>
                    I am {confirmedName} ({corpId})
                  </Trans>
                </span>
                {address.success && <span className="text-body-sm">{address.data}</span>}
              </FieldLabel>
            </Field>
            {address.success ? (
              <p className="text-body-sm text-muted-foreground">
                <Trans>
                  Check your email before continuing. Only a manager can correct it later.
                </Trans>
              </p>
            ) : email.trim() ? (
              <p className="text-body-sm text-destructive">
                <Trans>Enter a valid email address.</Trans>
              </p>
            ) : null}
          </div>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        {(!doctor || missing || doctor.state === "registered") && (
          <Button type="submit" disabled={!canSubmit}>
            {missing ? <Trans>Register</Trans> : <Trans>Continue</Trans>}
          </Button>
        )}
      </fieldset>
    </form>
  );
}
