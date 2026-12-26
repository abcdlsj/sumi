import { useEffect, useState } from "react";
import { maxQuotes, type DraftQuote } from "./messageQuote";
import type { Attachment } from "./api";

export interface ComposerDraft {
  text: string;
  replyTo: string | null;
  attachments?: Attachment[];
  quotes?: DraftQuote[];
  passages?: string[];
}

function sanitizeAttachments(raw: unknown): Attachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Attachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id || typeof rec.name !== "string") continue;
    out.push({
      id: rec.id,
      index: typeof rec.index === "number" ? rec.index : undefined,
      space_id: typeof rec.space_id === "string" ? rec.space_id : "",
      uploader_member_id: typeof rec.uploader_member_id === "string" ? rec.uploader_member_id : "",
      name: rec.name,
      media_type: typeof rec.media_type === "string" ? rec.media_type : "application/octet-stream",
      size_bytes: typeof rec.size_bytes === "number" ? rec.size_bytes : 0,
      message_id: typeof rec.message_id === "string" ? rec.message_id : undefined,
      created_at: typeof rec.created_at === "string" ? rec.created_at : "",
    });
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeDraft(convID: string, d: ComposerDraft): ComposerDraft {
  const draft: ComposerDraft = { text: d.text, replyTo: typeof d.replyTo === "string" ? d.replyTo : null };
  const attachments = sanitizeAttachments(d.attachments);
  if (attachments) draft.attachments = attachments;
  if (convID.startsWith("artifact:") && Array.isArray(d.passages)) {
    const passages = d.passages.filter((v) => typeof v === "string" && v.trim());
    if (passages.length) draft.passages = passages;
  }
  if (Array.isArray(d.quotes)) {
    const quotes = d.quotes.filter((q) => q?.kind === "message" && q.conversation_id === convID &&
      typeof q.id === "string" && Number.isSafeInteger(q.seq) && q.seq > 0 &&
      typeof q.excerpt === "string" && (!q.quote_range || (Array.isArray(q.quote_range) &&
        q.quote_range.length === 2 && q.quote_range.every(Number.isSafeInteger)))).slice(0, maxQuotes);
    if (quotes.length) draft.quotes = quotes;
  }
  return draft;
}

function hasDraftContent(d?: ComposerDraft | null): boolean {
  return Boolean(d && (d.text.trim() || d.passages?.length || d.quotes?.length || d.replyTo || (d.attachments && d.attachments.length > 0)));
}

function hasDraftBadgeContent(d?: ComposerDraft | null): boolean {
  return Boolean(d && (d.text.trim() || d.passages?.length || d.quotes?.length || (d.attachments && d.attachments.length > 0)));
}

const STORAGE_KEY = "sumi.drafts.v1";
const EVENT = "sumi:drafts";
const memory = new Map<string, ComposerDraft>();

function loadAll(): Record<string, ComposerDraft> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, ComposerDraft>;
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // Fallback to in-memory map when localStorage is unavailable.
  }
  const out: Record<string, ComposerDraft> = {};
  for (const [k, v] of memory) out[k] = v;
  return out;
}

function saveAll(all: Record<string, ComposerDraft>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage quota / private mode failures
  }
}

export function readDraft(convID: string): ComposerDraft | undefined {
  const mem = memory.get(convID);
  if (mem) return mem;
  const stored = loadAll()[convID];
  if (stored) {
    const draft = normalizeDraft(convID, stored);
    memory.set(convID, draft);
    return draft;
  }
  return undefined;
}

export function writeDraft(convID: string, draft: ComposerDraft) {
  const normalized = normalizeDraft(convID, draft);
  const empty = !hasDraftContent(normalized);
  const prev = memory.get(convID);
  const hadDraft = hasDraftContent(prev);
  const hadBadge = hasDraftBadgeContent(prev);
  const hasBadge = hasDraftBadgeContent(normalized);
  if (empty) {
    memory.delete(convID);
    const all = loadAll();
    if (!(convID in all)) {
      if (hadDraft || hadBadge) window.dispatchEvent(new Event(EVENT));
      return;
    }
    delete all[convID];
    saveAll(all);
  } else {
    memory.set(convID, normalized);
    const all = loadAll();
    all[convID] = normalized;
    saveAll(all);
  }
  if (hadDraft !== !empty || hadBadge !== hasBadge) {
    window.dispatchEvent(new Event(EVENT));
  }
}

export function clearAllDraftsForTests() {
  memory.clear();
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** Returns a snapshot of all non-empty unsaved composer drafts for update handoff. */
export function readAllDrafts(): Record<string, ComposerDraft> {
  const merged: Record<string, ComposerDraft> = { ...loadAll() };
  for (const [id, d] of memory) {
    merged[id] = d;
  }
  const out: Record<string, ComposerDraft> = {};
  for (const [id, d] of Object.entries(merged)) {
    if (!d || typeof d.text !== "string") continue;
    const draft = normalizeDraft(id, d);
    if (hasDraftContent(draft)) out[id] = draft;
  }
  return out;
}

/** Merges restored drafts from an update handoff without discarding any newer local edits. */
export function restoreDrafts(drafts: Record<string, ComposerDraft>): void {
  const entries = Object.entries(drafts);
  if (entries.length === 0) return;
  const all = loadAll();
  let changed = false;
  for (const [convID, d] of entries) {
    if (!convID || !d || typeof d.text !== "string") continue;
    const restored = normalizeDraft(convID, d);
    if (!hasDraftContent(restored) || hasDraftContent(memory.get(convID) ?? all[convID])) continue;
    memory.set(convID, restored);
    all[convID] = restored;
    changed = true;
  }
  if (changed) {
    saveAll(all);
    window.dispatchEvent(new Event(EVENT));
  }
}

/** Reactive set of conversation IDs that currently hold a non-empty unsaved text or attachment draft. */
export function useDraftConvIDs(): Set<string> {
  const compute = () => {
    const all = loadAll();
    const ids = new Set<string>();
    for (const [id, d] of Object.entries(all)) {
      if (hasDraftBadgeContent(d)) ids.add(id);
    }
    for (const [id, d] of memory) {
      if (hasDraftBadgeContent(d)) ids.add(id);
      else ids.delete(id);
    }
    return ids;
  };
  const [ids, setIds] = useState<Set<string>>(compute);
  useEffect(() => {
    const sync = () => setIds(compute());
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return ids;
}
