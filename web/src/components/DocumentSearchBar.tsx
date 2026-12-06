import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { IconButton } from "./ui";

export interface DocumentSearchState {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  matchCount: number;
  activeIndex: number;
  focusNonce: number;
  setQuery: (q: string) => void;
  toggleCaseSensitive: () => void;
  openSearch: () => void;
  closeSearch: () => void;
  goNext: () => void;
  goPrev: () => void;
}

/**
 * Shared in-document text search state for preview modals (attachments and local files).
 * Counts and scrolls `mark[data-doc-search-match]` elements rendered by CodeBlock / MessageBody.
 */
export function useDocumentSearch({
  enabled,
  containerRef,
  contentKey,
  onBeforeOpen,
}: {
  enabled: boolean;
  containerRef: RefObject<HTMLElement | null>;
  contentKey: string;
  onBeforeOpen?: () => void;
}): DocumentSearchState {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [focusNonce, setFocusNonce] = useState(0);

  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const onBeforeOpenRef = useRef(onBeforeOpen);
  onBeforeOpenRef.current = onBeforeOpen;

  const openSearch = useCallback(() => {
    if (!enabled) return;
    onBeforeOpenRef.current?.();
    setOpen(true);
    setFocusNonce((n) => n + 1);
  }, [enabled]);

  const closeSearch = useCallback(() => {
    setOpen(false);
    setQuery("");
    setMatchCount(0);
    setActiveIndex(-1);
  }, []);

  const toggleCaseSensitive = useCallback(() => {
    setCaseSensitive((v) => !v);
  }, []);

  const goNext = useCallback(() => {
    setActiveIndex((prev) => {
      if (matchCount === 0) return -1;
      return prev < 0 ? 0 : (prev + 1) % matchCount;
    });
  }, [matchCount]);

  const goPrev = useCallback(() => {
    setActiveIndex((prev) => {
      if (matchCount === 0) return -1;
      return prev < 0 ? matchCount - 1 : (prev - 1 + matchCount) % matchCount;
    });
  }, [matchCount]);

  // Capture Cmd/Ctrl+F and desktop shell's `sumi:open-search` while this preview modal is active.
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        openSearch();
      }
    };
    const onOpenSearchEvent = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      openSearch();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("sumi:open-search", onOpenSearchEvent, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("sumi:open-search", onOpenSearchEvent, true);
    };
  }, [enabled, openSearch]);

  const activeQuery = open ? query : "";

  const applyActiveMark = useCallback(
    (idx: number, shouldScroll: boolean) => {
      const root = containerRef.current;
      if (!root) return;
      const marks = root.querySelectorAll<HTMLElement>("mark[data-doc-search-match]");
      marks.forEach((m, i) => {
        if (i === idx) {
          m.dataset.active = "true";
        } else if ("active" in m.dataset) {
          delete m.dataset.active;
        }
      });
      if (shouldScroll && idx >= 0 && idx < marks.length) {
        marks[idx]?.scrollIntoView?.({ block: "center", inline: "nearest" });
      }
    },
    [containerRef],
  );

  // Recount matches whenever query, case sensitivity, or rendered content changes.
  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root || !activeQuery) {
      setMatchCount(0);
      setActiveIndex(-1);
      return;
    }
    const syncMarks = () => {
      const marks = root.querySelectorAll<HTMLElement>("mark[data-doc-search-match]");
      const count = marks.length;
      setMatchCount(count);
      const nextIdx = count === 0 ? -1 : activeIndexRef.current >= 0 && activeIndexRef.current < count ? activeIndexRef.current : 0;
      if (nextIdx !== activeIndexRef.current) {
        activeIndexRef.current = nextIdx;
        setActiveIndex(nextIdx);
      }
      applyActiveMark(nextIdx, false);
    };
    syncMarks();

    // Keep active highlight in sync if Shiki finishes async syntax highlighting while search is open.
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => {
      syncMarks();
    });
    obs.observe(root, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [activeQuery, caseSensitive, contentKey, containerRef, applyActiveMark]);

  // Highlight and scroll to the active match whenever activeIndex changes.
  useLayoutEffect(() => {
    if (!activeQuery || matchCount === 0 || activeIndex < 0) return;
    applyActiveMark(activeIndex, true);
  }, [activeIndex, matchCount, activeQuery, applyActiveMark]);

  return {
    open,
    query,
    caseSensitive,
    matchCount,
    activeIndex,
    focusNonce,
    setQuery,
    toggleCaseSensitive,
    openSearch,
    closeSearch,
    goNext,
    goPrev,
  };
}

export function DocumentSearchBar({
  search,
  placeholder = "Find in file…",
}: {
  search: DocumentSearchState;
  placeholder?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!search.open) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [search.open, search.focusNonce]);

  if (!search.open) return null;

  const hasQuery = search.query.length > 0;
  const noMatches = hasQuery && search.matchCount === 0;

  return (
    <div
      role="search"
      aria-label="Search in file"
      className="h-10 px-4 border-b border-line bg-panel flex items-center gap-2 shrink-0"
    >
      <Search className="size-3.5 text-fg-4 shrink-0" />
      <input
        ref={inputRef}
        type="text"
        value={search.query}
        onChange={(e) => search.setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            search.closeSearch();
            return;
          }
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) search.goPrev();
            else search.goNext();
          }
        }}
        placeholder={placeholder}
        aria-label="Find in file"
        className="flex-1 min-w-0 bg-transparent text-callout text-fg placeholder:text-fg-4 focus:outline-none"
      />
      {hasQuery && search.matchCount > 0 && (
        <span className="text-caption tabular text-fg-3 px-1 shrink-0" aria-live="polite">
          {search.activeIndex >= 0 ? `${search.activeIndex + 1} / ${search.matchCount}` : `${search.matchCount}`}
        </span>
      )}
      {noMatches && (
        <span className="text-caption text-fg-4 shrink-0" aria-live="polite">
          No matches
        </span>
      )}
      {hasQuery && (
        <IconButton
          className="size-6"
          label="Clear search"
          onClick={() => {
            search.setQuery("");
            inputRef.current?.focus();
          }}
        >
          <X />
        </IconButton>
      )}
      <button
        type="button"
        onClick={search.toggleCaseSensitive}
        aria-pressed={search.caseSensitive}
        aria-label="Match case"
        title="Match case"
        className={`h-6 px-1.5 rounded-control font-mono text-caption font-medium border transition-colors shrink-0 ${
          search.caseSensitive
            ? "bg-subtle text-fg border-line-strong/80"
            : "border-transparent text-fg-3 hover:text-fg hover:bg-hover"
        }`}
      >
        Aa
      </button>
      <div className="flex items-center gap-0.5 shrink-0 border-l border-line pl-1.5">
        <IconButton
          className="size-6"
          label="Previous match (Shift+Enter)"
          disabled={search.matchCount === 0}
          onClick={search.goPrev}
        >
          <ChevronUp />
        </IconButton>
        <IconButton
          className="size-6"
          label="Next match (Enter)"
          disabled={search.matchCount === 0}
          onClick={search.goNext}
        >
          <ChevronDown />
        </IconButton>
        <IconButton className="size-6" label="Close search (Esc)" onClick={search.closeSearch}>
          <X />
        </IconButton>
      </div>
    </div>
  );
}
