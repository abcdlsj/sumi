import { useCallback, useEffect, useRef, useState } from "react";

const KEY = "sumi.layout";
const RAIL = 56;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 420;
const SIDEBAR_DEFAULT = 260;
export const DETAIL_MIN = 340;
const DETAIL_DEFAULT = 440;
export const THREAD_MIN = 360;
const THREAD_DEFAULT = 400;

export function threadLayout(available: number, saved?: number, expanded = false) {
  const single = available < THREAD_MIN * 2;
  const max = Math.max(THREAD_MIN, available - THREAD_MIN);
  const desired = expanded ? Math.max(680, Math.round(available * 0.62)) : saved ?? THREAD_DEFAULT;
  return { single, max, width: single ? available : clamp(desired, THREAD_MIN, max) };
}
const DETAIL_CAP = 960;
const DETAIL_EXPANDED_CAP = 1120;
const DETAIL_COMPACT_DEFAULT = 360;
export const DETAIL_COMPACT_MAX = 480;
const MAIN_MIN = 440;
export const MAIN_MIN_EXPANDED = 320;

type Saved = { sidebar?: number; detail?: number; thread?: number; compactDetail?: number };

function load(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Saved;
  } catch {
    return {};
  }
}

/** Reads the persisted sidebar width so loading skeletons match the live layout without shifting. */
export function readSavedSidebarWidth(): number {
  return clamp(load().sidebar ?? SIDEBAR_DEFAULT, SIDEBAR_MIN, SIDEBAR_MAX);
}

function save(v: Saved) {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // Storage may be unavailable (private mode); widths then reset per session.
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function useViewportWidth() {
  const [w, setW] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return w;
}

/**
 * Sidebar and detail-pane widths. The detail pane opens at a calm default width so opening it
 * doesn't violently reflow the main conversation; any dragged width is remembered.
 */
export function usePaneWidths(sidebarCollapsed = false, expanded = false) {
  const vw = useViewportWidth();
  const [saved, setSaved] = useState<Saved>(load);
  const sidebar = clamp(saved.sidebar ?? SIDEBAR_DEFAULT, SIDEBAR_MIN, SIDEBAR_MAX);
  const effectiveSidebar = sidebarCollapsed ? 0 : sidebar;
  const thread = threadLayout(vw - RAIL - effectiveSidebar, saved.thread, expanded);
  const detailMax = Math.max(DETAIL_MIN, Math.min(DETAIL_CAP, vw - RAIL - effectiveSidebar - MAIN_MIN));
  const detail = clamp(saved.detail ?? DETAIL_DEFAULT, DETAIL_MIN, detailMax);
  const compactDetailMax = Math.max(DETAIL_MIN, Math.min(DETAIL_COMPACT_MAX, detailMax));
  const compactDetail = clamp(saved.compactDetail ?? DETAIL_COMPACT_DEFAULT, DETAIL_MIN, compactDetailMax);
  const expandedAvail = Math.max(DETAIL_MIN, vw - RAIL - effectiveSidebar - MAIN_MIN_EXPANDED);
  const detailExpanded = clamp(
    Math.round((vw - RAIL - effectiveSidebar) * 0.62),
    Math.min(detailMax, 680),
    Math.min(DETAIL_EXPANDED_CAP, expandedAvail),
  );
  const update = useCallback((patch: Saved) => {
    setSaved((prev) => {
      const next = { ...prev, ...patch };
      save(next);
      return next;
    });
  }, []);
  return {
    vw,
    sidebar,
    detail,
    detailMax,
    thread,
    setThread: (w: number) => update({ thread: clamp(Math.round(w), THREAD_MIN, thread.max) }),
    resetThread: () => update({ thread: undefined }),
    compactDetail,
    compactDetailMax,
    detailExpanded,
    setSidebar: (w: number) => update({ sidebar: clamp(Math.round(w), SIDEBAR_MIN, SIDEBAR_MAX) }),
    setDetail: (w: number) => update({ detail: clamp(Math.round(w), DETAIL_MIN, detailMax) }),
    setCompactDetail: (w: number) => update({ compactDetail: clamp(Math.round(w), DETAIL_MIN, compactDetailMax) }),
    resetSidebar: () => update({ sidebar: undefined }),
    resetDetail: () => update({ detail: undefined }),
    resetCompactDetail: () => update({ compactDetail: undefined }),
  };
}

/** Vertical drag handle; `edge` is the side of the pane it sits on. Double-click resets. */
export function ResizeHandle({
  label,
  edge,
  value,
  min,
  max,
  onResize,
  onReset,
}: {
  label: string;
  edge: "left" | "right";
  value: number;
  min: number;
  max: number;
  onResize: (w: number) => void;
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const start = useRef<{ x: number; w: number } | null>(null);
  const sign = edge === "right" ? 1 : -1;

  const endDrag = useCallback(() => {
    if (!start.current) return;
    start.current = null;
    setDragging(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  useEffect(() => endDrag, [endDrag]);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-dragging={dragging}
      className="resize-handle"
      style={edge === "right" ? { right: -5 } : { left: -5 }}
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: value };
        setDragging(true);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        onResize(start.current.w + sign * (e.clientX - start.current.x));
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onResize(value - 16 * sign);
        if (e.key === "ArrowRight") onResize(value + 16 * sign);
      }}
    />
  );
}
