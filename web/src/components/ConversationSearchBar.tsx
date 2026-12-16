import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Loader2, Search, X } from "lucide-react";
import { api, formatClock, formatDay, type SearchHit } from "../api";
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
  onQueryChange,
}: {
  spaceSlug: string;
  convID: string;
  placeholder: string;
  open: boolean;
  focusNonce: number;
  compact?: boolean;
  onClose: () => void;
  onJumpToHit: (hit: SearchHit) => void;
  onQueryChange?: (query: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [settledQuery, setSettledQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [resultsOpen, setResultsOpen] = useState(true);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onJumpRef = useRef(onJumpToHit);
  onJumpRef.current = onJumpToHit;
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;

  useEffect(() => {
    onQueryChangeRef.current?.(open ? query.trim() : "");
  }, [open, query]);

  // Reset state when switching conversations or closing.
  useEffect(() => {
    setQuery("");
    setHits([]);
    setSearching(false);
    setSettledQuery("");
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
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setHits([]);
      setSearching(false);
      setSettledQuery("");
      setActiveIndex(-1);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api
        .searchMessages(spaceSlug, q, { conversationID: convID, limit: 50 })
        .then((res) => {
          if (cancelled) return;
          const list = res.hits ?? [];
          setHits(list);
          setSettledQuery(q);
          setSearching(false);
          setResultsOpen(true);
          if (list.length > 0) {
            setActiveIndex(0);
            onJumpRef.current(list[0]);
          } else {
            setActiveIndex(-1);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setHits([]);
          setSettledQuery(q);
          setSearching(false);
          setActiveIndex(-1);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, spaceSlug, convID]);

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

  const trimmed = query.trim();
  const showNoMatches = trimmed.length > 0 && !searching && settledQuery === trimmed && hits.length === 0;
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
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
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
              setHits([]);
              setSettledQuery("");
              setActiveIndex(-1);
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
