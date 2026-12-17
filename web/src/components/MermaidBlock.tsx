import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Code2, GitBranch, Maximize2, X, ZoomIn, ZoomOut } from "lucide-react";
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
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const cardBg = readCssToken("--card", dark ? "#252523" : "#ffffff");
  const groupBorder = readCssToken("--line", dark ? "rgba(250, 250, 245, 0.1)" : "rgba(23, 21, 21, 0.12)");
  const groupLabel = readCssToken("--text-2", dark ? "rgba(230, 230, 226, 0.84)" : "rgba(23, 21, 21, 0.8)");

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    setFailed(false);
    setSvg(null);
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
            labelBoxBorderColor: lineStrong,
            // Mermaid 12 strokes nodes with a primary-to-secondary (accent) gradient and adds a drop shadow by default.
            useGradient: false,
            dropShadow: "none",
            nodeShadow: false,
            fontFamily: '"Space Grotesk Variable", Arial, "PingFang SC", sans-serif',
            fontSize: "13px",
          },
          fontFamily: '"Space Grotesk Variable", Arial, "PingFang SC", sans-serif',
        });
        const id = `sumi-mmd-${Math.random().toString(36).slice(2, 10)}`;
        const rendered = await mermaid.render(id, code.trim());
        if (!cancelled) setSvg(rendered.svg);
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
    if (!svg) return "";
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${cardBg};}svg{display:block;width:100%!important;height:100%!important;max-width:none!important;}.node rect,.node polygon,.node path,.node circle,.cluster rect,rect.actor,.note{stroke-width:1px!important;filter:none!important;}.node rect{rx:6px;ry:6px;}.cluster rect{rx:8px;ry:8px;stroke:${groupBorder}!important;}.cluster-label,.cluster .nodeLabel{color:${groupLabel}!important;fill:${groupLabel}!important;}</style></head><body>${svg}</body></html>`;
  }, [svg, cardBg, groupBorder, groupLabel]);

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
