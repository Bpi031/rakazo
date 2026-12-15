import type {
  AdapterContext,
  ComputerRef,
  RuntimeSession,
  RuntimeSessionRequest,
} from "@rakazo/adapter-kit";
export const managedModelPhase: unique symbol;
export function runtimePostMayHaveArrived(error: unknown): boolean;
export function openComputerRuntime(
  base: string,
  token: string,
  computer: ComputerRef,
  request: RuntimeSessionRequest,
  context: AdapterContext,
  fetcher?: typeof fetch,
): Promise<RuntimeSession>;
