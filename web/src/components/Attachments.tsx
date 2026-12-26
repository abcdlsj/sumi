import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { AudioLines, Check, ChevronLeft, ChevronRight, Code2, Copy, Download, FileText, Film, Loader2, Maximize2, Minimize2, Paperclip, RotateCcw, Search, X, ZoomIn, ZoomOut } from "lucide-react";
import { api, type Attachment } from "../api";
import { pushLayer, releaseLayer } from "../layers";
import { useIsMobile } from "../mobile";
import { useSwipeDownDismiss } from "../mobileGestures";
import { copyImageURL, isDesktopShell } from "../shell";
import { CodeBlock, languageFromPath } from "./CodeHighlight";
import { DocumentSearchBar, useDocumentSearch } from "./DocumentSearchBar";
import { MessageBody } from "./MessageBody";

const PREVIEWABLE_EXTS = new Set([
  "md", "markdown", "txt", "log", "csv", "tsv", "json", "yaml", "yml", "toml", "xml",
  "diff", "patch", "go", "ts", "tsx", "js", "jsx", "py", "rs", "sh", "bash", "zsh",
  "sql", "css", "html", "htm", "c", "cpp", "h", "java", "rb", "swift", "kt", "graphql",
]);
const MAX_INLINE_PREVIEW_BYTES = 1024 * 1024;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "m4v", "webm", "mov"]);
const VIDEO_MIME_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "aac", "flac"]);
const AUDIO_MIME_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/x-m4a",
  "audio/ogg",
  "audio/aac",
  "audio/flac",
  "audio/webm",
]);

export function isImage(mediaType: string, name?: string): boolean {
  if (mediaType.startsWith("image/")) return true;
  if (name && (!mediaType || mediaType === "application/octet-stream")) {
    return IMAGE_EXTS.has(fileExtension(name));
  }
  return false;
}

export function isVideo(mediaType: string, name?: string): boolean {
  const norm = mediaType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (VIDEO_MIME_TYPES.has(norm)) return true;
  if (name && (!norm || norm === "application/octet-stream")) {
    return VIDEO_EXTS.has(fileExtension(name));
  }
  return false;
}

export function isAudio(mediaType: string, name?: string): boolean {
  const norm = mediaType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (AUDIO_MIME_TYPES.has(norm) || norm.startsWith("audio/")) return true;
  if (name && (!norm || norm === "application/octet-stream")) {
    return AUDIO_EXTS.has(fileExtension(name));
  }
  return false;
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isMarkdownFile(name: string): boolean {
  const ext = fileExtension(name);
  return ext === "md" || ext === "markdown";
}

export function isHtmlFile(name: string, mediaType?: string): boolean {
  if (mediaType?.toLowerCase().split(";")[0]?.trim() === "text/html") return true;
  const ext = fileExtension(name);
  return ext === "html" || ext === "htm";
}

/** Sandboxed HTML preview isolated on an opaque origin (no allow-same-origin). */
export function HtmlPreview({
  title,
  html,
  className = "w-full h-full border-0 block bg-white",
}: {
  title: string;
  html: string;
  className?: string;
}) {
  return (
    <iframe
      title={title}
      srcDoc={html}
      sandbox="allow-scripts"
      allow="fullscreen"
      allowFullScreen
      referrerPolicy="no-referrer"
      className={className}
    />
  );
}

export function isPreviewableDocument(a: Attachment): boolean {
  if (isImage(a.media_type, a.name) || isVideo(a.media_type, a.name) || isAudio(a.media_type, a.name)) return false;
  if (a.media_type.startsWith("text/")) return true;
  if (a.media_type === "application/json" || a.media_type === "application/xml" || a.media_type === "application/javascript") return true;
  return PREVIEWABLE_EXTS.has(fileExtension(a.name));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ATTACHMENT_PLACEHOLDER_RE = /\[(Image|File)\s+#(\d+)(?::\s*([^\]]+))?\]/g;

export function formatAttachmentPlaceholder(index: number, att: Pick<Attachment, "name" | "media_type">): string {
  if (isImage(att.media_type, att.name)) return `[Image #${index}]`;
  const safeName = att.name.replace(/[\r\n\]]+/g, " ").trim() || "file";
  return `[File #${index}: ${safeName}]`;
}

export function hasAttachmentPlaceholder(text: string): boolean {
  ATTACHMENT_PLACEHOLDER_RE.lastIndex = 0;
  return ATTACHMENT_PLACEHOLDER_RE.test(text);
}

/** Inserts one or more attachment placeholders at [selStart, selEnd] with clean surrounding spacing. */
export function insertAttachmentPlaceholders(
  text: string,
  selStart: number,
  selEnd: number,
  placeholders: string[],
): { nextText: string; nextCursor: number } {
  const start = Math.max(0, Math.min(selStart, text.length));
  const end = Math.max(start, Math.min(selEnd, text.length));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const token = placeholders.join(" ");
  const needLeadSpace = before.length > 0 && !/\s$/.test(before);
  const needTrailSpace = after.length === 0 ? true : !/^\s/.test(after);
  const inserted = `${needLeadSpace ? " " : ""}${token}${needTrailSpace ? " " : ""}`;
  return {
    nextText: `${before}${inserted}${after}`,
    nextCursor: before.length + inserted.length,
  };
}

/** Removes placeholder for `removedIndex` (1-based) and decrements higher attachment indices in `text`. */
export function removeAttachmentPlaceholder(
  text: string,
  removedIndex: number,
): string {
  if (!text) return text;
  let next = text.replace(ATTACHMENT_PLACEHOLDER_RE, (full, kind: string, numStr: string, name?: string) => {
    const n = Number(numStr);
    if (!Number.isFinite(n)) return full;
    if (n === removedIndex) return "";
    if (n > removedIndex) {
      return name !== undefined ? `[${kind} #${n - 1}: ${name}]` : `[${kind} #${n - 1}]`;
    }
    return full;
  });
  // Collapse horizontal double-spaces left behind by removing a token, without disturbing newlines.
  next = next.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+$/gm, "");
  return next.trim() === "" ? "" : next;
}

export interface AttachmentDraftOptions {
  initial?: Attachment[];
  onAdded?: (items: Array<{ attachment: Attachment; index: number }>) => void;
  onRemoved?: (removedIndex: number, nextPending: Attachment[]) => void;
}

/** Picker + paste/drop + chip row shared by every composer that can attach files. */
export function useAttachmentDraft(spaceSlug: string, options?: AttachmentDraftOptions) {
  const [pending, setPending] = useState<Attachment[]>(() => options?.initial ?? []);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const onAddedRef = useRef(options?.onAdded);
  onAddedRef.current = options?.onAdded;
  const onRemovedRef = useRef(options?.onRemoved);
  onRemovedRef.current = options?.onRemoved;

  async function addFiles(files: FileList | File[] | null) {
    const list = files ? Array.from(files) : [];
    if (list.length === 0) return;
    setError("");
    setUploading(true);
    const added: Array<{ attachment: Attachment; index: number }> = [];
    try {
      for (const file of list) {
        const uploaded = await api.uploadAttachment(spaceSlug, file);
        const nextList = [...pendingRef.current, uploaded];
        pendingRef.current = nextList;
        setPending(nextList);
        added.push({ attachment: uploaded, index: nextList.length });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      if (added.length > 0) {
        onAddedRef.current?.(added);
      }
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  function handlePaste(e: ClipboardEvent) {
    let files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0 && e.clipboardData?.items) {
      files = Array.from(e.clipboardData.items)
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
    }
    if (files.length === 0) return;
    e.preventDefault();
    void addFiles(files);
  }

  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      e.preventDefault();
      void addFiles(files);
    },
  };

  function remove(id: string) {
    const prev = pendingRef.current;
    const idx = prev.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const next = prev.filter((a) => a.id !== id);
    pendingRef.current = next;
    setPending(next);
    onRemovedRef.current?.(idx + 1, next);
  }

  const replacePending = useCallback((next: Attachment[]) => {
    pendingRef.current = next;
    setPending(next);
  }, []);

  function clear() {
    pendingRef.current = [];
    setPending([]);
    setError("");
  }

  return {
    spaceSlug,
    pending,
    uploading,
    dragging,
    error,
    inputRef,
    ids: pending.map((a) => a.id),
    addFiles,
    handlePaste,
    dropProps,
    remove,
    replacePending,
    clear,
  };
}

export function AttachmentPicker({
  draft,
}: {
  draft: ReturnType<typeof useAttachmentDraft>;
}) {
  return (
    <>
      <input
        ref={draft.inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void draft.addFiles(e.target.files)}
      />
      <button
        type="button"
        onClick={() => draft.inputRef.current?.click()}
        disabled={draft.uploading}
        title="Attach files"
        aria-label="Attach files"
        className="size-[30px] rounded-control hover:bg-hover text-fg-3 hover:text-fg flex items-center justify-center disabled:opacity-40 transition-colors"
      >
        {draft.uploading ? <Loader2 className="size-[18px] animate-spin" /> : <Paperclip className="size-[18px]" />}
      </button>
    </>
  );
}

export function AttachmentDraftRow({
  draft,
}: {
  draft: ReturnType<typeof useAttachmentDraft>;
}) {
  if (draft.pending.length === 0 && !draft.error) return null;
  return (
    <div className="px-3 pb-1.5 flex flex-wrap items-center gap-1.5">
      {draft.pending.map((a, idx) => (
        <span
          key={a.id}
          className="inline-flex items-center gap-1.5 h-8 pl-1.5 pr-1 rounded-container border border-line bg-subtle text-footnote text-fg-2 max-w-[280px] animate-pop-in"
        >
          <span className="font-mono text-caption text-fg-3 shrink-0">#{idx + 1}</span>
          {isImage(a.media_type, a.name) ? (
            <img
              src={api.attachmentURL(draft.spaceSlug, a.id)}
              alt=""
              className="size-6 rounded-chip object-cover border border-line bg-card shrink-0"
            />
          ) : isVideo(a.media_type, a.name) ? (
            <Film className="size-4 text-fg-3 shrink-0 ml-0.5" />
          ) : isAudio(a.media_type, a.name) ? (
            <AudioLines className="size-4 text-fg-3 shrink-0 ml-0.5" />
          ) : (
            <FileText className="size-4 text-fg-3 shrink-0 ml-0.5" />
          )}
          <span className="truncate">{a.name}</span>
          <span className="tabular text-caption text-fg-4 shrink-0">{formatBytes(a.size_bytes)}</span>
          <button
            type="button"
            onClick={() => draft.remove(a.id)}
            aria-label={`Remove ${a.name}`}
            className="size-6 rounded-chip hover:bg-hover text-fg-3 flex items-center justify-center"
          >
            <X className="size-3.5" />
          </button>
        </span>
      ))}
      {draft.error && <span className="text-footnote text-danger">{draft.error}</span>}
    </div>
  );
}

const LIGHTBOX_MIN_SCALE = 1;
const LIGHTBOX_MAX_SCALE = 8;

/** Height/width ratio from which an image counts as a long image (chat screenshots, scrolling captures). */
const LONG_IMAGE_RATIO = 2.5;

export function isLongImage(w: number, h: number): boolean {
  return w > 0 && h / w >= LONG_IMAGE_RATIO;
}

export interface LightboxImage {
  id: string;
  name: string;
  url: string;
  sizeBytes?: number;
}

export function ImageLightbox({
  items,
  initialIndex = 0,
  onClose,
}: {
  items: LightboxImage[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(initialIndex);
  const [scale, setScale] = useState(1);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  // Long images open at their own width in a vertical scroll view; scaling a fitted strip with
  // a CSS transform upsamples a tiny raster and looks blurry.
  const [scrollMode, setScrollMode] = useState(false);
  const scrollModeRef = useRef(false);
  scrollModeRef.current = scrollMode;
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const scaleSyncTimerRef = useRef<number | null>(null);
  const momentumRafRef = useRef<number | null>(null);
  const lastWheelTimeRef = useRef(0);
  const animateTransformRef = useRef(false);
  const lastSyncedScaleRef = useRef(1);
  const scaleRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const metricsRef = useRef({
    stageW: 0,
    stageH: 0,
    stageLeft: 0,
    stageTop: 0,
    baseW: 0,
    baseH: 0,
  });
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    vx: number;
    vy: number;
    moved: boolean;
  } | null>(null);
  const didDragRef = useRef(false);
  const pinchRef = useRef<{
    startDist: number;
    startScale: number;
    startPanX: number;
    startPanY: number;
    startMidX: number;
    startMidY: number;
  } | null>(null);
  const gestureStartScaleRef = useRef<number | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const zoomPctRef = useRef<HTMLSpanElement | null>(null);
  const mobileTouch = useIsMobile() && !isDesktopShell();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const attachment = items[index] ?? items[0];
  const hasMultiple = items.length > 1;
  const longImage = naturalSize !== null && isLongImage(naturalSize.w, naturalSize.h);
  const currentUrl = attachment?.url ?? "";

  const cancelMomentum = useCallback(() => {
    if (momentumRafRef.current !== null) {
      cancelAnimationFrame(momentumRafRef.current);
      momentumRafRef.current = null;
    }
  }, []);

  // Measure layout once per gesture/resize instead of per pointermove/wheel frame to avoid forced reflows.
  const refreshMetrics = useCallback(() => {
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img) return metricsRef.current;
    const rect = stage.getBoundingClientRect();
    const next = {
      stageW: stage.clientWidth || rect.width,
      stageH: stage.clientHeight || rect.height,
      stageLeft: rect.left,
      stageTop: rect.top,
      baseW: img.offsetWidth,
      baseH: img.offsetHeight,
    };
    metricsRef.current = next;
    return next;
  }, []);

  const getMetrics = useCallback(() => {
    const m = metricsRef.current;
    if (m.stageW > 0 && m.stageH > 0 && m.baseW > 0 && m.baseH > 0) return m;
    return refreshMetrics();
  }, [refreshMetrics]);

  const commitTransform = useCallback((animate: boolean) => {
    animateTransformRef.current = animate;
    const img = imgRef.current;
    if (img) {
      img.style.transition = animate ? "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
      img.style.transform = `translate3d(${panRef.current.x}px, ${panRef.current.y}px, 0) scale(${scaleRef.current})`;
    }
    if (zoomPctRef.current) {
      zoomPctRef.current.textContent = `${Math.round(scaleRef.current * 100)}%`;
    }
  }, []);

  const syncScaleState = useCallback((immediate: boolean) => {
    const next = scaleRef.current;
    const crossedZoomBoundary = (next > 1.01) !== (lastSyncedScaleRef.current > 1.01);
    if (immediate || crossedZoomBoundary) {
      if (scaleSyncTimerRef.current !== null) {
        window.clearTimeout(scaleSyncTimerRef.current);
        scaleSyncTimerRef.current = null;
      }
      lastSyncedScaleRef.current = next;
      setScale(next);
      return;
    }
    if (scaleSyncTimerRef.current !== null) window.clearTimeout(scaleSyncTimerRef.current);
    scaleSyncTimerRef.current = window.setTimeout(() => {
      scaleSyncTimerRef.current = null;
      lastSyncedScaleRef.current = scaleRef.current;
      setScale(scaleRef.current);
    }, 120);
  }, []);

  const getActualPixelScale = useCallback((): number => {
    const img = imgRef.current;
    if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return 2;
    const { baseW, baseH } = getMetrics();
    if (baseW <= 0 || baseH <= 0) return 2;
    const ratio = Math.max(img.naturalWidth / baseW, img.naturalHeight / baseH);
    return Math.max(1, Number(ratio.toFixed(3)));
  }, [getMetrics]);

  const getMaxScale = useCallback((): number => {
    const actual = getActualPixelScale();
    return Math.max(LIGHTBOX_MAX_SCALE, Number((actual * 3).toFixed(2)));
  }, [getActualPixelScale]);

  // Keep pan within stage bounds using cached metrics; preserve raw pan in zero-sized test/pre-layout states.
  const clampPan = useCallback(
    (x: number, y: number, nextScale: number, m = getMetrics()): { x: number; y: number } => {
      if (nextScale <= 1.001) return { x: 0, y: 0 };
      if (m.stageW <= 0 || m.stageH <= 0 || m.baseW <= 0 || m.baseH <= 0) {
        return { x, y };
      }
      const maxX = Math.max(0, (m.baseW * nextScale - m.stageW) / 2);
      const maxY = Math.max(0, (m.baseH * nextScale - m.stageH) / 2);
      return {
        x: Math.max(-maxX, Math.min(maxX, x)),
        y: Math.max(-maxY, Math.min(maxY, y)),
      };
    },
    [getMetrics],
  );

  const applyZoom = useCallback(
    (nextScaleRaw: number, anchor?: { clientX: number; clientY: number }, animate = false, syncNow = animate) => {
      if (scrollModeRef.current) return;
      cancelMomentum();
      const prevScale = scaleRef.current;
      const prevPan = panRef.current;
      const m = syncNow ? refreshMetrics() : getMetrics();
      const maxScale = getMaxScale();
      const bounded = Math.max(LIGHTBOX_MIN_SCALE, Math.min(maxScale, Number(nextScaleRaw.toFixed(3))));
      const nextScale = bounded <= 1.01 ? 1 : bounded;

      let nextX = prevPan.x;
      let nextY = prevPan.y;

      if (nextScale === 1) {
        nextX = 0;
        nextY = 0;
      } else if (anchor && m.stageW > 0 && m.stageH > 0) {
        const dx = anchor.clientX - (m.stageLeft + m.stageW / 2);
        const dy = anchor.clientY - (m.stageTop + m.stageH / 2);
        const ratio = nextScale / prevScale;
        nextX = dx - (dx - prevPan.x) * ratio;
        nextY = dy - (dy - prevPan.y) * ratio;
      } else {
        const ratio = nextScale / prevScale;
        nextX = prevPan.x * ratio;
        nextY = prevPan.y * ratio;
      }

      const clamped = clampPan(nextX, nextY, nextScale, m);
      scaleRef.current = nextScale;
      panRef.current = clamped;
      commitTransform(animate);
      syncScaleState(syncNow);
    },
    [cancelMomentum, clampPan, commitTransform, getMaxScale, getMetrics, refreshMetrics, syncScaleState],
  );

  const stepZoomIn = useCallback(() => {
    const s = scaleRef.current;
    const step = s < 2 ? 0.5 : Math.max(0.5, Number((s * 0.35).toFixed(1)));
    applyZoom(s + step, undefined, true, true);
  }, [applyZoom]);

  const stepZoomOut = useCallback(() => {
    const s = scaleRef.current;
    const step = s <= 2.5 ? 0.5 : Math.max(0.5, Number((s * 0.28).toFixed(1)));
    applyZoom(s - step, undefined, true, true);
  }, [applyZoom]);

  const toggleActualSize = useCallback(() => {
    refreshMetrics();
    const target = Math.max(1.5, getActualPixelScale());
    if (Math.abs(scaleRef.current - target) < 0.05) {
      applyZoom(1, undefined, true, true);
    } else {
      applyZoom(target, undefined, true, true);
    }
  }, [applyZoom, getActualPixelScale, refreshMetrics]);

  const nudgePan = useCallback(
    (dx: number, dy: number) => {
      if (scaleRef.current <= 1.01) return;
      cancelMomentum();
      const next = clampPan(panRef.current.x + dx, panRef.current.y + dy, scaleRef.current);
      panRef.current = next;
      commitTransform(true);
    },
    [cancelMomentum, clampPan, commitTransform],
  );

  const reclampPan = useCallback(() => {
    const m = refreshMetrics();
    if (scaleRef.current <= 1.01) return;
    const clamped = clampPan(panRef.current.x, panRef.current.y, scaleRef.current, m);
    if (clamped.x !== panRef.current.x || clamped.y !== panRef.current.y) {
      panRef.current = clamped;
      commitTransform(false);
    }
  }, [clampPan, commitTransform, refreshMetrics]);

  const handleImageLoad = useCallback(() => {
    const img = imgRef.current;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
      if (isLongImage(img.naturalWidth, img.naturalHeight)) setScrollMode(true);
    }
    reclampPan();
  }, [reclampPan]);

  const enterFullscreen = useCallback(() => {
    setFullscreen(true);
    const el = overlayRef.current;
    if (el && typeof el.requestFullscreen === "function" && !document.fullscreenElement) {
      void el.requestFullscreen().catch(() => {
        // Fallback to full-viewport CSS mode when native Fullscreen API is restricted (e.g. WKWebView).
      });
    }
  }, []);

  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
      void document.exitFullscreen().catch(() => {});
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (fullscreenRef.current) exitFullscreen();
    else enterFullscreen();
  }, [enterFullscreen, exitFullscreen]);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement && fullscreenRef.current) {
        setFullscreen(false);
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => reclampPan());
      ro.observe(stage);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", reclampPan);
    return () => window.removeEventListener("resize", reclampPan);
  }, [reclampPan, fullscreen]);

  const handleCopyImage = useCallback(() => {
    if (!currentUrl || copying) return;
    setCopying(true);
    void copyImageURL(currentUrl)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {
        // Ignore clipboard errors; keep button interactive for retry.
      })
      .finally(() => {
        setCopying(false);
      });
  }, [currentUrl, copying]);

  useEffect(() => {
    return () => {
      cancelMomentum();
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (scaleSyncTimerRef.current !== null) window.clearTimeout(scaleSyncTimerRef.current);
    };
  }, [cancelMomentum]);

  const resetZoom = useCallback(
    (animate = false) => {
      cancelMomentum();
      scaleRef.current = 1;
      panRef.current = { x: 0, y: 0 };
      commitTransform(animate);
      syncScaleState(true);
    },
    [cancelMomentum, commitTransform, syncScaleState],
  );

  useEffect(() => {
    resetZoom(false);
    setNaturalSize(null);
    setScrollMode(false);
    setCopied(false);
  }, [index, resetZoom]);

  const toggleScrollMode = useCallback(() => {
    resetZoom(false);
    setScrollMode((v) => !v);
  }, [resetZoom]);

  useEffect(() => {
    const token = pushLayer(() => onCloseRef.current());
    return () => releaseLayer(token);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (fullscreenRef.current) {
          exitFullscreen();
        } else {
          onCloseRef.current();
        }
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === "ArrowLeft") {
        if (scaleRef.current > 1.01) {
          e.preventDefault();
          nudgePan(80, 0);
        } else if (index > 0) {
          e.preventDefault();
          setIndex((i) => Math.max(0, i - 1));
        }
      } else if (e.key === "ArrowRight") {
        if (scaleRef.current > 1.01) {
          e.preventDefault();
          nudgePan(-80, 0);
        } else if (index < items.length - 1) {
          e.preventDefault();
          setIndex((i) => Math.min(items.length - 1, i + 1));
        }
      } else if (e.key === "ArrowUp" && scaleRef.current > 1.01) {
        e.preventDefault();
        nudgePan(0, 80);
      } else if (e.key === "ArrowDown" && scaleRef.current > 1.01) {
        e.preventDefault();
        nudgePan(0, -80);
      } else if (e.key === "0") {
        if (scrollModeRef.current) setScrollMode(false);
        resetZoom(true);
      } else if (e.key.toLowerCase() === "w" && !e.metaKey && !e.ctrlKey && !e.altKey && longImage) {
        e.preventDefault();
        toggleScrollMode();
      } else if (scrollModeRef.current && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        // Let the scroll view handle arrow keys natively.
      } else if (e.key === "1") {
        toggleActualSize();
      } else if (e.key === "+" || e.key === "=") {
        stepZoomIn();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c") {
        const selectedText = window.getSelection?.()?.toString() ?? "";
        if (!selectedText) {
          e.preventDefault();
          handleCopyImage();
        }
      } else if (e.key === "-") {
        stepZoomOut();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, items.length, longImage, handleCopyImage, exitFullscreen, toggleFullscreen, nudgePan, resetZoom, stepZoomIn, stepZoomOut, toggleActualSize, toggleScrollMode]);

  const setDraggingDOM = useCallback((active: boolean) => {
    const overlay = overlayRef.current;
    if (overlay) {
      if (active) overlay.dataset.dragging = "true";
      else delete overlay.dataset.dragging;
    }
    const zoomedNow = scaleRef.current > 1.01;
    if (stageRef.current) {
      stageRef.current.style.cursor = active ? "grabbing" : zoomedNow ? "grab" : "";
    }
    if (imgRef.current) {
      imgRef.current.style.cursor = active ? "grabbing" : zoomedNow ? "grab" : "zoom-in";
    }
  }, []);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;

    const handleWheel = (e: WheelEvent) => {
      if (scrollModeRef.current && !e.ctrlKey && stageRef.current?.contains(e.target as Node | null)) return;
      e.preventDefault();
      if (!stageRef.current?.contains(e.target as Node | null)) return;
      const lineScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dy = e.deltaY * lineScale;
      if (dy === 0) return;
      const now = performance.now();
      if (now - lastWheelTimeRef.current > 150) {
        refreshMetrics();
      }
      lastWheelTimeRef.current = now;
      const clampedDy = Math.max(-180, Math.min(180, dy));
      const sensitivity = e.ctrlKey ? 0.01 : 0.0022;
      const factor = Math.exp(-clampedDy * sensitivity);
      applyZoom(scaleRef.current * factor, { clientX: e.clientX, clientY: e.clientY }, false, false);
    };
    overlay.addEventListener("wheel", handleWheel, { passive: false });

    // Prevent WebKit/Safari native trackpad pinch from zooming the whole page.
    type SafariGestureEvent = Event & { scale?: number; clientX?: number; clientY?: number };
    const handleGestureStart = (e: Event) => {
      e.preventDefault();
      cancelMomentum();
      refreshMetrics();
      gestureStartScaleRef.current = scaleRef.current;
    };
    const handleGestureChange = (e: Event) => {
      e.preventDefault();
      const ge = e as SafariGestureEvent;
      if (gestureStartScaleRef.current === null || typeof ge.scale !== "number") return;
      const anchor =
        typeof ge.clientX === "number" && typeof ge.clientY === "number"
          ? { clientX: ge.clientX, clientY: ge.clientY }
          : undefined;
      applyZoom(gestureStartScaleRef.current * ge.scale, anchor, false, false);
    };
    const handleGestureEnd = (e: Event) => {
      e.preventDefault();
      gestureStartScaleRef.current = null;
      syncScaleState(true);
    };
    overlay.addEventListener("gesturestart", handleGestureStart, { passive: false });
    overlay.addEventListener("gesturechange", handleGestureChange, { passive: false });
    overlay.addEventListener("gestureend", handleGestureEnd, { passive: false });

    const touchDist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const touchMid = (t: TouchList) => ({
      x: (t[0].clientX + t[1].clientX) / 2,
      y: (t[0].clientY + t[1].clientY) / 2,
    });
    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2 && !scrollModeRef.current) {
        cancelMomentum();
        refreshMetrics();
        dragRef.current = null;
        setDraggingDOM(false);
        const mid = touchMid(e.touches);
        pinchRef.current = {
          startDist: Math.max(1, touchDist(e.touches)),
          startScale: scaleRef.current,
          startPanX: panRef.current.x,
          startPanY: panRef.current.y,
          startMidX: mid.x,
          startMidY: mid.y,
        };
      }
    };
    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchRef.current) {
        e.preventDefault();
        const p = pinchRef.current;
        const m = getMetrics();
        const ratio = touchDist(e.touches) / p.startDist;
        const nextScaleRaw = Math.min(getMaxScale(), Math.max(LIGHTBOX_MIN_SCALE, p.startScale * ratio));
        const nextScale = nextScaleRaw <= 1.01 ? 1 : Number(nextScaleRaw.toFixed(3));
        const mid = touchMid(e.touches);
        let nextX = 0;
        let nextY = 0;
        if (nextScale > 1 && m.stageW > 0 && m.stageH > 0) {
          const cx = m.stageLeft + m.stageW / 2;
          const cy = m.stageTop + m.stageH / 2;
          const startDx = p.startMidX - cx;
          const startDy = p.startMidY - cy;
          const scaleRatio = nextScale / p.startScale;
          nextX = (mid.x - cx) - (startDx - p.startPanX) * scaleRatio;
          nextY = (mid.y - cy) - (startDy - p.startPanY) * scaleRatio;
        }
        const clamped = clampPan(nextX, nextY, nextScale, m);
        scaleRef.current = nextScale;
        panRef.current = clamped;
        commitTransform(false);
        syncScaleState(false);
      }
    };
    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinchRef.current = null;
        syncScaleState(true);
      }
    };
    overlay.addEventListener("touchstart", handleTouchStart, { passive: true });
    overlay.addEventListener("touchmove", handleTouchMove, { passive: false });
    overlay.addEventListener("touchend", handleTouchEnd, { passive: true });
    overlay.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    return () => {
      overlay.removeEventListener("wheel", handleWheel);
      overlay.removeEventListener("gesturestart", handleGestureStart);
      overlay.removeEventListener("gesturechange", handleGestureChange);
      overlay.removeEventListener("gestureend", handleGestureEnd);
      overlay.removeEventListener("touchstart", handleTouchStart);
      overlay.removeEventListener("touchmove", handleTouchMove);
      overlay.removeEventListener("touchend", handleTouchEnd);
      overlay.removeEventListener("touchcancel", handleTouchEnd);
    };
  }, [applyZoom, cancelMomentum, clampPan, commitTransform, getMaxScale, getMetrics, refreshMetrics, setDraggingDOM, syncScaleState]);

  useSwipeDownDismiss(overlayRef, contentRef, {
    enabled: mobileTouch && scale <= 1 && !scrollMode,
    backdropRef,
    onDismiss: () => {
      if (fullscreenRef.current) exitFullscreen();
      onCloseRef.current();
    },
    onSwipeLeft: hasMultiple ? () => setIndex((i) => Math.min(items.length - 1, i + 1)) : undefined,
    onSwipeRight: hasMultiple ? () => setIndex((i) => Math.max(0, i - 1)) : undefined,
  });

  function startMomentum(vxInit: number, vyInit: number) {
    cancelMomentum();
    let vx = vxInit;
    let vy = vyInit;
    let lastTs = performance.now();
    const m = getMetrics();
    const step = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - lastTs));
      lastTs = now;
      const decay = Math.pow(0.92, dt / 16.67);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) < 0.04) {
        momentumRafRef.current = null;
        return;
      }
      const prev = panRef.current;
      const next = clampPan(prev.x + vx * dt, prev.y + vy * dt, scaleRef.current, m);
      if (next.x === prev.x) vx = 0;
      if (next.y === prev.y) vy = 0;
      panRef.current = next;
      commitTransform(false);
      if (Math.hypot(vx, vy) < 0.04) {
        momentumRafRef.current = null;
        return;
      }
      momentumRafRef.current = requestAnimationFrame(step);
    };
    momentumRafRef.current = requestAnimationFrame(step);
  }

  function onStagePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (scaleRef.current <= 1.01 || pinchRef.current) return;
    e.preventDefault();
    cancelMomentum();
    refreshMetrics();
    if (typeof e.currentTarget.setPointerCapture === "function") {
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    const now = performance.now();
    didDragRef.current = false;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startPanX: panRef.current.x,
      startPanY: panRef.current.y,
      lastX: e.clientX,
      lastY: e.clientY,
      lastTime: now,
      vx: 0,
      vy: 0,
      moved: false,
    };
    animateTransformRef.current = false;
    if (imgRef.current) imgRef.current.style.transition = "none";
    setDraggingDOM(true);
  }

  function onStagePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || pinchRef.current) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
      didDragRef.current = true;
    }
    const now = performance.now();
    const dt = now - drag.lastTime;
    if (dt > 0) {
      const instVx = (e.clientX - drag.lastX) / dt;
      const instVy = (e.clientY - drag.lastY) / dt;
      drag.vx = drag.vx * 0.4 + instVx * 0.6;
      drag.vy = drag.vy * 0.4 + instVy * 0.6;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.lastTime = now;
    }
    const next = clampPan(drag.startPanX + dx, drag.startPanY + dy, scaleRef.current, metricsRef.current);
    panRef.current = next;
    commitTransform(false);
  }

  function onStagePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (typeof e.currentTarget.hasPointerCapture === "function" && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setDraggingDOM(false);
    if (
      drag.moved &&
      performance.now() - drag.lastTime < 60 &&
      Math.hypot(drag.vx, drag.vy) > 0.35
    ) {
      startMomentum(drag.vx, drag.vy);
    }
  }

  function onStageClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (didDragRef.current) {
      didDragRef.current = false;
      return;
    }
    if (!fullscreen && e.target === stageRef.current) {
      onClose();
    }
  }

  function onOverlayClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (didDragRef.current) {
      didDragRef.current = false;
      return;
    }
    if (!fullscreen && e.target === overlayRef.current) {
      onClose();
    }
  }

  function handleDoubleClick(e: ReactMouseEvent<HTMLImageElement>) {
    e.stopPropagation();
    if (scrollModeRef.current) return;
    if (scaleRef.current > 1.01) {
      resetZoom(true);
    } else {
      refreshMetrics();
      const target = Math.min(getMaxScale(), Math.max(2.5, getActualPixelScale()));
      applyZoom(target, { clientX: e.clientX, clientY: e.clientY }, true, true);
    }
  }

  if (!attachment) return null;
  const url = attachment.url;
  const zoomed = scale > 1.01;
  const maxScale = getMaxScale();
  const actualScaleTarget = Math.max(1.5, getActualPixelScale());
  const atActualSize = Math.abs(scale - actualScaleTarget) < 0.05 && zoomed;

  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={attachment.name}
      data-fullscreen={fullscreen ? "true" : undefined}
      onClick={onOverlayClick}
      className={`group/lb fixed inset-0 z-50 flex flex-col items-center justify-center animate-fade-in select-none ${
        fullscreen ? "p-0" : "pt-5 pb-4 px-0"
      }`}
    >
      <div
        ref={backdropRef}
        aria-hidden="true"
        className={`fixed inset-0 -z-10 pointer-events-none ${fullscreen ? "bg-black" : "bg-black/80"}`}
      />
      {hasMultiple && (
        <>
          <button
            type="button"
            disabled={index === 0}
            aria-label="Previous image"
            onClick={(e) => {
              e.stopPropagation();
              setIndex((i) => Math.max(0, i - 1));
            }}
            className={`fixed left-5 top-1/2 -translate-y-1/2 z-20 size-10 rounded-full bg-card/90 border border-line text-fg shadow-md flex items-center justify-center hover:bg-card disabled:opacity-30 transition-opacity group-data-[dragging=true]/lb:pointer-events-none group-data-[dragging=true]/lb:opacity-0 ${
              fullscreen ? "opacity-40 hover:opacity-100" : ""
            }`}
          >
            <ChevronLeft className="size-5" />
          </button>
          <button
            type="button"
            disabled={index === items.length - 1}
            aria-label="Next image"
            onClick={(e) => {
              e.stopPropagation();
              setIndex((i) => Math.min(items.length - 1, i + 1));
            }}
            className={`fixed right-5 top-1/2 -translate-y-1/2 z-20 size-10 rounded-full bg-card/90 border border-line text-fg shadow-md flex items-center justify-center hover:bg-card disabled:opacity-30 transition-opacity group-data-[dragging=true]/lb:pointer-events-none group-data-[dragging=true]/lb:opacity-0 ${
              fullscreen ? "opacity-40 hover:opacity-100" : ""
            }`}
          >
            <ChevronRight className="size-5" />
          </button>
        </>
      )}
      <div
        ref={contentRef}
        className={
          fullscreen
            ? "w-screen h-screen flex flex-col items-center justify-center relative"
            : "w-full h-full flex flex-col items-center justify-between gap-3"
        }
      >
        <div
          ref={stageRef}
          data-lightbox-stage="true"
          onPointerDown={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={onStagePointerUp}
          onPointerCancel={onStagePointerUp}
          onClick={onStageClick}
          data-scroll-mode={scrollMode ? "true" : undefined}
          style={{
            cursor: zoomed ? "grab" : undefined,
            touchAction: scrollMode ? "pan-y" : "none",
            contain: "layout style paint",
          }}
          className={
            scrollMode
              ? fullscreen
                ? "relative w-screen h-screen overflow-y-auto overscroll-contain bg-black"
                : "relative flex-1 w-full min-h-0 overflow-y-auto overscroll-contain"
              : fullscreen
                ? "relative w-screen h-screen overflow-hidden bg-black flex items-center justify-center"
                : "relative flex-1 w-full min-h-0 overflow-hidden flex items-center justify-center"
          }
        >
          <img
            ref={imgRef}
            src={url}
            alt={attachment.name}
            draggable={false}
            decoding="async"
            onLoad={handleImageLoad}
            onClick={(e) => {
              if (didDragRef.current) {
                didDragRef.current = false;
              }
              e.stopPropagation();
            }}
            onDoubleClick={handleDoubleClick}
            style={
              scrollMode
                ? { cursor: "default" }
                : {
                    transform: `translate3d(${panRef.current.x}px, ${panRef.current.y}px, 0) scale(${scaleRef.current})`,
                    transition: animateTransformRef.current ? "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)" : "none",
                    willChange: "transform",
                    backfaceVisibility: "hidden",
                    cursor: zoomed ? "grab" : "zoom-in",
                    touchAction: "none",
                  }
            }
            className={
              scrollMode
                ? `block mx-auto h-auto select-none ${fullscreen ? "max-w-full" : "max-w-[min(90vw,100%)]"}`
                : `object-contain select-none ${fullscreen ? "max-w-screen max-h-screen" : "max-w-[90vw] max-h-full"}`
            }
          />
        </div>
        <div
          onClick={(e) => e.stopPropagation()}
          className={
            fullscreen
              ? "fixed bottom-4 left-1/2 -translate-x-1/2 z-20 max-w-[92vw]"
              : "shrink-0 flex flex-col items-center gap-2 px-4 z-20 max-w-full"
          }
        >
          <div
            className={`px-3.5 py-2 rounded-dialog bg-card border border-line shadow-md flex items-center gap-2.5 text-footnote flex-wrap justify-center ${
              fullscreen
                ? "opacity-30 hover:opacity-100 focus-within:opacity-100 transition-opacity"
                : ""
            }`}
          >
            <span className="font-medium text-fg truncate max-w-[260px]">{attachment.name}</span>
            {hasMultiple && (
              <span className="font-mono tabular text-caption text-fg-3 shrink-0">
                {index + 1} / {items.length}
              </span>
            )}
            {naturalSize && (
              <span className="font-mono tabular text-caption text-fg-4 shrink-0">
                {naturalSize.w}×{naturalSize.h}
              </span>
            )}
            {attachment.sizeBytes !== undefined && (
              <span className="tabular text-fg-3 shrink-0">{formatBytes(attachment.sizeBytes)}</span>
            )}
            <span className="w-px h-4 bg-line shrink-0" />
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={scrollMode || scale <= 1}
                onClick={stepZoomOut}
                className="size-7 rounded-control hover:bg-hover text-fg-2 disabled:opacity-35 inline-flex items-center justify-center"
              >
                <ZoomOut className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Reset zoom"
                title="Fit to screen (0)"
                onClick={() => {
                  if (scrollMode) setScrollMode(false);
                  resetZoom(true);
                }}
                className="h-7 px-1.5 rounded-control hover:bg-hover font-mono tabular text-caption text-fg-2 inline-flex items-center gap-1"
              >
                <span ref={zoomPctRef}>{Math.round(scale * 100)}%</span>
                {zoomed && <RotateCcw className="size-3 text-fg-4" />}
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                disabled={scrollMode || scale >= maxScale}
                onClick={stepZoomIn}
                className="size-7 rounded-control hover:bg-hover text-fg-2 disabled:opacity-35 inline-flex items-center justify-center"
              >
                <ZoomIn className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Actual size (1:1)"
                aria-pressed={atActualSize}
                disabled={scrollMode}
                title={atActualSize ? "Fit to screen (0)" : "Actual size 1:1 (1)"}
                onClick={toggleActualSize}
                className={`h-7 px-1.5 rounded-control font-mono tabular text-caption inline-flex items-center justify-center transition-colors disabled:opacity-35 disabled:pointer-events-none ${
                  atActualSize ? "bg-subtle text-fg" : "hover:bg-hover text-fg-2 hover:text-fg"
                }`}
              >
                1:1
              </button>
              {longImage && (
                <button
                  type="button"
                  aria-label="Fit width"
                  aria-pressed={scrollMode}
                  title={scrollMode ? "Fit to screen (W)" : "Fit width and scroll (W)"}
                  onClick={toggleScrollMode}
                  className={`h-7 px-1.5 rounded-control text-caption inline-flex items-center justify-center transition-colors ${
                    scrollMode ? "bg-subtle text-fg" : "hover:bg-hover text-fg-2 hover:text-fg"
                  }`}
                >
                  Width
                </button>
              )}
              <button
                type="button"
                aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                title={fullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
                onClick={toggleFullscreen}
                className={`size-7 rounded-control inline-flex items-center justify-center transition-colors ${
                  fullscreen ? "bg-subtle text-fg" : "hover:bg-hover text-fg-2 hover:text-fg"
                }`}
              >
                {fullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </button>
            </div>
            <button
              type="button"
              onClick={handleCopyImage}
              disabled={copying}
              aria-label={`Copy ${attachment.name}`}
              className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-fg-2 hover:text-fg inline-flex items-center gap-1.5 font-medium transition-colors disabled:opacity-50"
            >
              {copying ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : copied ? (
                <Check className="size-3.5 text-work" />
              ) : (
                <Copy className="size-3.5" />
              )}
              {copied ? "Copied" : "Copy"}
            </button>
            <a
              href={url}
              download={attachment.name}
              className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-fg inline-flex items-center gap-1.5 font-medium transition-colors"
            >
              <Download className="size-3.5" />
              Download
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="size-7 rounded-control hover:bg-hover text-fg-3 hover:text-fg inline-flex items-center justify-center"
            >
              <X className="size-4" />
            </button>
          </div>
          {hasMultiple && !fullscreen && (
            <div className="flex items-center gap-1.5 px-2 py-1.5 rounded-dialog bg-card/90 border border-line max-w-[80vw] overflow-x-auto">
              {items.map((img, i) => (
                <button
                  key={img.id}
                  type="button"
                  aria-label={`View image ${i + 1}: ${img.name}`}
                  onClick={() => setIndex(i)}
                  className={`size-10 rounded-control overflow-hidden border transition-all shrink-0 checkerboard-bg ${
                    i === index ? "border-accent ring-2 ring-accent/40" : "border-line opacity-65 hover:opacity-100"
                  }`}
                >
                  <img src={img.url} alt="" className="size-full object-cover" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** In-app preview modal for text, Markdown, HTML, JSON, and code attachments reusing the shared renderer. */
function DocumentPreviewModal({
  spaceSlug,
  attachment,
  initialContent,
  initialMode = "preview",
  onClose,
}: {
  spaceSlug: string;
  attachment: Attachment;
  initialContent?: string | null;
  initialMode?: "preview" | "code";
  onClose: () => void;
}) {
  const [content, setContent] = useState<string | null>(initialContent ?? null);
  const [loading, setLoading] = useState(initialContent === undefined || initialContent === null);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "code">(initialMode);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const url = api.attachmentURL(spaceSlug, attachment.id);
  const md = isMarkdownFile(attachment.name);
  const html = isHtmlFile(attachment.name, attachment.media_type);
  const hasPreviewToggle = md || html;
  const showingHtmlPreview = content !== null && html && viewMode === "preview";
  const lang = languageFromPath(attachment.name);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  const search = useDocumentSearch({
    enabled: content !== null && !loading && !error,
    containerRef: contentScrollRef,
    contentKey: `${attachment.id}:${viewMode}:${content?.length ?? 0}`,
    onBeforeOpen: () => {
      if (html) setViewMode("code");
    },
  });
  const searchOpenRef = useRef(search.open);
  searchOpenRef.current = search.open;
  const closeSearchRef = useRef(search.closeSearch);
  closeSearchRef.current = search.closeSearch;
  const fullscreenRef = useRef(isFullscreen);
  fullscreenRef.current = isFullscreen;

  useEffect(() => {
    const token = pushLayer(() => onCloseRef.current());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (searchOpenRef.current) {
          closeSearchRef.current();
        } else if (fullscreenRef.current) {
          setIsFullscreen(false);
        } else {
          onCloseRef.current();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      releaseLayer(token);
    };
  }, []);

  useEffect(() => {
    if (initialContent !== undefined && initialContent !== null) {
      setContent(initialContent);
      setLoading(false);
      setError(null);
      return;
    }
    if (attachment.size_bytes > MAX_INLINE_PREVIEW_BYTES) {
      setLoading(false);
      setError("File is larger than 1 MB. Download it to inspect locally.");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetch(url, { credentials: "include" })
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`Failed to load file (HTTP ${resp.status})`);
        return resp.text();
      })
      .then((text) => {
        if (!cancelled) setContent(text);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load file");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [url, attachment.size_bytes, initialContent]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={attachment.name}
      onClick={onClose}
      className={`fixed inset-0 z-50 bg-black/55 flex items-center justify-center animate-fade-in ${isFullscreen ? "p-0" : "p-6"}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-full bg-panel shadow-lg flex flex-col overflow-hidden animate-pop-in ${
          isFullscreen
            ? "h-screen max-w-none max-h-none rounded-none border-0"
            : showingHtmlPreview
              ? "max-w-[960px] h-[82vh] rounded-dialog border border-line"
              : "max-w-[840px] max-h-[82vh] rounded-dialog border border-line"
        }`}
      >
        <div className="h-12 px-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="size-4 text-fg-3 shrink-0" />
            <span className="text-callout font-semibold text-fg truncate">{attachment.name}</span>
            <span className="tabular text-caption text-fg-4 shrink-0">{formatBytes(attachment.size_bytes)}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {hasPreviewToggle && content !== null && (
              <div className="p-0.5 rounded-control bg-subtle border border-line flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    if (html && search.open) search.closeSearch();
                    setViewMode("preview");
                  }}
                  className={`h-6 px-2 rounded-chip text-caption font-medium border transition-colors ${
                    viewMode === "preview" ? "bg-card text-fg border-line-strong/80" : "border-transparent text-fg-3 hover:text-fg"
                  }`}
                >
                  Preview
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("code")}
                  className={`h-6 px-2 rounded-chip text-caption font-medium border inline-flex items-center gap-1 transition-colors ${
                    viewMode === "code" ? "bg-card text-fg border-line-strong/80" : "border-transparent text-fg-3 hover:text-fg"
                  }`}
                >
                  <Code2 className="size-3" />
                  {html ? "Code" : "Raw"}
                </button>
              </div>
            )}
            {content !== null && (
              <button
                type="button"
                onClick={() => (search.open ? search.closeSearch() : search.openSearch())}
                aria-label="Search in file"
                aria-pressed={search.open}
                title="Find in file (⌘F)"
                className={`size-7 rounded-control inline-flex items-center justify-center transition-colors ${
                  search.open ? "bg-subtle text-fg" : "text-fg-3 hover:text-fg hover:bg-hover"
                }`}
              >
                <Search className="size-3.5" />
              </button>
            )}
            {content !== null && (
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(content).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  });
                }}
                aria-label="Copy file content"
                className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-fg-2 hover:text-fg inline-flex items-center gap-1.5 text-footnote font-medium transition-colors"
              >
                {copied ? <Check className="size-3.5 text-work" /> : <Copy className="size-3.5" />}
                {copied ? "Copied" : "Copy"}
              </button>
            )}
            <a
              href={url}
              download={attachment.name}
              className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-fg inline-flex items-center gap-1.5 text-footnote font-medium transition-colors"
            >
              <Download className="size-3.5" />
              Download
            </a>
            {html && content !== null && (
              <button
                type="button"
                onClick={() => setIsFullscreen((v) => !v)}
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen preview"}
                title={isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen preview"}
                className="size-7 rounded-control hover:bg-hover text-fg-3 hover:text-fg inline-flex items-center justify-center transition-colors"
              >
                {isFullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close document preview"
              className="size-7 rounded-control hover:bg-hover text-fg-3 hover:text-fg inline-flex items-center justify-center"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>
        {!showingHtmlPreview && <DocumentSearchBar search={search} placeholder={`Find in ${attachment.name}…`} />}
        <div ref={contentScrollRef} className={`flex-1 min-h-0 bg-bg/40 ${showingHtmlPreview ? "overflow-hidden" : "overflow-auto scroll-thin"}`}>
          {loading ? (
            <div className="h-44 flex items-center justify-center gap-2 text-callout text-fg-3">
              <Loader2 className="size-4 animate-spin" />
              Loading preview…
            </div>
          ) : error ? (
            <div className="p-6 text-center text-callout text-fg-3">{error}</div>
          ) : showingHtmlPreview ? (
            <HtmlPreview title={attachment.name} html={content} />
          ) : content !== null && md && viewMode === "preview" ? (
            <div className="p-5 text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)] text-fg md">
              <MessageBody
                body={content}
                members={[]}
                preserveLineBreaks={false}
                highlightQuery={search.open ? search.query : ""}
                highlightCaseSensitive={search.caseSensitive}
              />
            </div>
          ) : content !== null ? (
            <CodeBlock
              code={content}
              language={lang}
              showLineNumbers
              bare
              searchQuery={search.open ? search.query : ""}
              searchCaseSensitive={search.caseSensitive}
            />
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const INLINE_DOC_MAX_CHARS = 4000;
const INLINE_DOC_MAX_LINES = 24;

function truncateInlinePreview(text: string): { snippet: string; truncated: boolean } {
  const lines = text.split("\n");
  if (lines.length > INLINE_DOC_MAX_LINES) {
    return { snippet: lines.slice(0, INLINE_DOC_MAX_LINES).join("\n"), truncated: true };
  }
  if (text.length > INLINE_DOC_MAX_CHARS) {
    return { snippet: text.slice(0, INLINE_DOC_MAX_CHARS), truncated: true };
  }
  return { snippet: text, truncated: lines.length > 8 || text.length > 600 };
}

function InlineImage({
  spaceSlug,
  attachment,
  grouped,
  indexBadge,
  onPreview,
}: {
  spaceSlug: string;
  attachment: Attachment;
  grouped: boolean;
  indexBadge?: number;
  onPreview: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [long, setLong] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const url = api.attachmentURL(spaceSlug, attachment.id);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = () => {
    if (copying) return;
    setCopying(true);
    void copyImageURL(url)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {
        // Ignore clipboard errors; keep button interactive for retry.
      })
      .finally(() => {
        setCopying(false);
      });
  };

  return (
    <div
      className={`group/img relative block min-w-0 max-w-full rounded-control overflow-hidden checkerboard-bg ring-1 ring-inset ring-line ${
        grouped ? "aspect-[4/3]" : loaded ? "w-fit" : "w-[180px] min-h-[120px]"
      }`}
    >
      <img
        src={url}
        alt={attachment.name}
        loading="lazy"
        onClick={onPreview}
        onLoad={(e) => {
          const el = e.currentTarget;
          setLong(isLongImage(el.naturalWidth, el.naturalHeight));
          setLoaded(true);
        }}
        onError={() => setLoaded(true)}
        className={`block cursor-zoom-in transition-opacity duration-150 ${
          grouped ? "w-full h-full object-cover object-top" : long ? "w-[240px] max-w-full h-[280px] object-cover object-top" : "max-h-[280px] max-w-full object-contain"
        } ${loaded ? "opacity-100" : "opacity-0"}`}
      />
      {long && !grouped && (
        <span className="pointer-events-none absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-chip bg-card/90 backdrop-blur-xs border border-line-strong text-label text-fg-2 shadow-sm">
          Long image
        </span>
      )}
      {indexBadge !== undefined && (
        <span className="pointer-events-none absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-chip bg-card/95 font-mono text-label font-semibold text-fg-2">
          #{indexBadge}
        </span>
      )}
      <div className="absolute bottom-1.5 right-1.5 flex items-center gap-0.5 opacity-0 pointer-events-none pointer-fine:group-hover/img:opacity-100 pointer-fine:group-hover/img:pointer-events-auto focus-within:opacity-100 pointer-fine:focus-within:pointer-events-auto transition-opacity">
        <button
          type="button"
          onClick={onPreview}
          title={`Preview ${attachment.name}`}
          aria-label={`Preview ${attachment.name}`}
          className="size-6 rounded-chip bg-card/95 text-fg-2 hover:text-fg hover:bg-card shadow-sm inline-flex items-center justify-center"
        >
          <Maximize2 className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={handleCopy}
          disabled={copying}
          title={copied ? "Copied image" : `Copy ${attachment.name}`}
          aria-label={`Copy ${attachment.name}`}
          className="size-6 rounded-chip bg-card/95 text-fg-2 hover:text-fg hover:bg-card shadow-sm inline-flex items-center justify-center disabled:opacity-50"
        >
          {copying ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : copied ? (
            <Check className="size-3.5 text-work" />
          ) : (
            <Copy className="size-3.5" />
          )}
        </button>
        <a
          href={url}
          download={attachment.name}
          title={`Download ${attachment.name}`}
          aria-label={`Download ${attachment.name}`}
          className="size-6 rounded-chip bg-card/95 text-fg-2 hover:text-fg hover:bg-card shadow-sm inline-flex items-center justify-center"
        >
          <Download className="size-3.5" />
        </a>
      </div>
    </div>
  );
}

/** Full-size modal player for video attachments (mp4/webm/mov). */
function VideoPreviewModal({
  spaceSlug,
  attachment,
  onClose,
}: {
  spaceSlug: string;
  attachment: Attachment;
  onClose: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const url = api.attachmentURL(spaceSlug, attachment.id);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const mobileTouch = useIsMobile() && !isDesktopShell();

  useEffect(() => {
    setFailed(false);
  }, [attachment.id]);

  useEffect(() => {
    const token = pushLayer(() => onCloseRef.current());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      releaseLayer(token);
    };
  }, []);

  useSwipeDownDismiss(overlayRef, contentRef, {
    enabled: mobileTouch,
    backdropRef,
    onDismiss: () => onCloseRef.current(),
  });

  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={attachment.name}
      className="fixed inset-0 z-50 flex items-center justify-center p-6 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={backdropRef}
        aria-hidden="true"
        className="absolute inset-0 bg-black/80 backdrop-blur-xs pointer-events-none"
      />
      <div
        ref={contentRef}
        className="relative z-10 flex flex-col items-center gap-3 max-w-[92vw] max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative rounded-container overflow-hidden border border-line shadow-lg bg-black flex items-center justify-center">
          {failed ? (
            <div className="px-6 py-10 text-callout text-fg-2 bg-card flex flex-col items-center gap-2 text-center">
              <span>Preview unavailable in this browser.</span>
              <a
                href={url}
                download={attachment.name}
                className="text-footnote text-accent hover:underline underline-offset-2"
              >
                Download {attachment.name}
              </a>
            </div>
          ) : (
            <video
              src={url}
              controls
              autoPlay
              playsInline
              onError={() => setFailed(true)}
              className="max-w-[88vw] max-h-[76vh] block"
            />
          )}
        </div>
        <div className="px-3.5 py-2 rounded-dialog bg-card border border-line shadow-md flex items-center gap-2.5 text-footnote flex-wrap justify-center">
          <span className="font-medium text-fg truncate max-w-[280px]">{attachment.name}</span>
          <span className="tabular text-fg-3 shrink-0">{formatBytes(attachment.size_bytes)}</span>
          <span className="w-px h-4 bg-line shrink-0" />
          <a
            href={url}
            download={attachment.name}
            className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-fg-2 hover:text-fg inline-flex items-center gap-1.5 font-medium transition-colors"
          >
            <Download className="size-3.5" />
            Download
          </a>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            className="size-7 rounded-control hover:bg-hover text-fg-3 hover:text-fg inline-flex items-center justify-center"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Inline audio player card for mp3/wav/m4a/ogg/aac/flac attachments with metadata-only preload. */
function InlineAudioCard({
  spaceSlug,
  attachment,
  indexBadge,
}: {
  spaceSlug: string;
  attachment: Attachment;
  indexBadge?: number;
}) {
  const [failed, setFailed] = useState(false);
  const url = api.attachmentURL(spaceSlug, attachment.id);

  useEffect(() => {
    setFailed(false);
  }, [attachment.id]);

  return (
    <div
      data-audio-attachment-id={attachment.id}
      className="border border-line rounded-container overflow-hidden max-w-[420px] bg-card hover:border-line-strong transition-colors"
    >
      <div className="h-10 px-2.5 border-b border-line bg-card flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {indexBadge !== undefined && (
            <span className="font-mono text-caption text-fg-3 shrink-0">#{indexBadge}</span>
          )}
          <AudioLines className="size-3.5 text-fg-3 shrink-0" />
          <span className="text-footnote font-medium text-fg truncate">{attachment.name}</span>
          <span className="tabular text-caption text-fg-3 shrink-0">{formatBytes(attachment.size_bytes)}</span>
        </div>
        <a
          href={url}
          download={attachment.name}
          title={`Download ${attachment.name}`}
          aria-label={`Download ${attachment.name}`}
          className="size-7 rounded-control text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center shrink-0"
        >
          <Download className="size-3.5" />
        </a>
      </div>
      {failed ? (
        <div className="px-3.5 py-2.5 text-footnote text-fg-3 flex items-center justify-between gap-2">
          <span>Playback unavailable in this browser.</span>
          <a
            href={url}
            download={attachment.name}
            className="text-accent hover:underline underline-offset-2 shrink-0"
          >
            Download
          </a>
        </div>
      ) : (
        <div className="px-3 py-2 bg-card">
          <audio
            src={url}
            controls
            preload="metadata"
            aria-label={`Play ${attachment.name}`}
            onError={() => setFailed(true)}
            className="w-full h-9 block"
          />
        </div>
      )}
    </div>
  );
}

/** Inline preview card for small video attachments (mp4/webm/mov) with metadata-only preload and expand modal. */
function InlineVideoCard({
  spaceSlug,
  attachment,
  indexBadge,
  onPreview,
}: {
  spaceSlug: string;
  attachment: Attachment;
  indexBadge?: number;
  onPreview: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const url = api.attachmentURL(spaceSlug, attachment.id);

  useEffect(() => {
    setFailed(false);
  }, [attachment.id]);

  const handleExpand = () => {
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
    onPreview();
  };

  return (
    <div className="border border-line rounded-container overflow-hidden max-w-[420px] bg-card hover:border-line-strong transition-colors">
      <div className="h-10 px-2.5 border-b border-line bg-card flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {indexBadge !== undefined && (
            <span className="font-mono text-caption text-fg-3 shrink-0">#{indexBadge}</span>
          )}
          <Film className="size-3.5 text-fg-3 shrink-0" />
          <span className="text-footnote font-medium text-fg truncate">{attachment.name}</span>
          <span className="tabular text-caption text-fg-3 shrink-0">{formatBytes(attachment.size_bytes)}</span>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={handleExpand}
            title={`Preview ${attachment.name}`}
            aria-label={`Preview ${attachment.name}`}
            className="size-7 rounded-control text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center"
          >
            <Maximize2 className="size-3.5" />
          </button>
          <a
            href={url}
            download={attachment.name}
            title={`Download ${attachment.name}`}
            aria-label={`Download ${attachment.name}`}
            className="size-7 rounded-control text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center"
          >
            <Download className="size-3.5" />
          </a>
        </div>
      </div>
      {failed ? (
        <div className="px-3.5 py-2.5 text-footnote text-fg-3 flex items-center justify-between gap-2">
          <span>Preview unavailable in this browser.</span>
          <a
            href={url}
            download={attachment.name}
            className="text-accent hover:underline underline-offset-2 shrink-0"
          >
            Download
          </a>
        </div>
      ) : (
        <div className="bg-black flex items-center justify-center">
          <video
            ref={videoRef}
            src={url}
            controls
            playsInline
            preload="metadata"
            onError={() => setFailed(true)}
            className="w-full max-h-[280px] block"
          />
        </div>
      )}
    </div>
  );
}

/** Inline preview card for text, Markdown, HTML, JSON, and code attachments; clicking Expand opens the full modal. */
function FileBadge({ file }: { file: Attachment }) {
  const ext = fileExtension(file.name);
  const tone = ext === "pdf" ? "bg-danger-soft text-danger"
    : isPreviewableDocument(file) ? "bg-work-soft text-work" : "bg-subtle text-fg-3";
  return (
    <span aria-hidden className={`size-8 grid shrink-0 place-items-center text-[10px] uppercase font-mono font-bold rounded-chip ${tone}`}>
      {/^[a-z0-9]{1,4}$/.test(ext) ? ext : <FileText className="size-4" />}
    </span>
  );
}

function InlineDocumentCard({
  spaceSlug,
  attachment,
  indexBadge,
  onPreview,
}: {
  spaceSlug: string;
  attachment: Attachment;
  indexBadge?: number;
  onPreview: (content: string | null, mode?: "preview" | "code") => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(attachment.size_bytes <= MAX_INLINE_PREVIEW_BYTES);
  const [error, setError] = useState<string | null>(
    attachment.size_bytes > MAX_INLINE_PREVIEW_BYTES ? "File is larger than 1 MB. Download to inspect locally." : null,
  );
  const [viewMode, setViewMode] = useState<"preview" | "code">("preview");
  const url = api.attachmentURL(spaceSlug, attachment.id);
  const md = isMarkdownFile(attachment.name);
  const html = isHtmlFile(attachment.name, attachment.media_type);
  const lang = languageFromPath(attachment.name);

  useEffect(() => {
    if (attachment.size_bytes > MAX_INLINE_PREVIEW_BYTES) {
      setLoading(false);
      setError("File is larger than 1 MB. Download to inspect locally.");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetch(url, { credentials: "include" })
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`Failed to load preview (HTTP ${resp.status})`);
        return resp.text();
      })
      .then((text) => {
        if (!cancelled) setContent(text);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Preview unavailable");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [url, attachment.size_bytes]);

  const preview = content !== null ? truncateInlinePreview(content) : null;
  const [expanded, setExpanded] = useState(true);

  return (
    <div className="@container/file border border-line rounded-container overflow-hidden max-w-[420px] bg-card">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-2.5 py-2">
        <button type="button" title={`Open ${attachment.name}`} aria-label={`Open ${attachment.name}`}
          onClick={() => onPreview(content, viewMode)}
          className="flex min-w-0 flex-1 basis-36 items-center gap-2 text-left group/file">
          <FileBadge file={attachment} />
          <span className="min-w-0">
            <span className="block truncate text-footnote font-semibold text-fg group-hover/file:underline underline-offset-2">{attachment.name}</span>
            <span className="block text-caption text-fg-3">{indexBadge !== undefined && `#${indexBadge} · `}{formatBytes(attachment.size_bytes)}</span>
          </span>
        </button>
        <div className="ml-auto flex items-center gap-0.5 shrink-0">
          {html && content !== null && (
            <div className="p-0.5 rounded-chip bg-subtle border border-line inline-flex items-center">
              <button
                type="button"
                onClick={() => { setViewMode("preview"); setExpanded(true); }}
                className={`h-5 px-1.5 rounded-[4px] text-label font-medium transition-colors ${
                  viewMode === "preview" ? "bg-card text-fg" : "text-fg-3 hover:text-fg"
                }`}
              >
                Preview
              </button>
              <button
                type="button"
                onClick={() => { setViewMode("code"); setExpanded(true); }}
                className={`h-5 px-1.5 rounded-[4px] text-label font-medium inline-flex items-center gap-1 transition-colors ${
                  viewMode === "code" ? "bg-card text-fg" : "text-fg-3 hover:text-fg"
                }`}
              >
                <Code2 className="size-3" />
                Code
              </button>
            </div>
          )}
          <button type="button" aria-label={expanded ? "Collapse preview" : "Show preview"} aria-expanded={expanded}
            title={expanded ? "Collapse preview" : "Show preview"} onClick={() => setExpanded(!expanded)}
            className="size-7 grid place-items-center rounded-control text-fg-3 hover:bg-hover hover:text-fg">
            <ChevronRight className={`size-3.5 transition-transform ${expanded ? "rotate-90" : ""}`} />
          </button>
          <button
            type="button"
            onClick={() => onPreview(content, viewMode)}
            title={`Preview ${attachment.name}`}
            aria-label={`Preview ${attachment.name}`}
            className="size-7 rounded-control text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center transition-colors"
          >
            <Maximize2 className="size-3.5" />
          </button>
          <a
            href={url}
            download={attachment.name}
            title={`Download ${attachment.name}`}
            aria-label={`Download ${attachment.name}`}
            className="size-7 rounded-control text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center justify-center transition-colors"
          >
            <Download className="size-3.5" />
          </a>
        </div>
      </div>
      <div hidden={!expanded} className="border-t border-line">
        {loading ? (
          <div className="px-3.5 py-3 space-y-2">
            <span className="skeleton block h-3 w-3/4" />
            <span className="skeleton block h-3 w-1/2" />
          </div>
        ) : error ? (
          <div className="px-3.5 py-2.5 text-footnote text-fg-3">{error}</div>
        ) : content !== null && html && viewMode === "preview" ? (
          <HtmlPreview title={attachment.name} html={content} className="w-full h-[clamp(148px,56cqw,236px)] border-0 block bg-white" />
        ) : preview ? (
          <div
            className={`max-h-[144px] overflow-hidden bg-subtle/40 ${preview.truncated ? "mask-fade-b" : ""}`}
          >
            {md ? (
              <div className="px-3 py-2.5 text-footnote leading-relaxed text-fg-2 md">
                <MessageBody body={preview.snippet} members={[]} preserveLineBreaks={false} />
              </div>
            ) : (
              <CodeBlock
                code={preview.snippet}
                language={lang}
                bare
                className="!px-3.5 !py-2.5 !text-caption !leading-[1.55]"
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    if (cur.classList.contains("scroll-thin")) return cur;
    const overflowY = window.getComputedStyle(cur).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && cur.scrollHeight > cur.clientHeight) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

/** Renders already-sent attachments: inline images & previewable documents with modal viewers, plus binary downloads. */
export function MessageAttachments({
  spaceSlug,
  attachments,
  showIndexBadges,
  openAttachmentRef,
}: {
  spaceSlug: string;
  attachments?: Attachment[];
  showIndexBadges?: boolean;
  openAttachmentRef?: MutableRefObject<((attachmentID: string) => void) | null>;
}) {
  const [imagePreviewIdx, setImagePreviewIdx] = useState<number | null>(null);
  const [videoPreview, setVideoPreview] = useState<Attachment | null>(null);
  const [docPreview, setDocPreview] = useState<{ attachment: Attachment; content: string | null; mode: "preview" | "code" } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef<{ el: HTMLElement; top: number; atEnd: boolean } | null>(null);
  const wasOpenRef = useRef(false);

  const captureScroll = useCallback(() => {
    const scroller = findScrollContainer(rootRef.current);
    if (!scroller) {
      savedScrollRef.current = null;
      return;
    }
    const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    savedScrollRef.current = {
      el: scroller,
      top: scroller.scrollTop,
      atEnd: dist < 80,
    };
  }, []);

  const blurDialogFocus = useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && active.closest('[role="dialog"]') && typeof active.blur === "function") {
      active.blur();
    }
  }, []);

  const closeImagePreview = useCallback(() => {
    blurDialogFocus();
    setImagePreviewIdx(null);
  }, [blurDialogFocus]);

  const closeVideoPreview = useCallback(() => {
    blurDialogFocus();
    setVideoPreview(null);
  }, [blurDialogFocus]);

  const closeDocPreview = useCallback(() => {
    blurDialogFocus();
    setDocPreview(null);
  }, [blurDialogFocus]);

  const previewOpen = imagePreviewIdx !== null || videoPreview !== null || docPreview !== null;
  useLayoutEffect(() => {
    if (previewOpen) {
      wasOpenRef.current = true;
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const saved = savedScrollRef.current;
    savedScrollRef.current = null;
    if (!saved || !saved.el.isConnected) return;

    // WebKit/WKWebView can reset overflow-y scroll containers to top (0) when a fixed portal unmounts.
    const restore = () => {
      if (!saved.el.isConnected) return;
      const el = saved.el;
      if (saved.atEnd) {
        if (el.scrollHeight - el.scrollTop - el.clientHeight >= 80) {
          el.scrollTop = el.scrollHeight;
        }
      } else if (Math.abs(el.scrollTop - saved.top) > 2) {
        el.scrollTop = saved.top;
      }
    };
    restore();
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      restore();
      raf2 = window.requestAnimationFrame(restore);
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [previewOpen]);

  const images = (attachments ?? []).filter((a) => isImage(a.media_type, a.name));
  const videos = (attachments ?? []).filter((a) => !isImage(a.media_type, a.name) && isVideo(a.media_type, a.name));
  const audios = (attachments ?? []).filter((a) => !isImage(a.media_type, a.name) && !isVideo(a.media_type, a.name) && isAudio(a.media_type, a.name));
  const previewableDocs = (attachments ?? []).filter(
    (a) => !isImage(a.media_type, a.name) && !isVideo(a.media_type, a.name) && !isAudio(a.media_type, a.name) && isPreviewableDocument(a),
  );
  const otherFiles = (attachments ?? []).filter(
    (a) => !isImage(a.media_type, a.name) && !isVideo(a.media_type, a.name) && !isAudio(a.media_type, a.name) && !isPreviewableDocument(a),
  );

  useEffect(() => {
    if (!openAttachmentRef) return;
    openAttachmentRef.current = (attachmentID: string) => {
      const imgIdx = images.findIndex((a) => a.id === attachmentID);
      if (imgIdx >= 0) {
        captureScroll();
        setImagePreviewIdx(imgIdx);
        return;
      }
      const video = videos.find((a) => a.id === attachmentID);
      if (video) {
        captureScroll();
        setVideoPreview(video);
        return;
      }
      const audio = audios.find((a) => a.id === attachmentID);
      if (audio) {
        const audioEl = rootRef.current?.querySelector<HTMLAudioElement>(`[data-audio-attachment-id="${audio.id}"] audio`);
        if (audioEl) {
          audioEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
          if (audioEl.paused) void audioEl.play().catch(() => {});
          else audioEl.pause();
        }
        return;
      }
      const doc = previewableDocs.find((a) => a.id === attachmentID);
      if (doc) {
        captureScroll();
        setDocPreview({ attachment: doc, content: null, mode: "preview" });
        return;
      }
      const other = otherFiles.find((a) => a.id === attachmentID);
      if (other) {
        const a = document.createElement("a");
        a.href = api.attachmentURL(spaceSlug, other.id);
        a.download = other.name;
        a.click();
      }
    };
    return () => {
      openAttachmentRef.current = null;
    };
  }, [openAttachmentRef, spaceSlug, images, videos, audios, previewableDocs, otherFiles, captureScroll]);

  if (!attachments || attachments.length === 0) return null;
  const showIndices = Boolean(showIndexBadges || attachments.length > 1);
  const indexById = new Map<string, number>();
  attachments.forEach((a, i) => {
    indexById.set(a.id, a.index ?? i + 1);
  });

  return (
    <div ref={rootRef} className="mt-2 space-y-2">
      {images.length > 0 && (
        <div data-gallery-count={images.length}
          className={`grid gap-1 max-w-[420px] ${images.length === 1 ? "grid-cols-1" : images.length === 2 || images.length === 4 ? "grid-cols-2" : "grid-cols-3"}`}>
          {images.map((a, idx) => (
            <InlineImage
              grouped={images.length > 1}
              key={a.id}
              spaceSlug={spaceSlug}
              attachment={a}
              indexBadge={showIndices ? indexById.get(a.id) : undefined}
              onPreview={() => {
                captureScroll();
                setImagePreviewIdx(idx);
              }}
            />
          ))}
        </div>
      )}
      {videos.length > 0 && (
        <div className="space-y-2">
          {videos.map((a) => (
            <InlineVideoCard
              key={a.id}
              spaceSlug={spaceSlug}
              attachment={a}
              indexBadge={showIndices ? indexById.get(a.id) : undefined}
              onPreview={() => {
                captureScroll();
                setVideoPreview(a);
              }}
            />
          ))}
        </div>
      )}
      {audios.length > 0 && (
        <div className="space-y-2">
          {audios.map((a) => (
            <InlineAudioCard
              key={a.id}
              spaceSlug={spaceSlug}
              attachment={a}
              indexBadge={showIndices ? indexById.get(a.id) : undefined}
            />
          ))}
        </div>
      )}
      {previewableDocs.length > 0 && (
        <div className="space-y-2">
          {previewableDocs.map((a) => (
            <InlineDocumentCard
              key={a.id}
              spaceSlug={spaceSlug}
              attachment={a}
              indexBadge={showIndices ? indexById.get(a.id) : undefined}
              onPreview={(content, mode = "preview") => {
                captureScroll();
                setDocPreview({ attachment: a, content, mode });
              }}
            />
          ))}
        </div>
      )}
      {otherFiles.length > 0 && (
        <div className="border border-line rounded-container divide-y divide-line overflow-hidden max-w-[420px] bg-card">
          {otherFiles.map((a) => {
            const url = api.attachmentURL(spaceSlug, a.id);
            const idxBadge = showIndices ? indexById.get(a.id) : undefined;
            return (
              <a key={a.id} href={url} download={a.name} title={`Download ${a.name}`} aria-label={`Download ${a.name}`}
                className="flex items-center gap-2 px-2.5 py-2 hover:bg-subtle active:bg-press transition-colors">
                <FileBadge file={a} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-footnote font-medium text-fg">{a.name}</span>
                  <span className="block text-caption text-fg-3">{idxBadge !== undefined && `#${idxBadge} · `}{formatBytes(a.size_bytes)}</span>
                </span>
                <Download className="mx-1.5 size-3.5 shrink-0 text-fg-3" />
              </a>
            );
          })}
        </div>
      )}
      {imagePreviewIdx !== null && (
        <ImageLightbox
          items={images.map((img) => ({
            id: img.id,
            name: img.name,
            url: api.attachmentURL(spaceSlug, img.id),
            sizeBytes: img.size_bytes,
          }))}
          initialIndex={imagePreviewIdx}
          onClose={closeImagePreview}
        />
      )}
      {videoPreview && (
        <VideoPreviewModal
          spaceSlug={spaceSlug}
          attachment={videoPreview}
          onClose={closeVideoPreview}
        />
      )}
      {docPreview && (
        <DocumentPreviewModal
          spaceSlug={spaceSlug}
          attachment={docPreview.attachment}
          initialContent={docPreview.content}
          initialMode={docPreview.mode}
          onClose={closeDocPreview}
        />
      )}
    </div>
  );
}
