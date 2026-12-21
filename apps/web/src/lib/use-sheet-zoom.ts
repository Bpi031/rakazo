import type { KeyboardEvent } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useEventListener } from "./use-event-listener";

type Point = { x: number; y: number };
type Anchor = { content: Point; viewport: Point };
type Pinch = { distance: number; scale: number; content: Point };
type NativeGesture = Event & { scale?: number; clientX?: number; clientY?: number };
const active = { passive: false } as const;

function midpoint(a: Touch, b: Touch): Point {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

function distance(a: Touch, b: Touch) {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

/** Zoom the sheet, not the page. Scroll, sticky headers and hit tests still use real layout. */
export function useSheetZoom<T extends HTMLElement>() {
  const [element, setElement] = useState<T | null>(null);
  const [scale, setScale] = useState(1);
  const viewport = useRef<T>(null);
  const requestedScale = useRef(1);
  const queuedAnchor = useRef<Anchor | undefined>(undefined);
  const touchPinch = useRef<Pinch | undefined>(undefined);
  const gestureScale = useRef<number | undefined>(undefined);
  const attach = useCallback((next: T | null) => {
    viewport.current = next;
    setElement(next);
  }, []);

  function localPoint(client?: Point) {
    if (!element) return { x: 0, y: 0 };
    if (!client) return { x: element.clientWidth / 2, y: element.clientHeight / 2 };
    const rect = element.getBoundingClientRect();
    return {
      x: client.x - rect.left - element.clientLeft,
      y: client.y - rect.top - element.clientTop,
    };
  }
  function contentAt(point: Point) {
    return {
      x: ((element?.scrollLeft ?? 0) + point.x) / scale,
      y: ((element?.scrollTop ?? 0) + point.y) / scale,
    };
  }
  function zoomTo(zoom: number, client?: Point, heldContent?: Point) {
    if (!element || !Number.isFinite(zoom)) return;
    const next = Math.round(Math.min(2.5, Math.max(0.75, zoom)) * 1000) / 1000;
    const local = localPoint(client);
    const content = heldContent ?? contentAt(local);
    if (scale === next && requestedScale.current === next) {
      if (heldContent) element.scrollTo(content.x * next - local.x, content.y * next - local.y);
      return;
    }
    requestedScale.current = next;
    queuedAnchor.current = { content, viewport: local };
    setScale(next);
  }

  useLayoutEffect(() => {
    const anchor = queuedAnchor.current;
    if (!element || !anchor) return;
    queuedAnchor.current = undefined;
    element.scrollTo(
      anchor.content.x * scale - anchor.viewport.x,
      anchor.content.y * scale - anchor.viewport.y,
    );
  }, [element, scale]);

  useEventListener(
    element,
    "wheel",
    (event) => {
      if (!event.ctrlKey || !event.cancelable) return;
      event.preventDefault();
      const pixels =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (element?.clientHeight ?? 500) : 1);
      zoomTo(requestedScale.current * Math.exp(-pixels / 460), {
        x: event.clientX,
        y: event.clientY,
      });
    },
    active,
  );

  function localTouches(event: TouchEvent) {
    return Array.from(event.touches).filter((touch) => element?.contains(touch.target as Node));
  }
  useEventListener(
    element,
    "touchstart",
    (event) => {
      const [a, b, third] = localTouches(event);
      if (!element || !a || !b || third) return;
      if (event.cancelable) event.preventDefault();
      const center = midpoint(a, b);
      touchPinch.current = {
        distance: Math.max(1, distance(a, b)),
        scale: requestedScale.current,
        content: contentAt(localPoint(center)),
      };
      element.dataset.sheetPinching = "";
    },
    active,
  );
  useEventListener(
    element,
    "touchmove",
    (event) => {
      const [a, b, third] = localTouches(event);
      const pinch = touchPinch.current;
      if (!a || !b || third || !pinch) return;
      if (event.cancelable) event.preventDefault();
      zoomTo((pinch.scale * distance(a, b)) / pinch.distance, midpoint(a, b), pinch.content);
    },
    active,
  );
  function finishTouches(event: TouchEvent) {
    const remaining = localTouches(event).length;
    if (remaining < 2) touchPinch.current = undefined;
    if (element && !remaining) delete element.dataset.sheetPinching;
  }
  useEventListener(element, "touchend", finishTouches);
  useEventListener(element, "touchcancel", finishTouches);

  // Safari trackpads may emit native gesture events in place of a Ctrl+wheel.
  useEventListener<EventTarget, "gesturestart">(
    element,
    "gesturestart",
    (event) => {
      if (event.cancelable) event.preventDefault();
      if (!touchPinch.current) gestureScale.current = requestedScale.current;
    },
    active,
  );
  useEventListener<EventTarget, "gesturechange">(
    element,
    "gesturechange",
    (event: NativeGesture) => {
      if (event.cancelable) event.preventDefault();
      if (touchPinch.current || gestureScale.current === undefined || event.scale === undefined)
        return;
      const client =
        event.clientX === undefined || event.clientY === undefined
          ? undefined
          : { x: event.clientX, y: event.clientY };
      zoomTo(gestureScale.current * event.scale, client);
    },
    active,
  );
  useEventListener<EventTarget, "gestureend">(element, "gestureend", () => {
    gestureScale.current = undefined;
  });

  function onKeyDown(event: KeyboardEvent<T>) {
    if (
      !(event.ctrlKey || event.metaKey) ||
      (event.target instanceof Element &&
        event.target.closest("input,textarea,select,[role='combobox'],[contenteditable='true']"))
    )
      return;
    if (!["=", "+", "-", "0"].includes(event.key)) return;
    event.preventDefault();
    zoomTo(event.key === "0" ? 1 : requestedScale.current * (event.key === "-" ? 1 / 1.15 : 1.15));
  }

  return { attach, viewport, element, scale, onKeyDown };
}
