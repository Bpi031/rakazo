import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { dutyRequestsPath } from "../../lib/hospital-routes";
import { queryClient } from "../../lib/query/query";
import { hospitalApi } from "../hospital/api";

export function useHospitalWorkspace(
  userId: string | undefined,
  shellSpaceId: string | null,
  bootstrap: { spaceId?: string | null; hospitalWorkflowsAvailable?: boolean } | null | undefined,
  workspace: ReactNode,
  navigate: (path: string) => void,
) {
  const spaceId = shellSpaceId ?? bootstrap?.spaceId ?? null;
  const key = ["hospital-installation", userId, spaceId];
  const available = Boolean(userId && spaceId && bootstrap?.hospitalWorkflowsAvailable);
  const query = useQuery({
    queryKey: key,
    enabled: available,
    queryFn: ({ signal }) => hospitalApi("appStatus", {}, { spaceId, signal }),
    retry: false,
  });
  const status = available && !query.isError ? query.data : undefined;

  async function change(installed: boolean) {
    if (!available || !status?.canManage || !spaceId) return;
    const next = await hospitalApi(installed ? "installApp" : "uninstallApp", {}, { spaceId });
    queryClient.setQueryData(key, next);
    void queryClient.invalidateQueries({ queryKey: ["hospital-permissions", userId, spaceId] });
  }

  return {
    sidebar: {
      hospitalSpaceId: spaceId,
      hospitalInstalled: status?.installed === true,
      openCallRequests: status?.canManageDutyRequests
        ? () => navigate(dutyRequestsPath)
        : undefined,
    },
    app: status?.canManage ? { installed: status.installed, change } : undefined,
    workspace:
      workspace &&
      (status?.installed ? (
        workspace
      ) : (
        <div className="p-6 text-muted-foreground">
          {!bootstrap || (available && query.isPending) ? (
            <Trans>Loading workspace...</Trans>
          ) : (
            <Trans>This page is unavailable in this space.</Trans>
          )}
        </div>
      )),
  };
}
