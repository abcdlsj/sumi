import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MessageSquare, Pencil, Quote } from "lucide-react";

export interface SelectionCapture {
  text: string;
  prefix: string;
  suffix: string;
}

/** Formats selected message text as a Markdown blockquote ready to reply under. */
export function formatQuoteMarkdown(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const quoted = normalized
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");
  return `${quoted}\n\n`;
}

/** Appends a formatted blockquote onto an existing composer draft with clean spacing. */
export function appendQuoteToDraft(current: string, selectedText: string): string {
  const block = formatQuoteMarkdown(selectedText);
  if (!block) return current;
  if (!current.trim()) return block;
  const trimmedEnd = current.replace(/\s+$/, "");
  return `${trimmedEnd}\n\n${block}`;
}

function closestQuoteSource(node: Node | null): HTMLElement | null {
  if (!node) return null;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  return el?.closest<HTMLElement>('[data-quote-source="true"]') ?? null;
}

function extractSelectionContext(source: HTMLElement, range: Range, contextLen = 32): { prefix: string; suffix: string } {
  try {
    const beforeRange = document.createRange();
    beforeRange.selectNodeContents(source);
    beforeRange.setEnd(range.startContainer, range.startOffset);
    const beforeText = beforeRange.toString();

    const afterRange = document.createRange();
    afterRange.selectNodeContents(source);
    afterRange.setStart(range.endContainer, range.endOffset);
    const afterText = afterRange.toString();

    return {
      prefix: beforeText.slice(-contextLen),
      suffix: afterText.slice(0, contextLen),
    };
  } catch {
    return { prefix: "", suffix: "" };
  }
}

interface QuoteAnchor {
  capture: SelectionCapture;
  messageID?: string;
  rect: DOMRect;
}

/**
 * Floating selection action bar that appears when the user selects text inside any
 * `[data-quote-source="true"]` element within `containerRef`.
 */
export function SelectionQuotePopover({
  containerRef,
  onQuote,
  onAnnotate,
  onEdit,
  disabled = false,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onQuote: (selectedText: string, messageID?: string) => void;
  onAnnotate?: (selection: SelectionCapture) => void;
  onEdit?: (selection: SelectionCapture) => void;
  disabled?: boolean;
}) {
  const [anchor, setAnchor] = useState<QuoteAnchor | null>(null);

  const toolbarRef = useRef<HTMLDivElement>(null);

  // Measure outside the document's wrapping and clipping context, including in a narrow side pane.
  useLayoutEffect(() => {
    const node = toolbarRef.current;
    if (!node || !anchor) return;
    const place = () => {
      const view = window.visualViewport;
      const left = (view?.offsetLeft ?? 0) + 8;
      const top = (view?.offsetTop ?? 0) + 8;
      const right = left + (view?.width ?? window.innerWidth) - 16;
      const bottom = top + (view?.height ?? window.innerHeight) - 16;
      const { width, height } = node.getBoundingClientRect();
      const { rect } = anchor;
      const x = rect.left + (rect.width - width) / 2;
      const above = rect.top - height - 8;
      node.style.left = Math.max(left, Math.min(x, right - width)) + "px";
      node.style.top = Math.max(top, Math.min(above >= top ? above : rect.bottom + 8, bottom - height)) + "px";
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(node);
    window.visualViewport?.addEventListener("resize", place);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.visualViewport?.removeEventListener("resize", place);
      window.removeEventListener("resize", place);
    };
  }, [anchor]);

  const updateFromSelection = useCallback(() => {
    if (disabled) {
      setAnchor(null);
      return;
    }
    const container = containerRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setAnchor(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setAnchor(null);
      return;
    }
    const startSource = closestQuoteSource(sel.anchorNode);
    const endSource = closestQuoteSource(sel.focusNode);
    if (!startSource || !endSource || !container.contains(startSource) || !container.contains(endSource)) {
      setAnchor(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setAnchor(null);
      return;
    }
    const ctx = extractSelectionContext(startSource, range);
    const messageID = startSource === endSource ? startSource.closest<HTMLElement>("[data-message-id]")?.dataset.messageId : undefined;
    setAnchor({ capture: { text, prefix: ctx.prefix, suffix: ctx.suffix }, messageID, rect });
  }, [containerRef, disabled]);

  useEffect(() => {
    const onMouseUp = () => {
      // Let the browser finalize selection geometry on the next microtask.
      queueMicrotask(updateFromSelection);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAnchor(null);
        return;
      }
      if (e.shiftKey || e.key.startsWith("Arrow")) {
        updateFromSelection();
      }
    };
    let pending: number | undefined;
    const onSelectionChange = () => {
      window.clearTimeout(pending);
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setAnchor(null);
      } else if (window.matchMedia?.("(pointer: coarse)").matches) {
        pending = window.setTimeout(updateFromSelection, 130);
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && toolbarRef.current?.contains(event.target)) return;
      window.clearTimeout(pending);
      setAnchor(null);
    };

    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("scroll", onScroll, true);
      window.clearTimeout(pending);
    };
  }, [containerRef, updateFromSelection]);

  if (!anchor) return null;

  function trigger(fn: (capture: SelectionCapture) => void) {
    if (!anchor) return;
    const cap = anchor.capture;
    setAnchor(null);
    window.getSelection()?.removeAllRanges();
    fn(cap);
  }

  return createPortal(
    <div
      ref={toolbarRef}
      role="group"
      aria-label="Selection actions"
      className="selection-actions animate-fade-in"
      onMouseDown={(e) => e.preventDefault()}
    >
      {onAnnotate && (
        <button type="button" aria-label="Annotate selection" onClick={() => trigger(onAnnotate)}>
          <MessageSquare /><span>Annotate</span>
        </button>
      )}
      {onEdit && (
        <button type="button" aria-label="Edit selection" onClick={() => trigger(onEdit)}>
          <Pencil /><span>Edit</span>
        </button>
      )}
      <button type="button" aria-label="Quote selection"
        onClick={() => trigger(({ text }) => anchor.messageID ? onQuote(text, anchor.messageID) : onQuote(text))}>
        <Quote /><span>Quote</span>
      </button>
    </div>,
    document.body,
  );
}
