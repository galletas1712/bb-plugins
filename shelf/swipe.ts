import { useCallback, useRef, useState, type PointerEvent } from "react";

/**
 * Row swipes on touch screens, like a mail app: a short swipe right defers
 * to tomorrow, a long one puts the thread on Backlog, and a swipe left
 * marks it Done. The row follows the finger and shows what letting go
 * would do.
 */
export type SwipeAction = "tomorrow" | "backlog" | "done";

/** Travel before a swipe counts. */
const SHORT_PX = 64;
/** A swipe right this far across the row, or at least twice SHORT_PX, is a long one. */
const LONG_FRACTION = 0.55;
/** Movement before deciding between a swipe and a scroll, below the browser's own threshold for starting a scroll. */
const SLOP_PX = 6;

/** What letting go after moving `dx` pixels across a row `width` wide would do. */
export function swipeAction(dx: number, width: number): SwipeAction | null {
  if (dx <= -SHORT_PX) return "done";
  if (dx >= Math.max(2 * SHORT_PX, width * LONG_FRACTION)) return "backlog";
  if (dx >= SHORT_PX) return "tomorrow";
  return null;
}

interface Gesture {
  pointerId: number;
  x: number;
  y: number;
  width: number;
  /** Null until the finger has moved enough to tell a swipe from a scroll. */
  horizontal: boolean | null;
}

/**
 * Touch handlers for a row, the current offset to draw it at, and what
 * letting go would do. A vertical move is left to the browser's scrolling.
 * `consumeClick` reports, once, that the click ending a swipe must not
 * open the thread.
 */
export function useRowSwipe(onSwipe: ((action: SwipeAction) => void) | null) {
  const [offset, setOffset] = useState({ dx: 0, width: 0 });
  const gesture = useRef<Gesture | null>(null);
  const swiped = useRef(false);
  // Pointer events cannot stop a scroll, and without this the browser can
  // still start one partway through a swipe and cancel it. React's touch
  // listeners are passive, hence a native one.
  const ref = useCallback((element: HTMLElement | null) => {
    if (element === null) return;
    const blockScroll = (event: TouchEvent) => {
      if (gesture.current?.horizontal === true) event.preventDefault();
    };
    element.addEventListener("touchmove", blockScroll, { passive: false });
    return () => element.removeEventListener("touchmove", blockScroll);
  }, []);
  const reset = () => {
    gesture.current = null;
    setOffset({ dx: 0, width: 0 });
  };
  const handlers =
    onSwipe === null
      ? {}
      : {
          ref,
          onPointerDown(event: PointerEvent<HTMLElement>) {
            swiped.current = false;
            if (event.pointerType !== "touch") return;
            const { width } = event.currentTarget.getBoundingClientRect();
            gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, width, horizontal: null };
          },
          onPointerMove(event: PointerEvent<HTMLElement>) {
            const current = gesture.current;
            if (current === null || event.pointerId !== current.pointerId) return;
            const dx = event.clientX - current.x;
            const dy = event.clientY - current.y;
            if (current.horizontal === null) {
              if (Math.hypot(dx, dy) < SLOP_PX) return;
              current.horizontal = Math.abs(dx) > Math.abs(dy);
              if (!current.horizontal) {
                gesture.current = null;
                return;
              }
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }
            event.stopPropagation();
            setOffset({ dx, width: current.width });
          },
          onPointerUp(event: PointerEvent<HTMLElement>) {
            const current = gesture.current;
            if (current === null || event.pointerId !== current.pointerId) return;
            if (current.horizontal === true) {
              swiped.current = true;
              const action = swipeAction(event.clientX - current.x, current.width);
              if (action !== null) onSwipe(action);
            }
            reset();
          },
          onPointerCancel: reset,
        };
  return {
    dx: offset.dx,
    pending: swipeAction(offset.dx, offset.width),
    handlers,
    consumeClick() {
      const was = swiped.current;
      swiped.current = false;
      return was;
    },
  };
}
