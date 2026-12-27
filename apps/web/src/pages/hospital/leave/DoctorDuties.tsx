import { Trans, useLingui } from "@lingui/react/macro";
import type { CallRequestKind, HospitalDoctor } from "@rakazo/contracts";
import { Button, FieldGroup, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { DutyFields, RequestKind } from "../../call-requests/DutyFields";
import { HospitalAccessError, hospitalApi, hospitalWriteUncertain } from "../api";

export function DoctorDuties({
  spaceId,
  doctor,
  onSignedOut,
}: {
  spaceId: string;
  doctor: Pick<HospitalDoctor, "corpId" | "name">;
  onSignedOut: () => void;
}) {
  const { t } = useLingui();
  const session = useId();
  const duties = useQuery({
    queryKey: ["doctor-duties", spaceId, session],
    queryFn: ({ signal }) => hospitalApi("doctorDuties", { spaceId }, { signal }),
    gcTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const [date, setDate] = useState("");
  const [kind, setKind] = useState<CallRequestKind | "">("");
  const [notice, setNotice] = useState("");
  const write = useManagedOperation();
  const pendingOperations = useRef(new Map<string, string>());
  const error = duties.error ?? write.error;
  if (error instanceof HospitalAccessError)
    return (
      <div className="space-y-3">
        <Notice tone="error">{error.message}</Notice>
        <Button variant="secondary" onClick={onSignedOut}>
          <Trans>Sign in again</Trans>
        </Button>
      </div>
    );
  if (!duties.data || duties.isError)
    return duties.error ? (
      <div className="space-y-3">
        <Notice tone="error">{duties.error.message}</Notice>
        <Button variant="secondary" onClick={() => void duties.refetch()}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    ) : (
      <p role="status">
        <Trans>Loading your requests…</Trans>
      </p>
    );
  return (
    <section className="space-y-4">
      <p className="text-body-sm text-muted-foreground">
        <Trans>Up to 5 requests per month.</Trans>
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!kind || !date) return;
          write.run(async (scope) => {
            setNotice("");
            const key = JSON.stringify([doctor.corpId, date, kind]);
            const operationId = pendingOperations.current.get(key) ?? crypto.randomUUID();
            pendingOperations.current.set(key, operationId);
            const result = await hospitalApi("submitDuty", {
              spaceId,
              operationId,
              corpId: doctor.corpId,
              confirmedName: doctor.name,
              date,
              kind,
            }).catch((cause) => {
              if (!hospitalWriteUncertain(cause)) throw cause;
              throw new Error(
                t`The submission may have been saved. Retry on this page. If you leave or sign in again, ask the manager to check before submitting it again.`,
                { cause },
              );
            });
            if (!scope.isCurrent()) return;
            pendingOperations.current.delete(key);
            setNotice(result.withdrawn ? t`Request withdrawn.` : t`Request submitted.`);
            setKind("");
            setDate("");
            await duties.refetch();
          });
        }}
      >
        <fieldset disabled={write.pending}>
          <FieldGroup className="grid gap-4 sm:grid-cols-[repeat(2,minmax(0,1fr))_auto] sm:items-end">
            <DutyFields
              date={date}
              setDate={setDate}
              kind={kind}
              setKind={setKind}
              disabled={write.pending}
            />
            <Button
              type="submit"
              className="justify-self-start"
              disabled={write.pending || !date || !kind}
            >
              <Trans>Submit request</Trans>
            </Button>
          </FieldGroup>
        </fieldset>
      </form>
      {error && <Notice tone="error">{error.message}</Notice>}
      {notice && (
        <p role="status" className="text-body-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <SectionHeading as="h2">
        <Trans>My duty requests</Trans>
      </SectionHeading>
      {duties.data.requests.length ? (
        <ul className="divide-y divide-border">
          {duties.data.requests.map((request) => (
            <li className="flex flex-wrap items-center gap-3 py-2" key={request.id}>
              <span className="tabular-nums">{request.date}</span>
              <RequestKind kind={request.kind} />
              <Button
                className="ms-auto"
                variant="secondary"
                size="sm"
                disabled={write.pending}
                onClick={() =>
                  write.run(async (scope) => {
                    setNotice("");
                    await hospitalApi("withdrawDuty", { spaceId, id: request.id });
                    if (!scope.isCurrent()) return;
                    setNotice(t`Request withdrawn.`);
                    await duties.refetch();
                  })
                }
              >
                <Undo2 aria-hidden="true" data-icon="inline-start" />
                <Trans>Withdraw</Trans>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-body-sm text-muted-foreground">
          <Trans>No duty requests yet.</Trans>
        </p>
      )}
    </section>
  );
}
