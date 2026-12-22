import type { HospitalWardView } from "@rakazo/contracts";
import { useQueries } from "@tanstack/react-query";
import { hospitalApi } from "../api";

export function wardMonthKey(scope: string, month: string) {
  return ["hospital", "ward", scope, month] as const;
}

type WardMonthState = { view?: HospitalWardView; loading: boolean; error: boolean };

export function useWardMonths(scope: string, month: string, loaded: readonly string[]) {
  const months = [...new Set([month, ...loaded])];
  return useQueries({
    queries: months.map((key) => ({
      queryKey: wardMonthKey(scope, key),
      queryFn: () => hospitalApi("ward", { month: key }),
      retry: false,
      gcTime: 0,
      refetchOnWindowFocus: "always" as const,
    })),
    combine: (queries) => {
      const result: Record<string, WardMonthState> = {};
      queries.forEach((query, i) => {
        result[months[i]!] = {
          view: query.isError ? undefined : query.data,
          loading: query.isPending,
          error: query.isError,
        };
      });
      return result;
    },
  });
}
