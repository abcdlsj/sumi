import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Code2, GitBranch, Maximize2, X, ZoomIn, ZoomOut } from "lucide-react";
import spaceGroteskLatin from "@fontsource-variable/space-grotesk/files/space-grotesk-latin-wght-normal.woff2?url";
import spaceGroteskLatinExt from "@fontsource-variable/space-grotesk/files/space-grotesk-latin-ext-wght-normal.woff2?url";
import { isTopLayer, pushLayer, releaseLayer } from "../layers";

function useThemeSignature(): { dark: boolean; accent: string } {
  const read = () => ({
    dark: typeof document !== "undefined" && document.documentElement.classList.contains("dark"),
    accent: typeof document !== "undefined" ? (document.documentElement.dataset.accent ?? "flame") : "flame",
  });
  const [sig, setSig] = useState(read);
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const sync = () => {
      const next = read();
      setSig((prev) => (prev.dark === next.dark && prev.accent === next.accent ? prev : next));
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ["class", "data-accent"] });
    return () => obs.disconnect();
  }, []);
  return sig;
}

function readCssToken(name: string, fallback: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const val = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

const DIAGRAM_FONT = '"Space Grotesk Variable", Arial, "PingFang SC", sans-serif';
const CHART_SLOTS = 8;

async function fontFaceRule(url: string, unicodeRange: string): Promise<string> {
  const buf = await (await fetch(url)).arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `@font-face{font-family:"Space Grotesk Variable";font-style:normal;font-weight:300 700;font-display:block;src:url(data:font/woff2;base64,${btoa(bin)}) format("woff2");unicode-range:${unicodeRange};}`;
}

let diagramFontCss: Promise<string> | null = null;

/**
 * The sandboxed iframe can't reach app fonts, but Mermaid measures labels with Space Grotesk in
 * the main document. Inline the same faces as data URLs so rendered text matches its measured box.
 */
function loadDiagramFontCss(): Promise<string> {
  diagramFontCss ??= Promise.all([
    fontFaceRule(spaceGroteskLatin, "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"),
    fontFaceRule(spaceGroteskLatinExt, "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF"),
  ])
    .then((rules) => rules.join(""))
    .catch(() => {
      diagramFontCss = null;
      return "";
    });
  return diagramFontCss;
}

function parseHex(hex: string): [number, number, number] | null {
  const m = hex.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Mixes `hex` over an opaque `bgHex` at `amount` (0..1); returns `hex` if either isn't #rrggbb. */
export function mixHex(hex: string, bgHex: string, amount: number): string {
  const a = parseHex(hex);
  const b = parseHex(bgHex);
  if (!a || !b) return hex;
  const out = a.map((c, i) => Math.round(c * amount + b[i] * (1 - amount)));
  return `#${out.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

function luminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Picks whichever of `light` / `dark` text reads better on a solid `fill`. */
export function textOn(fill: string, light: string, dark: string): string {
  const l = luminance(fill);
  const vsLight = (luminance(light) + 0.05) / (l + 0.05);
  const vsDark = (l + 0.05) / (luminance(dark) + 0.05);
  return vsLight >= vsDark ? light : dark;
}

export interface DiagramSize {
  w: number;
  h: number;
}

/** Reads the intrinsic diagram size from the SVG viewBox (falling back to width/height attributes). */
export function parseSvgSize(svgMarkup: string): DiagramSize {
  const vb = svgMarkup.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (vb) {
    const parts = vb[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) return { w: parts[2], h: parts[3] };
  }
  const num = (re: RegExp) => {
    const m = svgMarkup.match(re);
    const v = m ? Number.parseFloat(m[1]) : Number.NaN;
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const w = num(/max-width:\s*([\d.]+)px/i) ?? num(/<svg[^>]*\bwidth=["']([\d.]+)(?:px)?["']/i) ?? 600;
  const h = num(/<svg[^>]*\bheight=["']([\d.]+)(?:px)?["']/i) ?? 300;
  return { w, h };
}

const PAD = 16;
const MIN_SCALE = 0.1;
const MAX_SCALE = 4;
const ZOOM_STEP = 1.25;
const INLINE_MIN_HEIGHT = 120;
const INLINE_MAX_HEIGHT = 560;

interface View {
  scale: number;
  x: number;
  y: number;
  fitted: boolean;
}

const clampNum = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Scale that shows the whole diagram inside a viewport, never upscaling past `maxFit`. */
export function fitScale(natural: DiagramSize, vw: number, vh: number, maxFit: number): number {
  const sx = (vw - PAD * 2) / natural.w;
  const sy = vh > 0 ? (vh - PAD * 2) / natural.h : Number.POSITIVE_INFINITY;
  return clampNum(Math.min(maxFit, sx, sy), MIN_SCALE, MAX_SCALE);
}

/** Centers an axis that fits, otherwise keeps the content edge within PAD of the viewport edge. */
function clampAxis(pos: number, content: number, viewport: number): number {
  if (content + PAD * 2 <= viewport) return (viewport - content) / 2;
  return clampNum(pos, viewport - content - PAD, PAD);
}

export function clampView(v: View, natural: DiagramSize, vw: number, vh: number): View {
  return {
    ...v,
    x: clampAxis(v.x, natural.w * v.scale, vw),
    y: clampAxis(v.y, natural.h * v.scale, vh),
  };
}

/** Zooms by `factor` keeping the viewport point (px, py) fixed under the cursor. */
export function zoomViewAt(v: View, factor: number, px: number, py: number, natural: DiagramSize, vw: number, vh: number): View {
  const scale = clampNum(v.scale * factor, MIN_SCALE, MAX_SCALE);
  const k = scale / v.scale;
  return clampView({ scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k, fitted: false }, natural, vw, vh);
}

interface GestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

/**
 * Pan/zoom state for a diagram viewport. Wheel + ⌘/Ctrl (and trackpad pinch, which browsers
 * report as ctrl+wheel or Safari gesture events) zooms around the cursor; dragging pans.
 */
function usePanZoom(natural: DiagramSize, opts: { maxFit: number; wheelPan: boolean; touch: boolean; height?: (vw: number) => number }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ scale: 1, x: PAD, y: PAD, fitted: true });
  const [dragging, setDragging] = useState(false);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  const { maxFit, wheelPan, touch } = opts;

  useEffect(() => {
    if (!el) return;
    const measure = () => setSize((prev) => (prev.w === el.clientWidth && prev.h === el.clientHeight ? prev : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);

  // Refit while untouched; otherwise keep the user's zoom but pull the diagram back into view.
  useEffect(() => {
    if (size.w <= 0 || size.h <= 0) return;
    setView((v) => {
      if (v.fitted) {
        const scale = fitScale(natural, size.w, size.h, maxFit);
        return clampView({ scale, x: 0, y: 0, fitted: true }, natural, size.w, size.h);
      }
      return clampView(v, natural, size.w, size.h);
    });
  }, [size, natural, maxFit]);

  const zoomAt = useCallback((factor: number, px?: number, py?: number) => {
    const { w, h } = sizeRef.current;
    if (w <= 0) return;
    setView((v) => zoomViewAt(v, factor, px ?? w / 2, py ?? h / 2, naturalRef.current, w, h));
  }, []);

  const panBy = useCallback((dx: number, dy: number) => {
    const { w, h } = sizeRef.current;
    setView((v) => clampView({ ...v, x: v.x + dx, y: v.y + dy, fitted: false }, naturalRef.current, w, h));
  }, []);

  const fit = useCallback(() => {
    const { w, h } = sizeRef.current;
    if (w <= 0) return;
    const n = naturalRef.current;
    setView(clampView({ scale: fitScale(n, w, h, maxFit), x: 0, y: 0, fitted: true }, n, w, h));
  }, [maxFit]);

  useEffect(() => {
    if (!el) return;
    const local = (cx: number, cy: number) => {
      const r = el.getBoundingClientRect();
      return [cx - r.left, cy - r.top] as const;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 16 : 1;
        const [px, py] = local(e.clientX, e.clientY);
        zoomAt(Math.exp(-clampNum(e.deltaY * unit, -50, 50) * 0.004), px, py);
      } else if (wheelPan) {
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 16 : 1;
        if (e.shiftKey && e.deltaX === 0) panBy(-e.deltaY * unit, 0);
        else panBy(-e.deltaX * unit, -e.deltaY * unit);
      }
    };
    let lastGestureScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      lastGestureScale = 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as GestureEvent;
      const [px, py] = local(g.clientX, g.clientY);
      zoomAt(g.scale / lastGestureScale, px, py);
      lastGestureScale = g.scale;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  }, [el, wheelPan, zoomAt, panBy]);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.pointerType === "touch" && !touch) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const pts = [...pointers.current.entries()];
    if (pts.length >= 2) {
      const other = pts.find(([id]) => id !== e.pointerId)?.[1];
      if (other) {
        const before = Math.hypot(prev.x - other.x, prev.y - other.y);
        const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        const r = e.currentTarget.getBoundingClientRect();
        if (before > 0) zoomAt(after / before, (e.clientX + other.x) / 2 - r.left, (e.clientY + other.y) / 2 - r.top);
      }
    } else {
      panBy(e.clientX - prev.x, e.clientY - prev.y);
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 0) setDragging(false);
  };

  const contentW = natural.w * view.scale;
  const contentH = natural.h * view.scale;
  const canPan = size.w > 0 && (contentW + PAD * 2 > size.w || contentH + PAD * 2 > size.h);

  return {
    ref: setEl,
    size,
    view,
    dragging,
    canPan,
    zoomIn: () => zoomAt(ZOOM_STEP),
    zoomOut: () => zoomAt(1 / ZOOM_STEP),
    fit,
    handlers: { onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd },
  };
}

type PanZoom = ReturnType<typeof usePanZoom>;

const toolBtn =
  "h-6 min-w-6 px-1 rounded-chip text-caption text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center gap-1 transition-colors disabled:opacity-40 disabled:pointer-events-none";

function ZoomControls({ pz, children }: { pz: PanZoom; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-0.5">
      <button type="button" aria-label="Zoom out diagram" title="Zoom out (⌘/Ctrl + scroll)" onClick={pz.zoomOut} disabled={pz.view.scale <= MIN_SCALE} className={toolBtn}>
        <ZoomOut className="size-3.5" />
      </button>
      <span className="tabular font-mono text-label text-fg-4 w-10 text-center">{Math.round(pz.view.scale * 100)}%</span>
      <button type="button" aria-label="Zoom in diagram" title="Zoom in (⌘/Ctrl + scroll)" onClick={pz.zoomIn} disabled={pz.view.scale >= MAX_SCALE} className={toolBtn}>
        <ZoomIn className="size-3.5" />
      </button>
      <button type="button" aria-label="Fit diagram" title="Fit to view" onClick={pz.fit} disabled={pz.view.fitted} className={`${toolBtn} px-1.5`}>
        Fit
      </button>
      {children}
    </div>
  );
}

function DiagramViewport({ pz, natural, srcDoc, height, className = "" }: { pz: PanZoom; natural: DiagramSize; srcDoc: string; height?: number; className?: string }) {
  const { view } = pz;
  return (
    <div
      ref={pz.ref}
      {...pz.handlers}
      data-testid="mermaid-viewport"
      style={height ? { height } : undefined}
      className={`relative overflow-hidden select-none bg-card ${pz.canPan ? (pz.dragging ? "cursor-grabbing" : "cursor-grab") : ""} ${className}`}
    >
      {pz.size.w > 0 && (
        <iframe
          title="Mermaid diagram"
          sandbox=""
          srcDoc={srcDoc}
          tabIndex={-1}
          style={{
            width: natural.w * view.scale,
            height: natural.h * view.scale,
            transform: `translate3d(${view.x}px, ${view.y}px, 0)`,
          }}
          className="absolute left-0 top-0 origin-top-left border-0 block bg-card pointer-events-none"
        />
      )}
    </div>
  );
}

function MermaidOverlay({ natural, srcDoc, onClose }: { natural: DiagramSize; srcDoc: string; onClose: () => void }) {
  const pz = usePanZoom(natural, { maxFit: 2, wheelPan: true, touch: true });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const token = pushLayer(() => onCloseRef.current());
    const onKey = (e: KeyboardEvent) => {
      if (!isTopLayer(token)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
      } else if ((e.key === "=" || e.key === "+") && !e.metaKey && !e.ctrlKey) {
        pz.zoomIn();
      } else if (e.key === "-" && !e.metaKey && !e.ctrlKey) {
        pz.zoomOut();
      } else if (e.key === "0" && !e.metaKey && !e.ctrlKey) {
        pz.fit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      releaseLayer(token);
    };
  }, [pz.zoomIn, pz.zoomOut, pz.fit]);

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Mermaid diagram" className="fixed inset-0 z-50 flex p-3 sm:p-6 animate-fade-in">
      <div className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div className="relative w-full h-full flex flex-col bg-panel border border-line rounded-dialog shadow-lg overflow-hidden animate-pop-in">
        <div className="h-12 px-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-1.5 text-callout text-fg-2 min-w-0">
            <GitBranch className="size-4 text-fg-4" />
            <span className="font-mono">mermaid</span>
            <span className="hidden sm:inline text-caption text-fg-4 ml-2">Drag to pan · ⌘/Ctrl + scroll or pinch to zoom</span>
          </div>
          <div className="flex items-center gap-1">
            <ZoomControls pz={pz} />
            <button type="button" aria-label="Close diagram" title="Close" onClick={onClose} className="ml-1 size-8 rounded-chip text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center">
              <X className="size-4" />
            </button>
          </div>
        </div>
        <DiagramViewport pz={pz} natural={natural} srcDoc={srcDoc} className="flex-1 touch-none" />
      </div>
    </div>,
    document.body,
  );
}

/** Renders Mermaid source inside an empty-sandbox iframe so untrusted SVG never enters the main DOM. */
export function MermaidBlock({ code, copyBtn }: { code: string; copyBtn: ReactNode }) {
  const { dark, accent } = useThemeSignature();
  const [mode, setMode] = useState<"diagram" | "code">("diagram");
  const [rendered, setRendered] = useState<{ svg: string; fontCss: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const svg = rendered?.svg ?? null;

  const cardBg = readCssToken("--card", dark ? "#252523" : "#ffffff");
  const groupBorder = readCssToken("--line", dark ? "rgba(250, 250, 245, 0.1)" : "rgba(23, 21, 21, 0.12)");
  const timelineLine = readCssToken("--text-3", dark ? "rgba(230, 230, 226, 0.64)" : "rgba(23, 21, 21, 0.62)");
  const groupLabel = readCssToken("--text-2", dark ? "rgba(230, 230, 226, 0.84)" : "rgba(23, 21, 21, 0.8)");

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    setFailed(false);
    setRendered(null);
    const subtle = readCssToken("--subtle", dark ? "#262624" : "#f5f4f1");
    const panel = readCssToken("--panel", dark ? "#1d1d1b" : "#ffffff");
    const hover = readCssToken("--hover", dark ? "#2e2e2b" : "#eeede9");
    const line = readCssToken("--line", dark ? "rgba(250, 250, 245, 0.1)" : "rgba(23, 21, 21, 0.12)");
    const lineStrong = readCssToken("--line-strong", dark ? "rgba(250, 250, 245, 0.3)" : "rgba(23, 21, 21, 0.36)");
    const text = readCssToken("--text", dark ? "#e6e6e2" : "#171515");
    const text3 = readCssToken("--text-3", dark ? "rgba(230, 230, 226, 0.64)" : "rgba(23, 21, 21, 0.62)");
    const accentColor = readCssToken("--accent", dark ? "#ff7a45" : "#f0602f");
    const accentSoft = readCssToken("--accent-soft", dark ? "rgba(255, 122, 69, 0.16)" : "#fde8df");
    // Nodes sit one step above the card and groups one step below it, so nesting reads without heavy borders.
    const nodeFill = dark ? hover : cardBg;
    const groupFill = dark ? panel : subtle;
    const ink = readCssToken("--sticker-ink", "#171515");
    const white = readCssToken("--accent-fg", "#ffffff");
    const danger = readCssToken("--danger", dark ? "#ff6b6b" : "#d93636");
    const dangerSoft = readCssToken("--danger-soft", dark ? "rgba(255, 107, 107, 0.14)" : "#fdeaea");
    const link = readCssToken("--link", dark ? "#8fb4f5" : "#2257b5");
    const hues = Array.from({ length: CHART_SLOTS }, (_, i) => readCssToken(`--chart-${i + 1}`, "#2a78d6"));
    const tints = hues.map((h) => mixHex(h, cardBg, dark ? 0.3 : 0.18));
    // Sectioned diagrams (mindmap, timeline, journey) fill with soft tints and draw lines in the full hue;
    // pie, xychart and git branches use the full hue. Mermaid allows 12 section slots, so slots repeat past 8.
    const palette: Record<string, string> = {};
    for (let i = 0; i < 12; i++) {
      const h = hues[i % CHART_SLOTS];
      // Mindmap and timeline offset sections by one: slot 0 is the root / first period, drawn neutral.
      const sec = i === 0 ? (dark ? hover : subtle) : tints[(i - 1) % CHART_SLOTS];
      palette[`cScale${i}`] = sec;
      palette[`cScalePeer${i}`] = i === 0 ? lineStrong : hues[(i - 1) % CHART_SLOTS];
      palette[`cScaleInv${i}`] = i === 0 ? text3 : hues[(i - 1) % CHART_SLOTS];
      palette[`cScaleLabel${i}`] = text;
      palette[`fillType${i}`] = tints[i % CHART_SLOTS];
      if (i < CHART_SLOTS) {
        palette[`pie${i + 1}`] = h;
        palette[`git${i}`] = h;
        palette[`gitBranchLabel${i}`] = textOn(h, white, ink);
        palette[`gitInv${i}`] = cardBg;
        palette[`actor${i}`] = h;
      }
    }
    void import("mermaid")
      .then(async (mod) => {
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            darkMode: dark,
            background: cardBg,
            primaryColor: nodeFill,
            primaryBorderColor: lineStrong,
            mainBkg: nodeFill,
            nodeBorder: lineStrong,
            primaryTextColor: text,
            secondaryColor: accentSoft,
            secondaryBorderColor: accentColor,
            secondaryTextColor: text,
            tertiaryColor: groupFill,
            tertiaryBorderColor: line,
            tertiaryTextColor: text,
            lineColor: text3,
            textColor: text,
            clusterBkg: groupFill,
            clusterBorder: line,
            edgeLabelBackground: cardBg,
            noteBkgColor: accentSoft,
            noteBorderColor: line,
            noteTextColor: text,
            actorBkg: nodeFill,
            actorBorder: lineStrong,
            actorLineColor: line,
            signalColor: text3,
            labelBoxBkgColor: nodeFill,
            // ER/class attribute rows: Mermaid darkens the node fill by default, which goes near-black in dark mode.
            attributeBackgroundColorOdd: nodeFill,
            attributeBackgroundColorEven: dark ? cardBg : subtle,
            rowOdd: nodeFill,
            rowEven: dark ? cardBg : subtle,
            labelBoxBorderColor: lineStrong,
            // Mermaid 12 strokes nodes with a primary-to-secondary (accent) gradient and adds a drop shadow by default.
            useGradient: false,
            dropShadow: "none",
            nodeShadow: false,
            ...palette,
            pieStrokeColor: cardBg,
            pieStrokeWidth: "2px",
            pieOuterStrokeColor: line,
            pieOuterStrokeWidth: "1px",
            pieSectionTextColor: ink,
            pieTitleTextColor: text,
            pieLegendTextColor: text,
            pieOpacity: "1",
            commitLabelColor: text,
            commitLabelBackground: subtle,
            tagLabelColor: text,
            tagLabelBackground: accentSoft,
            tagLabelBorder: accentColor,
            faceColor: subtle,
            gridColor: line,
            sectionBkgColor: groupFill,
            altSectionBkgColor: cardBg,
            sectionBkgColor2: groupFill,
            taskBkgColor: accentSoft,
            taskBorderColor: accentColor,
            taskTextColor: text,
            taskTextLightColor: text,
            taskTextDarkColor: text,
            taskTextOutsideColor: text,
            taskTextClickableColor: link,
            activeTaskBkgColor: nodeFill,
            activeTaskBorderColor: accentColor,
            doneTaskBkgColor: hover,
            doneTaskBorderColor: lineStrong,
            critBkgColor: dangerSoft,
            critBorderColor: danger,
            todayLineColor: accentColor,
            xyChart: {
              backgroundColor: cardBg,
              titleColor: text,
              xAxisLabelColor: text3,
              xAxisTitleColor: text3,
              xAxisTickColor: lineStrong,
              xAxisLineColor: lineStrong,
              yAxisLabelColor: text3,
              yAxisTitleColor: text3,
              yAxisTickColor: lineStrong,
              yAxisLineColor: lineStrong,
              plotColorPalette: hues.join(","),
            },
            fontFamily: DIAGRAM_FONT,
            fontSize: "13px",
          },
          fontFamily: DIAGRAM_FONT,
          // Short dates keep gantt ticks from colliding; a diagram's own `axisFormat` still wins.
          gantt: { axisFormat: "%m-%d" },
        });
        const [fontCss] = await Promise.all([loadDiagramFontCss(), document.fonts?.load(`13px ${DIAGRAM_FONT}`).catch(() => undefined)]);
        const id = `sumi-mmd-${Math.random().toString(36).slice(2, 10)}`;
        const out = await mermaid.render(id, code.trim());
        if (!cancelled) setRendered({ svg: out.svg, fontCss });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [code, dark, accent, cardBg]);

  const natural = useMemo(() => (svg ? parseSvgSize(svg) : { w: 600, h: 300 }), [svg]);
  const pz = usePanZoom(natural, { maxFit: 1, wheelPan: false, touch: false });

  // The block height follows the fit-to-width size so wide diagrams don't leave a tall empty frame.
  const inlineHeight = useMemo(() => {
    const vw = pz.size.w;
    const s = vw > 0 ? Math.min(1, (vw - PAD * 2) / natural.w) : 1;
    return Math.round(clampNum(natural.h * s + PAD * 2, INLINE_MIN_HEIGHT, INLINE_MAX_HEIGHT));
  }, [pz.size.w, natural]);

  // The iframe is resized (not CSS-transformed) on zoom, so the SVG fills it and stays crisp.
  const srcDoc = useMemo(() => {
    if (!rendered) return "";
    const hueVars = Array.from({ length: CHART_SLOTS }, (_, i) => readCssToken(`--chart-${i + 1}`, "#2a78d6"));
    // Mindmap edges take the (soft) section fill by default; draw them in the full hue instead.
    const edgeCss = Array.from({ length: 11 }, (_, i) => `.section-edge-${i}{stroke:${hueVars[i % CHART_SLOTS]}!important;}`).join("");
    const css = [
      rendered.fontCss,
      `html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${cardBg};}`,
      "svg{display:block;width:100%!important;height:100%!important;max-width:none!important;}",
      ".node rect,.node polygon,.node path,.node circle,.cluster rect,rect.actor,.note{stroke-width:1px!important;filter:none!important;}",
      ".node rect{rx:6px;ry:6px;}",
      `.cluster rect{rx:8px;ry:8px;stroke:${groupBorder}!important;}`,
      `.cluster-label,.cluster .nodeLabel{color:${groupLabel}!important;fill:${groupLabel}!important;}`,
      edgeCss,
      // Timeline draws its axis and period guides in full-strength text color.
      `.lineWrapper line{stroke:${timelineLine}!important;}`,
      // Gantt grid ticks inherit currentColor (black inside the iframe); draw them as hairlines.
      `.grid .tick line{stroke:${groupBorder}!important;}.grid path.domain{stroke:none!important;}`,
    ].join("");
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;"><style>${css}</style></head><body>${rendered.svg}</body></html>`;
    // dark is a dependency so the chart hues re-read after a theme switch.
  }, [rendered, cardBg, groupBorder, groupLabel, timelineLine, dark]);

  const showDiagram = mode === "diagram" && !failed;

  return (
    <div className="my-2 rounded-container border border-line bg-card overflow-hidden">
      <div className="h-8 px-2.5 border-b border-line bg-subtle/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-caption font-mono text-fg-3 min-w-0">
          <GitBranch className="size-3.5 text-fg-4" />
          <span>mermaid</span>
        </div>
        <div className="flex items-center gap-1">
          {showDiagram && svg && (
            <ZoomControls pz={pz}>
              <button type="button" aria-label="Expand diagram" title="Expand" onClick={() => setExpanded(true)} className={toolBtn}>
                <Maximize2 className="size-3.5" />
              </button>
            </ZoomControls>
          )}
          <div className="p-0.5 rounded-chip bg-subtle border border-line inline-flex items-center">
            <button
              type="button"
              onClick={() => setMode("diagram")}
              disabled={failed}
              className={`h-5 px-1.5 rounded-[4px] text-label font-medium transition-colors disabled:opacity-40 ${
                showDiagram ? "bg-card text-fg" : "text-fg-3 hover:text-fg"
              }`}
            >
              Diagram
            </button>
            <button
              type="button"
              onClick={() => setMode("code")}
              className={`h-5 px-1.5 rounded-[4px] text-label font-medium inline-flex items-center gap-1 transition-colors ${
                !showDiagram ? "bg-card text-fg" : "text-fg-3 hover:text-fg"
              }`}
            >
              <Code2 className="size-3" />
              Code
            </button>
          </div>
          {copyBtn}
        </div>
      </div>
      {showDiagram ? (
        svg ? (
          <DiagramViewport pz={pz} natural={natural} srcDoc={srcDoc} height={inlineHeight} />
        ) : (
          <div className="px-3.5 py-4 text-footnote text-fg-3 font-mono">Rendering diagram…</div>
        )
      ) : (
        <pre className="!my-0 !border-0 !rounded-none !bg-transparent p-3 text-footnote leading-[var(--code-line-height)] font-mono overflow-x-auto">
          <code>{code}</code>
        </pre>
      )}
      {expanded && svg && <MermaidOverlay natural={natural} srcDoc={srcDoc} onClose={() => setExpanded(false)} />}
    </div>
  );
}
