import { Clock3 } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../lib/rpc";

const POLL_MS = 30_000;
const READ_TIMEOUT_MS = 10_000;
type Phase = "running" | "stopping" | null;

export function RostBackgroundIndicator({ botId, spaceId }: { botId: string; spaceId: string }) {
  const [observation, setObservation] = useState<{ botId: string; spaceId: string; phase: Phase }>();

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    const suspend = () => {
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const refresh = async () => {
      if (disposed || document.hidden || pending) return;
      clearTimeout(timer);
      const request = new AbortController();
      pending = request;
      let phase: Phase = null;
      try {
        const result = await rpc.routines.rostBackgroundActivity({ botId }, {
          context: { spaceId },
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
        });
        phase = result.phase;
      } catch {
        // No observation is not evidence that a job is still active.
      }
      if (disposed || pending !== request || request.signal.aborted) return;
      pending = undefined;
      setObservation({ botId, spaceId, phase });
      timer = setTimeout(() => void refresh(), POLL_MS);
    };
    const hide = () => {
      suspend();
      setObservation(undefined);
    };
    const show = () => void refresh();
    const visibility = () => document.hidden ? hide() : show();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    show();
    return () => {
      disposed = true;
      suspend();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [botId, spaceId]);

  const phase = observation?.botId === botId && observation.spaceId === spaceId ? observation.phase : null;
  const label = phase === "stopping" ? "Roster stopping" : "Roster running in background";
  return (
    <span role="status" className={phase ? "shrink-0" : "sr-only"}>
      {phase && (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300" title={label}>
          <Clock3 aria-hidden="true" className={`size-4 ${phase === "running" ? "motion-safe:animate-pulse" : ""}`} />
          <span className="sr-only sm:not-sr-only">{label}</span>
        </span>
      )}
    </span>
  );
}
