import { Trans, useLingui } from "@lingui/react/macro";
import type { GuestLeaveView } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useId } from "react";
import { CallRequestApiError, callRequestApi } from "../../../lib/call-requests";
import { DoctorLeaveRequests } from "./DoctorLeaveRequests";
import { Failure } from "./Requests";

function sessionEnded(error: unknown) {
  return (
    error instanceof CallRequestApiError &&
    (error.status === 401 || error.code === "profile_changed")
  );
}

export function GuestLeave({
  active,
  base,
  sessionToken,
  onSessionExpired,
}: {
  active: boolean;
  base: string;
  sessionToken: string;
  onSessionExpired: () => void;
}) {
  const { t } = useLingui();
  const session = useId();
  const route = `${base}/leave`;
  const mine = useQuery({
    queryKey: ["guest-leave", base, session],
    queryFn: ({ signal }) => callRequestApi<GuestLeaveView>(route, { sessionToken, signal }),
    enabled: active,
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
    gcTime: 0,
  });
  useEffect(() => {
    if (sessionEnded(mine.error)) onSessionExpired();
  }, [mine.error, onSessionExpired]);
  if (mine.isPending)
    return (
      <p role="status">
        <Trans>Loading your requests…</Trans>
      </p>
    );
  const refresh = () => void mine.refetch();
  return (
    <section className="space-y-3">
      {mine.isError ? (
        <div className="space-y-2">
          <Failure error={mine.error} />
          <Button variant="outline" disabled={mine.isFetching} onClick={refresh}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <p className="flex-1 text-body-sm text-muted-foreground">
            <Trans>
              You can review and amend requests made in this session. For earlier requests, contact
              your manager.
            </Trans>
          </p>
          <Button
            variant="ghost"
            size="icon"
            title={t`Refresh requests`}
            aria-label={t`Refresh requests`}
            disabled={mine.isFetching}
            onClick={refresh}
          >
            <RefreshCw className={mine.isFetching ? "animate-spin" : undefined} />
          </Button>
        </div>
      )}
      {mine.data && (
        <DoctorLeaveRequests
          data={mine.data}
          unavailable={mine.isError}
          refreshing={mine.isFetching}
          refresh={refresh}
          applyGuest={async (input) => {
            try {
              await callRequestApi(route, { sessionToken, body: input });
            } catch (error) {
              if (sessionEnded(error)) onSessionExpired();
              else if (
                error instanceof CallRequestApiError &&
                (error.status === 409 || error.status === 404)
              )
                await mine.refetch();
              throw error;
            }
          }}
        />
      )}
    </section>
  );
}
