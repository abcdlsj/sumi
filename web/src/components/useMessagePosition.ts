import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Message } from "../api";
import { useToast } from "./ui";

export interface MessageFocus {
  id: string;
  seq?: number;
}

interface Bookmark extends MessageFocus {
  offset: number;
  block?: number;
}

// Store positions, never message contents. Entries live only for this app session.
const positions = new Map<string, Bookmark>();
const blocks = ".md p, .md li, .md pre, .md h1, .md h2, .md h3";

function bookmarkAtTop(box: HTMLElement): Bookmark | undefined {
  if (box.scrollHeight - box.scrollTop - box.clientHeight < 80) return;
  const top = box.getBoundingClientRect().top;
  const rows = box.querySelectorAll<HTMLElement>("[data-stream-id]");
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo];
  if (!row) return;
  let el = row;
  let block: number | undefined;
  if (row.getBoundingClientRect().top < top) {
    const parts = row.querySelectorAll<HTMLElement>(blocks);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].getBoundingClientRect().bottom > top) {
        block = i;
        el = parts[i];
        break;
      }
    }
  }
  return { id: row.dataset.streamId!, seq: Number(row.dataset.streamSeq), offset: el.getBoundingClientRect().top - top, block };
}

function findRow(box: HTMLElement, id: string) {
  return Array.from(box.querySelectorAll<HTMLElement>("[data-stream-id]")).find((row) => row.dataset.streamId === id);
}

function restore(box: HTMLElement, row: HTMLElement, mark: Bookmark) {
  const el = mark.block === undefined ? row : row.querySelectorAll<HTMLElement>(blocks)[mark.block] ?? row;
  box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - mark.offset;
}

interface Options {
  scrollRef: RefObject<HTMLDivElement | null>;
  messages?: Message[];
  focus?: MessageFocus;
  ensureSeqLoaded: (seq: number) => Promise<void>;
  remember?: string;
  sync?: (el: HTMLElement) => void;
  failed?: boolean;
}

/** One-shot explicit jumps take priority over the reader's saved place or the default tail. */
export function useMessagePosition({ scrollRef, messages, focus, ensureSeqLoaded, remember, sync, failed }: Options) {
  const toast = useToast();
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [local, setLocal] = useState<MessageFocus>();
  const handled = useRef<MessageFocus | undefined>(undefined);
  const jump = useCallback((id: string, seq?: number) => setLocal({ id, seq }), []);
  const clear = useCallback(() => {
    handled.current = focus;
    setLocal(undefined);
    setHighlighted(null);
  }, [focus]);
  const restored = useRef(false);
  const requested = useRef<MessageFocus | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const mark = useRef<Bookmark | undefined>(undefined);
  const [completed, setCompleted] = useState<{ target: MessageFocus; error?: boolean }>();
  const [saved] = useState(() => remember ? positions.get(remember) : undefined);
  useLayoutEffect(() => () => {
    handled.current = undefined;
    requested.current = undefined;
    restored.current = false;
    window.clearTimeout(timer.current);
  }, []);
  const previousFocus = useRef(focus);
  useLayoutEffect(() => {
    if (previousFocus.current !== focus) {
      previousFocus.current = focus;
      setLocal(undefined);
    }
  }, [focus]);
  const target = local ?? focus ?? (restored.current ? undefined : saved);

  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!target || !box || handled.current === target || (!messages && !failed)) return;
    const row = findRow(box, target.id);
    if (row) {
      handled.current = target;
      restored.current = true;
      if (target === saved) {
        restore(box, row, saved);
      } else {
        row.scrollIntoView?.({ block: "center", behavior: "auto" });
        setHighlighted(target.id);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setHighlighted(null), 2000);
      }
      sync?.(box);
      mark.current = bookmarkAtTop(box);
      return;
    }
    if (target !== completed?.target && target.seq && messages?.length && messages[0].seq > target.seq) {
      if (requested.current !== target) {
        requested.current = target;
        void ensureSeqLoaded(target.seq).then(
          () => setCompleted({ target }),
          () => setCompleted({ target, error: true }),
        );
      }
      return;
    }
    handled.current = target;
    restored.current = true;
    if (target !== saved) toast(failed || (completed?.target === target && completed.error) ? "Couldn't load this message" : "Message unavailable", "error");
  }, [target, messages, completed, saved, scrollRef, sync, ensureSeqLoaded, failed, toast]);

  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!remember || !box || !messages?.length) return;
    let width = box.clientWidth;
    let pending = 0;
    const record = () => {
      if (width === box.clientWidth) mark.current = bookmarkAtTop(box);
    };
    const onScroll = () => {
      if (!pending) pending = requestAnimationFrame(() => { pending = 0; record(); });
    };
    record();
    box.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (!box.clientWidth || width === box.clientWidth) return;
      width = box.clientWidth;
      const m = mark.current;
      const row = m && findRow(box, m.id);
      if (m && row) {
        restore(box, row, m);
        sync?.(box);
      }
    });
    observer?.observe(box);
    return () => {
      observer?.disconnect();
      box.removeEventListener("scroll", onScroll);
      if (pending) cancelAnimationFrame(pending);
      if (box.clientHeight) record();
      positions.delete(remember);
      if (mark.current) positions.set(remember, mark.current);
      if (positions.size > 64) positions.delete(positions.keys().next().value!);
    };
  }, [remember, scrollRef, !!messages?.length, sync]);
  return { highlighted, jump, clear };
}
