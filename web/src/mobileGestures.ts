import { useEffect, useRef, type RefObject } from "react";

const HORIZONTAL_SLOP = 8;
const VERTICAL_SLOP = 8;
const DEFAULT_EDGE_WIDTH = 28;
const DISMISS_DURATION_MS = 170;
const SNAP_BACK_DURATION_MS = 200;

/**
 * Returns true if any ancestor between `target` and `boundary` can currently
 * scroll horizontally to the left (`scrollLeft > 0`), so a rightward drag
 * scrolls that container instead of triggering edge-back navigation.
 */
export function hasHorizontalScrollBackParent(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  if (!target || typeof target !== "object") return false;
  const node = target as Node;
  let el: HTMLElement | null = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  while (el && el !== boundary) {
    if (el.scrollWidth > el.clientWidth + 1 && el.scrollLeft > 0) {
      const ox = window.getComputedStyle(el).overflowX;
      if (ox === "auto" || ox === "scroll") {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

function isInsideNestedDialog(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  if (!target || typeof target !== "object") return false;
  const node = target as Node;
  let el: HTMLElement | null = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  while (el && el !== boundary) {
    if (el.getAttribute("role") === "dialog" || el.hasAttribute("data-swipe-ignore")) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

export interface EdgeSwipeBackOptions {
  enabled: boolean;
  onBack: () => void;
  edgeWidth?: number;
}

/**
 * iOS-style left-edge swipe-right gesture for mobile full-screen views.
 * Listens exclusively to touch events so desktop mouse/trackpad behavior is unaffected.
 */
export function useEdgeSwipeBack<T extends HTMLElement>(
  ref: RefObject<T | null>,
  { enabled, onBack, edgeWidth = DEFAULT_EDGE_WIDTH }: EdgeSwipeBackOptions,
): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;

    let tracking: {
      startX: number;
      startY: number;
      startTime: number;
      lastX: number;
      lastTime: number;
      width: number;
      locked: null | "horizontal" | "vertical";
    } | null = null;
    let settleTimer: number | null = null;
    let rafID: number | null = null;
    let pendingOffset = 0;
    let activeListeners = false;

    const cancelFrame = () => {
      if (rafID !== null) {
        window.cancelAnimationFrame(rafID);
        rafID = null;
      }
    };

    const clearStyles = () => {
      cancelFrame();
      el.style.transform = "";
      el.style.transition = "";
      el.style.willChange = "";
    };

    const cancelPendingTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const detachActiveListeners = () => {
      if (!activeListeners) return;
      activeListeners = false;
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };

    const snapBack = () => {
      cancelFrame();
      cancelPendingTimer();
      el.style.transition = `transform ${SNAP_BACK_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
      el.style.transform = "translate3d(0, 0, 0)";
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        clearStyles();
      }, SNAP_BACK_DURATION_MS + 20);
    };

    const scheduleTransform = (offset: number) => {
      pendingOffset = offset;
      if (rafID !== null) return;
      rafID = window.requestAnimationFrame(() => {
        rafID = null;
        el.style.transform = `translate3d(${pendingOffset}px, 0, 0)`;
      });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (t.clientX > edgeWidth) return;
      if (isInsideNestedDialog(e.target, el)) return;
      if (hasHorizontalScrollBackParent(e.target, el)) return;
      cancelFrame();
      cancelPendingTimer();
      const now = Date.now();
      tracking = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: now,
        lastX: t.clientX,
        lastTime: now,
        width: el.clientWidth || window.innerWidth || 390,
        locked: null,
      };
      // Pre-promote layer during the initial touch slop so the first drag frame doesn't stall.
      el.style.willChange = "transform";
      if (!activeListeners) {
        activeListeners = true;
        el.addEventListener("touchmove", onTouchMove, { passive: false });
        el.addEventListener("touchend", onTouchEnd, { passive: true });
        el.addEventListener("touchcancel", onTouchCancel, { passive: true });
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking) return;
      if (e.touches.length !== 1) {
        const wasHorizontal = tracking.locked === "horizontal";
        tracking = null;
        detachActiveListeners();
        if (wasHorizontal) {
          snapBack();
        } else {
          clearStyles();
        }
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - tracking.startX;
      const dy = t.clientY - tracking.startY;
      tracking.lastX = t.clientX;
      tracking.lastTime = Date.now();

      if (tracking.locked === null) {
        if (Math.abs(dx) < HORIZONTAL_SLOP && Math.abs(dy) < VERTICAL_SLOP) return;
        if (dx <= 0 || Math.abs(dy) > Math.abs(dx) * 0.9) {
          tracking.locked = "vertical";
          tracking = null;
          detachActiveListeners();
          clearStyles();
          return;
        }
        tracking.locked = "horizontal";
        el.style.transition = "none";
      }

      if (tracking.locked === "horizontal") {
        e.preventDefault();
        scheduleTransform(Math.max(0, dx));
      }
    };

    const finish = (cancelled: boolean) => {
      detachActiveListeners();
      if (!tracking) return;
      const state = tracking;
      tracking = null;
      if (state.locked !== "horizontal") {
        clearStyles();
        return;
      }

      cancelFrame();
      const dx = Math.max(0, state.lastX - state.startX);
      const elapsed = Math.max(1, state.lastTime - state.startTime);
      const vx = dx / elapsed;
      const shouldCommit = !cancelled && (dx >= Math.min(110, state.width * 0.28) || (dx >= 40 && vx >= 0.45));

      if (!shouldCommit) {
        snapBack();
        return;
      }

      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      cancelPendingTimer();
      el.style.transition = `transform ${DISMISS_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
      el.style.transform = "translate3d(100%, 0, 0)";
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        clearStyles();
        onBackRef.current();
      }, DISMISS_DURATION_MS);
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    return () => {
      detachActiveListeners();
      cancelPendingTimer();
      clearStyles();
      el.removeEventListener("touchstart", onTouchStart);
    };
  }, [ref, enabled, edgeWidth]);
}

export interface SwipeDownDismissOptions {
  enabled: boolean;
  onDismiss: () => void;
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
  backdropRef?: RefObject<HTMLElement | null>;
}

/**
 * Mobile touch gesture for dismissing a lightbox by swiping downward (plus optional
 * horizontal swipe to step through multi-image galleries). Touch-only so desktop is unaffected.
 */
export function useSwipeDownDismiss<O extends HTMLElement, C extends HTMLElement>(
  overlayRef: RefObject<O | null>,
  contentRef: RefObject<C | null>,
  { enabled, onDismiss, onSwipeLeft, onSwipeRight, backdropRef }: SwipeDownDismissOptions,
): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const onSwipeLeftRef = useRef(onSwipeLeft);
  onSwipeLeftRef.current = onSwipeLeft;
  const onSwipeRightRef = useRef(onSwipeRight);
  onSwipeRightRef.current = onSwipeRight;

  useEffect(() => {
    const overlay = overlayRef.current;
    const content = contentRef.current;
    if (!enabled || !overlay || !content) return;

    let tracking: {
      startX: number;
      startY: number;
      startTime: number;
      lastX: number;
      lastY: number;
      lastTime: number;
      locked: null | "down" | "horizontal" | "ignore";
    } | null = null;
    let settleTimer: number | null = null;
    let rafID: number | null = null;
    let pendingY = 0;
    let activeListeners = false;

    const getBackdrop = () => backdropRef?.current ?? null;

    const cancelFrame = () => {
      if (rafID !== null) {
        window.cancelAnimationFrame(rafID);
        rafID = null;
      }
    };

    const clearStyles = () => {
      cancelFrame();
      content.style.transform = "";
      content.style.transition = "";
      content.style.opacity = "";
      content.style.willChange = "";
      const backdrop = getBackdrop();
      if (backdrop) {
        backdrop.style.opacity = "";
        backdrop.style.transition = "";
        backdrop.style.willChange = "";
      }
    };

    const cancelPendingTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const detachActiveListeners = () => {
      if (!activeListeners) return;
      activeListeners = false;
      overlay.removeEventListener("touchmove", onTouchMove);
      overlay.removeEventListener("touchend", onTouchEnd);
      overlay.removeEventListener("touchcancel", onTouchCancel);
    };

    const snapBack = () => {
      cancelFrame();
      cancelPendingTimer();
      content.style.transition = `transform ${SNAP_BACK_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${SNAP_BACK_DURATION_MS}ms ease`;
      content.style.transform = "translate3d(0, 0, 0) scale(1)";
      content.style.opacity = "1";
      const backdrop = getBackdrop();
      if (backdrop) {
        backdrop.style.transition = `opacity ${SNAP_BACK_DURATION_MS}ms ease`;
        backdrop.style.opacity = "1";
      }
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        clearStyles();
      }, SNAP_BACK_DURATION_MS + 20);
    };

    const scheduleDownDrag = (offsetY: number) => {
      pendingY = offsetY;
      if (rafID !== null) return;
      rafID = window.requestAnimationFrame(() => {
        rafID = null;
        const progress = Math.min(1, pendingY / 260);
        const scale = 1 - progress * 0.12;
        content.style.transform = `translate3d(0, ${pendingY}px, 0) scale(${scale.toFixed(3)})`;
        const backdrop = getBackdrop();
        if (backdrop) {
          backdrop.style.opacity = (1 - progress * 0.65).toFixed(3);
        }
      });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a, input, textarea")) return;
      cancelFrame();
      cancelPendingTimer();
      const t = e.touches[0];
      const now = Date.now();
      tracking = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: now,
        lastX: t.clientX,
        lastY: t.clientY,
        lastTime: now,
        locked: null,
      };
      content.style.willChange = "transform";
      const backdrop = getBackdrop();
      if (backdrop) {
        backdrop.style.willChange = "opacity";
      }
      if (!activeListeners) {
        activeListeners = true;
        overlay.addEventListener("touchmove", onTouchMove, { passive: false });
        overlay.addEventListener("touchend", onTouchEnd, { passive: true });
        overlay.addEventListener("touchcancel", onTouchCancel, { passive: true });
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking) return;
      if (e.touches.length !== 1) {
        const wasDown = tracking.locked === "down";
        tracking = null;
        detachActiveListeners();
        if (wasDown) {
          snapBack();
        } else {
          clearStyles();
        }
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - tracking.startX;
      const dy = t.clientY - tracking.startY;
      tracking.lastX = t.clientX;
      tracking.lastY = t.clientY;
      tracking.lastTime = Date.now();

      if (tracking.locked === null) {
        if (Math.abs(dx) < HORIZONTAL_SLOP && Math.abs(dy) < VERTICAL_SLOP) return;
        if (dy > 0 && dy > Math.abs(dx) * 1.1) {
          tracking.locked = "down";
          content.style.transition = "none";
          const backdrop = getBackdrop();
          if (backdrop) {
            backdrop.style.transition = "none";
          }
        } else if (Math.abs(dx) > Math.abs(dy) * 1.1 && (onSwipeLeftRef.current || onSwipeRightRef.current)) {
          tracking.locked = "horizontal";
        } else {
          tracking.locked = "ignore";
          tracking = null;
          detachActiveListeners();
          clearStyles();
          return;
        }
      }

      if (tracking.locked === "down") {
        e.preventDefault();
        scheduleDownDrag(Math.max(0, dy));
      }
    };

    const finish = (cancelled: boolean) => {
      detachActiveListeners();
      if (!tracking) return;
      const state = tracking;
      tracking = null;

      if (state.locked === "horizontal") {
        clearStyles();
        if (cancelled) return;
        const dx = state.lastX - state.startX;
        if (dx <= -56 && onSwipeLeftRef.current) {
          onSwipeLeftRef.current();
        } else if (dx >= 56 && onSwipeRightRef.current) {
          onSwipeRightRef.current();
        }
        return;
      }

      if (state.locked !== "down") {
        clearStyles();
        return;
      }

      cancelFrame();
      const dy = Math.max(0, state.lastY - state.startY);
      const elapsed = Math.max(1, state.lastTime - state.startTime);
      const vy = dy / elapsed;
      const shouldDismiss = !cancelled && (dy >= 90 || (dy >= 36 && vy >= 0.45));

      if (!shouldDismiss) {
        snapBack();
        return;
      }

      cancelPendingTimer();
      content.style.transition = "transform 150ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease";
      content.style.transform = `translate3d(0, ${Math.max(dy + 90, 180)}px, 0) scale(0.84)`;
      content.style.opacity = "0";
      const backdrop = getBackdrop();
      if (backdrop) {
        backdrop.style.transition = "opacity 150ms ease";
        backdrop.style.opacity = "0";
      }
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        clearStyles();
        onDismissRef.current();
      }, 150);
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    overlay.addEventListener("touchstart", onTouchStart, { passive: true });
    return () => {
      detachActiveListeners();
      cancelPendingTimer();
      clearStyles();
      overlay.removeEventListener("touchstart", onTouchStart);
    };
  }, [overlayRef, contentRef, backdropRef, enabled]);
}
