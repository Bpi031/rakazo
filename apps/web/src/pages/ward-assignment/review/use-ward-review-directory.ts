import { useLingui } from "@lingui/react/macro";
import type { DoctorPrimaryKey } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import type { WardReviewDirectory } from "../ward-store";
import { emptyWardReviewDirectory, loadLegacyWardReviewDirectory } from "../ward-store";

type SaveDirectory = {
  next: WardReviewDirectory;
  onFailure?: (error: Error) => void;
};

export function useWardReviewDirectory(
  scope: string,
  primaryKey?: DoctorPrimaryKey,
  enabled = true,
) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const key = queries.spaceSettings.wardDirectory.queryKey();
  const remote = useQuery({
    ...queries.spaceSettings.wardDirectory.queryOptions(),
    enabled,
    refetchOnWindowFocus: "always",
  });
  const confirmedEmpty =
    enabled && remote.isFetchedAfterMount && remote.isSuccess && remote.data === null;
  const legacy = useQuery({
    queryKey: ["legacy-ward-directory", scope],
    queryFn: () => loadLegacyWardReviewDirectory(scope),
    enabled: confirmedEmpty,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const localReady = legacy.isFetchedAfterMount && legacy.isSuccess && !legacy.isFetching;
  const migrating = useRef(false);

  const save = useSave({
    rememberInput: false,
    saveScoped: async ({ next }: SaveDirectory, rpc, { isCurrent }) => {
      if (!isCurrent()) throw new Error(t`Reopen the contact list before saving.`);
      const { revision, doctors, attributes, attributeValues } = next;
      const saved = await rpc.spaceSettings.saveWardDirectory({
        revision,
        doctors,
        attributes,
        attributeValues,
      });
      if (isCurrent())
        await writeSaved(queryClient, key, (current) =>
          current && current.revision > saved.revision ? current : saved,
        );
      return saved;
    },
    stale: [key],
    onFailed: (error, input) => {
      input.onFailure?.(error);
      // A concurrent migration may have won, or our own write may have reached the server
      // before the connection dropped. Read once before offering another attempt.
      void queryClient.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  const runMigration = save.run;

  useEffect(() => {
    if (
      !confirmedEmpty ||
      remote.isFetching ||
      !localReady ||
      !legacy.data ||
      migrating.current ||
      save.pending
    )
      return;
    migrating.current = true;
    runMigration({ next: { ...legacy.data, revision: 0 } });
  }, [confirmedEmpty, legacy.data, localReady, remote.isFetching, runMigration, save.pending]);

  const directory = useMemo(() => {
    if (!remote.data && (remote.data !== null || legacy.data !== null)) return null;
    const empty = emptyWardReviewDirectory();
    return { ...empty, ...remote.data, primaryKey: primaryKey ?? empty.primaryKey };
  }, [legacy.data, primaryKey, remote.data]);

  const loadError = !directory && (remote.error || legacy.error || save.error);

  return {
    directory,
    pending: save.pending,
    error: loadError ? errorText(loadError, t`Could not load the contact list.`) : undefined,
    retry() {
      migrating.current = false;
      save.reset();
      if (legacy.isError) void legacy.refetch();
      void remote.refetch();
    },
    async persist(next: WardReviewDirectory): Promise<WardReviewDirectory> {
      let failure: Error | undefined;
      const saved = await save.runAndWait({
        next,
        onFailure: (error) => {
          failure = error;
        },
      });
      if (saved) return { ...saved, primaryKey: next.primaryKey };
      throw new Error(
        errorCode(failure) === "CONFLICT"
          ? t`The contact list changed in another browser. Open the editor again before saving.`
          : errorText(failure, t`Could not save the contact list.`),
      );
    },
  };
}
