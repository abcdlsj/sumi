import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const TIP_ATTR = "data-sumi-tip";
const COLD_DELAY_MS = 280;
const WARM_DELAY_MS = 70;
const WARM_WINDOW_MS = 350;
const VIEWPORT_PAD = 10;
const GAP = 8;

type ActiveTip = {
  el: HTMLElement;
  text: string;
};

const SHORTCUT_RE = /^(.+?)\s+\(([^()]{1,18})\)$/;
const SHORTCUT_KEY_RE = /^(?:[⌘⌃⌥⇧]|Ctrl|Alt|Shift|Enter|Esc|Tab|Space|[A-Z0-9])/;

function splitShortcut(text: string): { label: string; shortcut: string | null } {
  if (text.length > 56 || text.includes("\n")) return { label: text, shortcut: null };
  const m = text.match(SHORTCUT_RE);
  if (!m) return { label: text, shortcut: null };
  const candidate = m[2].trim();
  if (!SHORTCUT_KEY_RE.test(candidate)) return { label: text, shortcut: null };
  return { label: m[1].trim(), shortcut: candidate };
}

function findTipElement(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  let cur: Element | null = node;
  while (cur) {
    if (cur instanceof HTMLElement) {
      const tip = cur.getAttribute("title") || cur.getAttribute(TIP_ATTR);
      if (tip && tip.trim()) return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function stashTitle(el: HTMLElement): string {
  const native = el.getAttribute("title");
  if (native !== null) {
    el.setAttribute(TIP_ATTR, native);
    el.removeAttribute("title");
    return native;
  }
  return el.getAttribute(TIP_ATTR) ?? "";
}

function restoreTitle(el: HTMLElement | null) {
  if (!el) return;
  const stashed = el.getAttribute(TIP_ATTR);
  if (stashed !== null) {
    if (el.getAttribute("title") === null) {
      el.setAttribute("title", stashed);
    }
    el.removeAttribute(TIP_ATTR);
  }
}

/**
 * Global Sumi-styled tooltip layer.
 * Intercepts mouse hover over any element with a native `title` attribute, temporarily suppresses
 * the OS browser tooltip, and renders a unified Sumi card tooltip instead.
 */
export function TooltipHost() {
  const [tip, setTip] = useState<ActiveTip | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({ left: -9999, top: -9999, ready: false });
  const tipRef = useRef<HTMLDivElement | null>(null);
  const hoveredElRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastShownAtRef = useRef<number>(0);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const dismiss = (markHidden = true) => {
      clearTimer();
      restoreTitle(hoveredElRef.current);
      hoveredElRef.current = null;
      setTip((prev) => {
        if (prev && markHidden) lastShownAtRef.current = Date.now();
        return null;
      });
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const target = findTipElement(e.target);
      if (!target) {
        if (hoveredElRef.current) dismiss();
        return;
      }
      if (target === hoveredElRef.current) return;

      clearTimer();
      restoreTitle(hoveredElRef.current);
      hoveredElRef.current = target;

      const text = stashTitle(target).trim();
      if (!text) {
        restoreTitle(target);
        hoveredElRef.current = null;
        return;
      }

      const warm = Date.now() - lastShownAtRef.current < WARM_WINDOW_MS;
      const delay = warm ? WARM_DELAY_MS : COLD_DELAY_MS;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (hoveredElRef.current !== target || !target.isConnected) return;
        lastShownAtRef.current = Date.now();
        setPos({ left: -9999, top: -9999, ready: false });
        setTip({ el: target, text });
      }, delay);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!hoveredElRef.current) return;
      const related = e.relatedTarget;
      if (related instanceof Node && hoveredElRef.current.contains(related)) return;
      dismiss();
    };

    const onImmediateDismiss = () => {
      if (hoveredElRef.current || timerRef.current !== null) {
        dismiss(false);
      }
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onImmediateDismiss, true);
    document.addEventListener("scroll", onImmediateDismiss, true);
    document.addEventListener("keydown", onImmediateDismiss, true);
    window.addEventListener("blur", onImmediateDismiss);

    return () => {
      clearTimer();
      restoreTitle(hoveredElRef.current);
      hoveredElRef.current = null;
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onImmediateDismiss, true);
      document.removeEventListener("scroll", onImmediateDismiss, true);
      document.removeEventListener("keydown", onImmediateDismiss, true);
      window.removeEventListener("blur", onImmediateDismiss);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !tipRef.current || !tip.el.isConnected) return;
    const anchor = tip.el.getBoundingClientRect();
    const box = tipRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const preferRight =
      anchor.width >= 150 &&
      anchor.left < 320 &&
      anchor.right + GAP + box.width + VIEWPORT_PAD <= vw;

    let left: number;
    let top: number;

    if (preferRight) {
      left = anchor.right + GAP;
      top = anchor.top + Math.min(0, (anchor.height - box.height) / 2);
    } else {
      left = anchor.left + (anchor.width - box.width) / 2;
      const belowTop = anchor.bottom + GAP;
      const aboveTop = anchor.top - box.height - GAP;
      top = belowTop + box.height + VIEWPORT_PAD <= vh ? belowTop : aboveTop;
    }

    left = Math.max(VIEWPORT_PAD, Math.min(left, vw - box.width - VIEWPORT_PAD));
    top = Math.max(VIEWPORT_PAD, Math.min(top, vh - box.height - VIEWPORT_PAD));

    setPos({ left, top, ready: true });
  }, [tip]);

  if (!tip) return null;

  const isLong = tip.text.length > 48 || tip.text.includes("\n");
  const { label, shortcut } = splitShortcut(tip.text);

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      style={{
        left: `${Math.round(pos.left)}px`,
        top: `${Math.round(pos.top)}px`,
        opacity: pos.ready ? 1 : 0,
      }}
      className={`fixed z-[120] pointer-events-none select-none bg-card border border-line-strong rounded-chip shadow-md transition-opacity duration-100 ${
        isLong
          ? "px-3 py-2 max-w-[300px] text-caption text-fg-2 leading-relaxed whitespace-pre-wrap break-words"
          : "px-2.5 py-1 max-w-[300px] text-caption text-fg leading-snug whitespace-nowrap"
      }`}
    >
      <span>{label}</span>
      {shortcut && (
        <kbd className="ml-1.5 font-mono text-label text-fg-3 bg-subtle border border-line rounded px-1 py-0.5">
          {shortcut}
        </kbd>
      )}
    </div>,
    document.body,
  );
}
