import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, FieldGroup, FieldLabel, Input } from "@rakazo/ui-web";
import { useId, useState } from "react";
import { Notice } from "../../../components/Notice";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import {
  forgetDoctorSession,
  HospitalAccessError,
  HospitalRequestError,
  hospitalApi,
  hospitalWriteUncertain,
} from "../api";

export function DoctorLogin({
  spaceId,
  onSignedIn,
  onCancel,
}: {
  spaceId: string;
  onSignedIn: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const { t } = useLingui();
  const [corpId, setCorpId] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [change, setChange] = useState(false);
  const operation = useManagedOperation();
  const mismatch = change && confirm.length > 0 && password !== confirm;
  return (
    <form
      className="mx-auto mt-12 max-w-sm space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (!corpId.trim() || !password || (change && confirm !== password)) return;
        operation.run(async (scope) => {
          if (change) {
            try {
              await hospitalApi("doctorPassword", { spaceId, password });
            } catch (cause) {
              if (!scope.isCurrent()) return;
              if (!(cause instanceof HospitalAccessError) && !hospitalWriteUncertain(cause))
                throw cause;
              forgetDoctorSession(spaceId);
              setChange(false);
              setPassword("");
              setConfirm("");
              throw new Error(
                t`The password change could not be confirmed. Sign in with your new password. If that fails, ask your manager for a new temporary password.`,
                { cause },
              );
            }
          } else {
            const result = await hospitalApi("doctorLogin", {
              spaceId,
              corpId: corpId.trim(),
              password,
            });
            if (!scope.isCurrent()) return;
            if (result.mustChange) {
              setPassword("");
              setChange(true);
              return;
            }
          }
          if (scope.isCurrent()) onSignedIn();
        });
      }}
    >
      <h1 className="text-heading2 font-medium">
        {change ? <Trans>Set your password</Trans> : <Trans>Leave and duty requests</Trans>}
      </h1>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${id}id`}>
            <Trans>Corp ID</Trans>
          </FieldLabel>
          <Input
            id={`${id}id`}
            required
            autoComplete="username"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={48}
            disabled={operation.pending}
            readOnly={change}
            value={corpId}
            onChange={(e) => setCorpId(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}password`}>
            {change ? <Trans>New password (12–128 characters)</Trans> : <Trans>Password</Trans>}
          </FieldLabel>
          <Input
            key={change ? "new" : "current"}
            id={`${id}password`}
            required
            type="password"
            autoComplete={change ? "new-password" : "current-password"}
            minLength={change ? 12 : 1}
            maxLength={128}
            disabled={operation.pending}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {change && (
          <Field>
            <FieldLabel htmlFor={`${id}confirm`}>
              <Trans>Confirm password</Trans>
            </FieldLabel>
            <Input
              id={`${id}confirm`}
              type="password"
              required
              autoComplete="new-password"
              aria-invalid={mismatch}
              minLength={12}
              maxLength={128}
              disabled={operation.pending}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
            {mismatch && (
              <Notice tone="error">
                <Trans>Passwords do not match.</Trans>
              </Notice>
            )}
          </Field>
        )}
      </FieldGroup>
      {operation.error && (
        <Notice tone="error">
          {operation.error instanceof HospitalRequestError && operation.error.status === 429 ? (
            <Trans>Too many sign-in attempts. Try again later.</Trans>
          ) : (
            operation.error.message
          )}
        </Notice>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={operation.pending || mismatch}>
          {change ? <Trans>Save and sign in</Trans> : <Trans>Sign in</Trans>}
        </Button>
        {change && (
          <Button type="button" variant="ghost" disabled={operation.pending} onClick={onCancel}>
            <Trans>Back to sign in</Trans>
          </Button>
        )}
      </div>
    </form>
  );
}
