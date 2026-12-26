import { useSearchResults } from "./useSearchResults";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Loader2, Search, X } from "lucide-react";
import { formatClock, formatDay, type SearchHit } from "../api";
import { IconButton } from "./ui";

function HighlightSnippet({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(q.toLowerCase());
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-accent-soft text-accent-text rounded-[2px] px-0.5 font-medium">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return formatClock(iso);
  return formatDay(iso);
}

export function ConversationSearchBar({
  spaceSlug,
  convID,
  placeholder,
  open,
  focusNonce,
  compact = false,
  onClose,
  onJumpToHit,
  onClear,
}: {
  spaceSlug: string;
  convID: string;
  placeholder: string;
  open: boolean;
  focusNonce: number;
  compact?: boolean;
  onClose: () => void;
  onJumpToHit: (hit: SearchHit) => void;
  onClear?: () => void;
}) {
  const [query, setQuery] = useState("");
  const results = useSearchResults({ open, spaceSlug, term: query.trim(), channelID: convID, local: true });
  const { hits, searching } = results;
  const [activeIndex, setActiveIndex] = useState(-1);
  const [resultsOpen, setResultsOpen] = useState(true);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onClearRef = useRef(onClear);
  onClearRef.current = onClear;

  // Reset state when switching conversations or closing.
  useEffect(() => {
    setQuery("");
    setActiveIndex(-1);
    setResultsOpen(true);
  }, [convID]);

  useEffect(() => {
    if (!open) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [open, focusNonce]);

  useEffect(() => {
    setActiveIndex(-1);
    setResultsOpen(true);
    if (open && !query.trim()) onClearRef.current?.();
  }, [query, open]);

  useEffect(() => {
    if (activeIndex < 0) return;
    rowRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  if (!open) return null;

  const selectIndex = (nextIdx: number) => {
    if (hits.length === 0) return;
    const wrapped = (nextIdx + hits.length) % hits.length;
    setActiveIndex(wrapped);
    onJumpToHit(hits[wrapped]);
  };

  results.onReady.current = () => selectIndex(0);
  const trimmed = query.trim();
  const showNoMatches = trimmed.length > 0 && !searching && !results.failed && hits.length === 0;
  const showList = resultsOpen && trimmed.length > 0 && hits.length > 0;

  return (
    <div
      role="search"
      aria-label="Search in conversation"
      className="shrink-0 border-b border-line bg-panel z-10"
    >
      <div className={`h-10 ${compact ? "px-3" : "px-5"} flex items-center gap-2`}>
        <Search className="size-3.5 text-fg-4 shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setResultsOpen(true);
          }}
          onCompositionStart={results.cancelEnter}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              if (searching) return results.waitForEnter();
              if (hits.length === 0) return;
              if (activeIndex < 0) {
                selectIndex(0);
              } else {
                selectIndex(e.shiftKey ? activeIndex - 1 : activeIndex + 1);
              }
              return;
            }
            if (e.key === "ArrowDown") {
              if (hits.length === 0) return;
              e.preventDefault();
              selectIndex(activeIndex < 0 ? 0 : activeIndex + 1);
              return;
            }
            if (e.key === "ArrowUp") {
              if (hits.length === 0) return;
              e.preventDefault();
              selectIndex(activeIndex < 0 ? hits.length - 1 : activeIndex - 1);
            }
          }}
          placeholder={placeholder}
          aria-label="Search messages in conversation"
          className="flex-1 min-w-0 bg-transparent text-callout text-fg placeholder:text-fg-4 focus:outline-none"
        />
        {searching && <Loader2 className="size-3.5 animate-spin text-fg-4 shrink-0" aria-label="Searching" />}
        {!searching && hits.length > 0 && (
          <button
            type="button"
            onClick={() => setResultsOpen((v) => !v)}
            title={resultsOpen ? "Hide match list" : "Show match list"}
            className="text-caption tabular text-fg-3 hover:text-fg px-1.5 h-6 rounded-control hover:bg-hover transition-colors shrink-0"
          >
            {activeIndex >= 0 ? `${activeIndex + 1} / ${hits.length}` : `${hits.length}`}
          </button>
        )}
        {showNoMatches && (
          <span className="text-caption text-fg-4 shrink-0">No matches</span>
        )}
        {query && (
          <IconButton
            className="size-6"
            label="Clear search"
            onClick={() => {
              setQuery("");
              setActiveIndex(-1);
              onClearRef.current?.();
              inputRef.current?.focus();
            }}
          >
            <X />
          </IconButton>
        )}
        <div className="flex items-center gap-0.5 shrink-0 border-l border-line pl-1.5">
          <IconButton
            className="size-6"
            label="Previous match (Shift+Enter)"
            disabled={hits.length === 0}
            onClick={() => selectIndex(activeIndex < 0 ? hits.length - 1 : activeIndex - 1)}
          >
            <ChevronUp />
          </IconButton>
          <IconButton
            className="size-6"
            label="Next match (Enter)"
            disabled={hits.length === 0}
            onClick={() => selectIndex(activeIndex < 0 ? 0 : activeIndex + 1)}
          >
            <ChevronDown />
          </IconButton>
          <IconButton className="size-6" label="Close search (Esc)" onClick={onClose}>
            <X />
          </IconButton>
        </div>
      </div>
      {results.failed && (
        <div role="alert" className="px-4 pb-2 flex items-center gap-2 text-footnote text-fg-2">
          Search failed.
          <button type="button" className="font-semibold text-accent-text hover:underline" onClick={results.retry}>Retry</button>
        </div>
      )}
      {showList && (
        <div
          role="listbox"
          aria-label="Search matches"
          className="max-h-48 overflow-y-auto border-t border-line bg-card/70 divide-y divide-line/60"
        >
          {hits.map((hit, i) => {
            const active = i === activeIndex;
            return (
              <button
                key={hit.message_id}
                ref={(el) => {
                  rowRefs.current[i] = el;
                }}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  setActiveIndex(i);
                  onJumpToHit(hit);
                }}
                className={`w-full ${compact ? "px-3" : "px-5"} py-1.5 text-left flex items-baseline gap-2.5 text-footnote transition-colors ${
                  active ? "bg-subtle text-fg" : "text-fg-2 hover:bg-hover"
                }`}
              >
                <span className="font-medium text-fg shrink-0 max-w-[120px] truncate">{hit.author_display_name}</span>
                <span className="flex-1 min-w-0 truncate text-fg-3">
                  <HighlightSnippet text={hit.snippet} query={query} />
                </span>
                <span className="text-caption tabular text-fg-4 shrink-0">{shortTime(hit.created_at)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
