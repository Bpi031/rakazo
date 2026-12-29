import { Trans } from "@lingui/react/macro";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { flushSync } from "react-dom";
import { useManagedOperation } from "../../../lib/query/use-managed-operation";
import { useEventListener } from "../../../lib/use-event-listener";
import { forgetDoctorSession, HospitalAccessError, hospitalApi } from "../api";
import { DoctorDuties } from "./DoctorDuties";
import { DoctorLeaveRequests } from "./DoctorLeaveRequests";
import { DoctorLogin } from "./DoctorLogin";
import { Failure } from "./Requests";

function MyLeave({ spaceId, onSignedOut }: { spaceId: string; onSignedOut: () => void }) {
  const session = useId();
  const [openedDuty, setOpenedDuty] = useState(false);
  const mine = useQuery({
    queryKey: ["doctor-leave", spaceId, session],
    queryFn: ({ signal }) => hospitalApi("mine", { spaceId }, { signal }),
    refetchOnWindowFocus: true,
    retry: false,
    gcTime: 0,
  });
  const logout = useManagedOperation();
  const denied = mine.error instanceof HospitalAccessError;
  const data = denied ? undefined : mine.data;
  return (
    <section className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-heading2 font-medium">
            <Trans>Leave and duty requests</Trans>
          </h1>
          {data && (
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
              <p className="wrap-anywhere font-medium">{data.doctor.name}</p>
              <p className="wrap-anywhere text-body-sm text-muted-foreground">
                {data.doctor.corpId}
              </p>
            </div>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={logout.pending}
          onClick={() =>
            logout.run(async (scope) => {
              try {
                await hospitalApi("logout", { spaceId });
              } finally {
                if (scope.isCurrent()) onSignedOut();
              }
            })
          }
        >
          <LogOut />
          <Trans>Sign out</Trans>
        </Button>
      </header>
      <Failure error={logout.error ?? mine.error} />
      {mine.isPending && (
        <p role="status">
          <Trans>Loading your requests…</Trans>
        </p>
      )}
      {denied ? (
        <Button variant="outline" onClick={onSignedOut}>
          <Trans>Sign in again</Trans>
        </Button>
      ) : mine.isError ? (
        <Button variant="outline" disabled={mine.isFetching} onClick={() => void mine.refetch()}>
          <Trans>Retry</Trans>
        </Button>
      ) : null}
      {data && (
        <Tabs
          defaultValue="leave"
          className={mine.isError ? "hidden" : "gap-5"}
          onValueChange={(value) => {
            if (value === "duty") setOpenedDuty(true);
          }}
        >
          <TabsList>
            <TabsTrigger value="leave">
              <Trans context="doctor time off">Leave</Trans>
            </TabsTrigger>
            <TabsTrigger value="duty">
              <Trans>Duty requests</Trans>
            </TabsTrigger>
          </TabsList>
          <TabsContent value="leave" keepMounted>
            <DoctorLeaveRequests
              data={data}
              spaceId={spaceId}
              unavailable={mine.isError}
              refresh={() => void mine.refetch()}
            />
          </TabsContent>
          <TabsContent value="duty" keepMounted>
            {openedDuty && (
              <DoctorDuties spaceId={spaceId} doctor={data.doctor} onSignedOut={onSignedOut} />
            )}
          </TabsContent>
        </Tabs>
      )}
    </section>
  );
}

export function LeaveDoctorPage({ spaceId }: { spaceId: string }) {
  const [authenticated, setAuthenticated] = useState(false);
  const [generation, restart] = useState(0);
  useEffect(() => () => forgetDoctorSession(spaceId), [spaceId]);
  function clear() {
    forgetDoctorSession(spaceId);
    setAuthenticated(false);
    restart((previous) => previous + 1);
  }
  useEventListener(window, "pagehide", () => flushSync(clear));
  return (
    <main className="h-full min-h-0 overflow-y-auto bg-background text-foreground">
      <div
        key={generation}
        className={
          "mx-auto w-full space-y-6 px-4 py-8 sm:px-8 " +
          (authenticated ? "max-w-5xl" : "max-w-2xl")
        }
      >
        {authenticated ? (
          <MyLeave spaceId={spaceId} onSignedOut={clear} />
        ) : (
          <DoctorLogin
            spaceId={spaceId}
            onSignedIn={() => setAuthenticated(true)}
            onCancel={clear}
          />
        )}
      </div>
    </main>
  );
}
