import { useCallback, useEffect, useState, type RefObject } from "react";
import { Quote } from "lucide-react";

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

interface QuoteAnchor {
  text: string;
  x: number;
  y: number;
  below: boolean;
}

/**
 * Floating "Quote" pill that appears when the user selects text inside any
 * `[data-quote-source="true"]` element within `containerRef`.
 */
export function SelectionQuotePopover({
  containerRef,
  onQuote,
  disabled = false,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onQuote: (selectedText: string) => void;
  disabled?: boolean;
}) {
  const [anchor, setAnchor] = useState<QuoteAnchor | null>(null);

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
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setAnchor(null);
      return;
    }
    const vw = window.innerWidth || 1280;
    const x = Math.max(64, Math.min(vw - 64, rect.left + rect.width / 2));
    const below = rect.top < 56;
    const y = below ? rect.bottom + 8 : rect.top - 8;
    setAnchor({ text, x, y, below });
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
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setAnchor(null);
      }
    };
    const onScroll = () => setAnchor(null);

    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    const container = containerRef.current;
    container?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      container?.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, updateFromSelection]);

  if (!anchor) return null;

  return (
    <div
      style={{
        left: `${anchor.x}px`,
        top: `${anchor.y}px`,
        transform: anchor.below ? "translate(-50%, 0)" : "translate(-50%, -100%)",
      }}
      className="fixed z-40 pointer-events-auto animate-fade-in"
    >
      <button
        type="button"
        aria-label="Quote selection"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          const text = anchor.text;
          setAnchor(null);
          window.getSelection()?.removeAllRanges();
          onQuote(text);
        }}
        className="h-8 px-2.5 rounded-control bg-card hover:bg-subtle border border-line-strong shadow-float text-footnote font-medium text-fg inline-flex items-center gap-1.5 transition-colors"
      >
        <Quote className="size-3.5 text-accent-text" />
        <span>Quote</span>
      </button>
    </div>
  );
}
