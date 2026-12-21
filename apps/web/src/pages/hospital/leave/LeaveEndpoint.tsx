import { useLingui } from "@lingui/react/macro";
import type { PointerEvent } from "react";
import { useRef, useState } from "react";
import type { LeaveEdge } from "./drag-range";
import { halfAtBoundary } from "./drag-range";
import { formatLeaveDates } from "./leave-date-label";

type Point = { left: number; day: number; zoom: number };
type Grab = { pointer: number; offset: number; x: number; point: Point };

function axis(handle: HTMLElement): Point | undefined {
  const sheet = handle.closest<HTMLElement>("[data-leave-sheet]");
  const rect = sheet?.querySelector("[data-leave-date]")?.getBoundingClientRect();
  if (rect?.width) {
    return { left: rect.left, day: rect.width, zoom: Number(sheet?.dataset.sheetZoom) || 1 };
  }
}

export function LeaveEndpoint({
  edge,
  boundary,
  dates,
  description,
  onMove,
}: {
  edge: LeaveEdge;
  boundary: number;
  dates: readonly string[];
  description: string;
  onMove?: (edge: LeaveEdge, next: number) => void;
}) {
  const { t, i18n } = useLingui();
  const grab = useRef<Grab | undefined>(undefined);
  const [preview, setPreview] = useState<{ value: number; dx: number }>();
  const start = edge === "start";
  const atSheetEdge = start ? boundary === 0 : boundary === dates.length;
  const handlePosition = atSheetEdge
    ? start
      ? "left-0 w-2.5"
      : "right-0 w-2.5"
    : start
      ? "-left-3.5 w-5"
      : "-right-3.5 w-5";
  const iconPosition = start === atSheetEdge ? "left-0.5" : "right-0.5";
  const chevron = `absolute size-1.5 border-t border-current ${
    start ? "left-0 -rotate-45 border-l" : "right-0 rotate-45 border-r"
  }`;

  function clear() {
    grab.current = undefined;
    setPreview(undefined);
  }
  function target(event: PointerEvent<HTMLButtonElement>) {
    const held = grab.current;
    if (!held || held.pointer !== event.pointerId) return;
    const scale = axis(event.currentTarget) ?? held.point;
    const delta = event.clientX - held.x;
    if (Math.abs(delta) < 4 && scale.left === held.point.left) return;
    const raw = (event.clientX - held.offset - scale.left) / scale.day;
    const value = Math.max(0, Math.min(dates.length, Math.round(raw * 2) / 2));
    if (value === boundary || !halfAtBoundary(dates, edge, value)) return;
    return { value, dx: ((value - boundary) * scale.day) / scale.zoom };
  }

  if (!onMove)
    return (
      <span
        aria-hidden="true"
        className={`${chevron} top-px -translate-y-1/2`}
        data-leave-arrow={edge}
      />
    );

  const label = start ? t`Drag start` : t`Drag end`;
  const half = preview && halfAtBoundary(dates, edge, preview.value);
  return (
    <button
      type="button"
      aria-label={label}
      aria-description={description}
      title={label}
      data-leave-endpoint={edge}
      className={`pointer-events-auto absolute top-0 z-10 h-6 -translate-y-1/2 cursor-ew-resize touch-none select-none rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${handlePosition}`}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        onMove(edge, boundary + (event.key === "ArrowLeft" ? -0.5 : 0.5));
      }}
      onPointerDown={(event) => {
        if (grab.current || event.button !== 0 || !event.isPrimary) return;
        const point = axis(event.currentTarget);
        if (!point) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        grab.current = {
          pointer: event.pointerId,
          x: event.clientX,
          offset: event.clientX - point.left - boundary * point.day,
          point,
        };
      }}
      onPointerMove={(event) => {
        if (grab.current?.pointer !== event.pointerId) return;
        if (event.currentTarget.closest("[data-sheet-pinching]")) {
          clear();
          return;
        }
        const next = target(event);
        setPreview((current) =>
          current?.value === next?.value && current?.dx === next?.dx ? current : next,
        );
      }}
      onPointerUp={(event) => {
        if (grab.current?.pointer !== event.pointerId) return;
        const next = event.currentTarget.closest("[data-sheet-pinching]")
          ? undefined
          : target(event);
        clear();
        if (next) onMove(edge, next.value);
      }}
      onPointerCancel={clear}
      onLostPointerCapture={clear}
    >
      <span
        className={`pointer-events-none absolute top-1/2 size-1.5 -translate-y-1/2 ${iconPosition}`}
        style={preview ? { transform: `translateX(${preview.dx}px)` } : undefined}
        aria-hidden="true"
      >
        <span className={chevron} data-leave-arrow={edge} />
        {half && (
          <span className="absolute start-1/2 bottom-full z-30 -translate-x-1/2 whitespace-nowrap rounded border border-border bg-popover px-1.5 py-0.5 text-label text-popover-foreground">
            {formatLeaveDates(
              {
                start: half.date,
                end: half.date,
                startHalf: half.part,
                endHalf: half.part,
              },
              i18n.locale,
            )}
          </span>
        )}
      </span>
    </button>
  );
}
