import { useEffect, useRef, useState } from "react";
import { api, type ArtifactSearchHit, type SearchHit } from "../api";

type Results = { hits: SearchHit[]; artifacts: ArtifactSearchHit[] };
const empty: Results = { hits: [], artifacts: [] };

interface SearchOptions {
  open: boolean;
  spaceSlug?: string;
  term: string;
  scope?: "all" | "messages" | "artifacts" | "jump";
  channelID?: string;
  authorID?: string;
  local?: boolean;
}

// Invalidate results at render time, before even the debounce timer starts.
export function useSearchResults({ open, spaceSlug, term, scope = "all", channelID, authorID, local }: SearchOptions) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ key: string; results: Results; failed?: boolean }>();
  const cache = useRef(new Map<string, Results>());
  const enter = useRef<string | null>(null);
  const enabled = open && !!spaceSlug && scope !== "jump" && term.length >= (local ? 1 : 2);
  const key = enabled ? JSON.stringify([spaceSlug, term, scope, channelID, authorID, attempt]) : "";
  const active = key && settled?.key === key ? settled : undefined;
  const searching = !!key && !active;

  useEffect(() => {
    if (!open) cache.current.clear();
    if (!key || !spaceSlug || scope === "jump") {
      enter.current = null;
      setSettled(undefined);
      return;
    }
    const cached = cache.current.get(key);
    if (cached) {
      setSettled({ key, results: cached });
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.searchMessages(spaceSlug, term, {
          limit: local ? 50 : 8,
          ...(channelID && { conversationID: channelID }),
          ...(authorID && scope !== "artifacts" && { authorMemberID: authorID }),
          ...(scope !== "all" && { scope }),
        });
        if (cancelled) return;
        const results = {
          hits: scope === "artifacts" ? [] : res.hits ?? [],
          artifacts: scope === "messages" ? [] : res.artifacts ?? [],
        };
        if (!local) cache.current.set(key, results);
        setSettled({ key, results });
      } catch {
        if (!cancelled) setSettled({ key, results: empty, failed: true });
      }
    }, local ? 150 : 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [key, open, spaceSlug, term, scope, channelID, authorID, local]);

  // Only explicit Enter may jump after a pending request. Typing alone must never scroll.
  const onReady = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (enter.current !== key) enter.current = null;
    if (enter.current && !searching) {
      enter.current = null;
      if (active && !active.failed) onReady.current?.();
    }
  }, [key, searching, active]);

  return {
    ...(active?.results ?? empty),
    searching,
    failed: !!active?.failed,
    retry: () => setAttempt((v) => v + 1),
    onReady,
    waitForEnter: () => { enter.current = key; },
    cancelEnter: () => { enter.current = null; },
  };
}
