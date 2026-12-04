import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export type SendKeyPref = "enter" | "mod_enter";
export type ChannelSortPref = "default" | "unread" | "name";
export type LongMessagesPref = "expanded" | "collapsed";
export type FontFamilyPref = "grotesk" | "system";
export type FontSizePref = "sm" | "md" | "lg" | "xl";
export type SpellCheckPref = "on" | "off";

const SEND_KEY = "sumi.pref.send_key";
const CHANNEL_SORT_KEY = "sumi.pref.channel_sort";
const SIDEBAR_COLLAPSED_KEY = "sumi.pref.sidebar_collapsed";
const TASK_DETAILS_COLLAPSED_KEY = "sumi.pref.task_details_collapsed";
const LAST_LOCATION_KEY = "sumi.pref.last_location";
const LONG_MESSAGES_KEY = "sumi.pref.long_messages";
const FONT_FAMILY_KEY = "sumi.pref.font_family";
const FONT_SIZE_KEY = "sumi.pref.font_size";
const SPELL_CHECK_KEY = "sumi.pref.spell_check";
const EVENT = "sumi:prefs";

export type SavedMainView =
  | { kind: "conversation"; convID: string }
  | { kind: "inbox" }
  | { kind: "tasks" }
  | { kind: "artifacts" }
  | { kind: "admin"; tab: "agents" | "computers" | "people" | "settings" };

interface LastLocationStore {
  spaceSlug?: string;
  views: Record<string, SavedMainView>;
}

const ADMIN_TABS = new Set(["agents", "computers", "people", "settings"]);
let lastLocationMemory: LastLocationStore | null = null;

function isValidSavedView(v: unknown): v is SavedMainView {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (r.kind === "inbox" || r.kind === "tasks" || r.kind === "artifacts") return true;
  if (r.kind === "conversation") return typeof r.convID === "string" && r.convID.length > 0;
  if (r.kind === "admin") return typeof r.tab === "string" && ADMIN_TABS.has(r.tab);
  return false;
}

function loadLastLocation(): LastLocationStore {
  const raw = readLS(LAST_LOCATION_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<LastLocationStore>;
      const views: Record<string, SavedMainView> = {};
      if (parsed && typeof parsed === "object" && parsed.views && typeof parsed.views === "object") {
        for (const [slug, view] of Object.entries(parsed.views)) {
          if (slug && isValidSavedView(view)) views[slug] = view;
        }
      }
      const next: LastLocationStore = {
        spaceSlug: typeof parsed?.spaceSlug === "string" && parsed.spaceSlug ? parsed.spaceSlug : undefined,
        views,
      };
      lastLocationMemory = next;
      return next;
    } catch {
      // ignore corrupted storage
    }
  }
  return lastLocationMemory ? { spaceSlug: lastLocationMemory.spaceSlug, views: { ...lastLocationMemory.views } } : { views: {} };
}

function saveLastLocation(next: LastLocationStore) {
  lastLocationMemory = { spaceSlug: next.spaceSlug, views: { ...next.views } };
  try {
    localStorage.setItem(LAST_LOCATION_KEY, JSON.stringify(lastLocationMemory));
  } catch {
    // ignore storage failures
  }
}

export function readLastSpace(): string {
  return loadLastLocation().spaceSlug ?? "";
}

export function writeLastSpace(spaceSlug: string) {
  if (!spaceSlug) return;
  const cur = loadLastLocation();
  if (cur.spaceSlug === spaceSlug) return;
  saveLastLocation({ ...cur, spaceSlug });
}

export function readLastSpaceView(spaceSlug: string): SavedMainView | null {
  if (!spaceSlug) return null;
  return loadLastLocation().views[spaceSlug] ?? null;
}

export function writeLastSpaceView(spaceSlug: string, view: SavedMainView) {
  if (!spaceSlug) return;
  const cur = loadLastLocation();
  saveLastLocation({
    spaceSlug,
    views: { ...cur.views, [spaceSlug]: view },
  });
}

export function clearLastLocation() {
  lastLocationMemory = null;
  try {
    localStorage.removeItem(LAST_LOCATION_KEY);
  } catch {
    // ignore storage failures
  }
}

const memoryLS = new Map<string, string>();

function readLS(key: string): string | null {
  try {
    const v = window.localStorage?.getItem(key);
    if (v !== null && v !== undefined) return v;
  } catch {
    // ignore storage failures
  }
  return memoryLS.get(key) ?? null;
}

function writeLS(key: string, value: string) {
  memoryLS.set(key, value);
  try {
    window.localStorage?.setItem(key, value);
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new Event(EVENT));
}

export function clearPreferencesForTests() {
  memoryLS.clear();
  try {
    window.localStorage?.clear();
  } catch {
    // ignore storage failures
  }
  syncLongMessagesSnapshot(false);
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function readSendKey(): SendKeyPref {
  return readLS(SEND_KEY) === "enter" ? "enter" : "mod_enter";
}

export function useSendKey(): [SendKeyPref, (next: SendKeyPref) => void] {
  const [pref, setPref] = useState<SendKeyPref>(readSendKey);
  useEffect(() => {
    const sync = () => setPref(readSendKey());
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const update = useCallback((next: SendKeyPref) => {
    setPref(next);
    writeLS(SEND_KEY, next);
  }, []);
  return [pref, update];
}

export function isComposerSendEvent(
  e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } },
  pref: SendKeyPref,
): boolean {
  if (e.key !== "Enter" || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229) return false;
  if (pref === "mod_enter") return e.metaKey || e.ctrlKey;
  return !e.shiftKey && !e.metaKey && !e.ctrlKey;
}

export function useChannelSort(): [ChannelSortPref, (next: ChannelSortPref) => void] {
  const read = (): ChannelSortPref => {
    const v = readLS(CHANNEL_SORT_KEY);
    return v === "unread" || v === "name" ? v : "default";
  };
  const [pref, setPref] = useState<ChannelSortPref>(read);
  const update = useCallback((next: ChannelSortPref) => {
    setPref(next);
    writeLS(CHANNEL_SORT_KEY, next);
  }, []);
  return [pref, update];
}

export function useSidebarCollapsed(): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => readLS(SIDEBAR_COLLAPSED_KEY) === "true");
  const update = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setCollapsed((prev) => {
      const value = typeof next === "function" ? next(prev) : next;
      writeLS(SIDEBAR_COLLAPSED_KEY, value ? "true" : "false");
      return value;
    });
  }, []);
  return [collapsed, update];
}

export function useTaskDetailsCollapsed(): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => readLS(TASK_DETAILS_COLLAPSED_KEY) === "true");
  const update = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setCollapsed((prev) => {
      const value = typeof next === "function" ? next(prev) : next;
      writeLS(TASK_DETAILS_COLLAPSED_KEY, value ? "true" : "false");
      return value;
    });
  }, []);
  return [collapsed, update];
}

let longMessagesVersion = 0;
let longMessagesSnapshot: { pref: LongMessagesPref; version: number } = {
  pref: readLongMessagesPref(),
  version: longMessagesVersion,
};
const longMessagesListeners = new Set<() => void>();
let longMessagesWindowBound = false;

function syncLongMessagesSnapshot(bumpVersion: boolean) {
  if (bumpVersion) longMessagesVersion += 1;
  const next = readLongMessagesPref();
  if (longMessagesSnapshot.pref === next && longMessagesSnapshot.version === longMessagesVersion) return;
  longMessagesSnapshot = { pref: next, version: longMessagesVersion };
  for (const listener of longMessagesListeners) listener();
}

function handleLongMessagesWindowEvent(e: Event) {
  if (e.type === "storage") {
    const se = e as StorageEvent;
    if (se.key && se.key !== LONG_MESSAGES_KEY) return;
    syncLongMessagesSnapshot(true);
    return;
  }
  syncLongMessagesSnapshot(false);
}

function subscribeLongMessages(listener: () => void): () => void {
  longMessagesListeners.add(listener);
  if (!longMessagesWindowBound && typeof window !== "undefined") {
    window.addEventListener(EVENT, handleLongMessagesWindowEvent);
    window.addEventListener("storage", handleLongMessagesWindowEvent);
    longMessagesWindowBound = true;
  }
  return () => {
    longMessagesListeners.delete(listener);
    if (longMessagesListeners.size === 0 && longMessagesWindowBound && typeof window !== "undefined") {
      window.removeEventListener(EVENT, handleLongMessagesWindowEvent);
      window.removeEventListener("storage", handleLongMessagesWindowEvent);
      longMessagesWindowBound = false;
    }
  };
}

function getLongMessagesSnapshot() {
  const cur = readLongMessagesPref();
  if (cur !== longMessagesSnapshot.pref) {
    longMessagesSnapshot = { pref: cur, version: longMessagesVersion };
  }
  return longMessagesSnapshot;
}

export function readLongMessagesPref(): LongMessagesPref {
  return readLS(LONG_MESSAGES_KEY) === "collapsed" ? "collapsed" : "expanded";
}

export function writeLongMessagesPref(next: LongMessagesPref): void {
  longMessagesVersion += 1;
  writeLS(LONG_MESSAGES_KEY, next);
  syncLongMessagesSnapshot(false);
}

export function useLongMessagesPref(): [LongMessagesPref, (next: LongMessagesPref) => void, number] {
  const state = useSyncExternalStore(subscribeLongMessages, getLongMessagesSnapshot, getLongMessagesSnapshot);
  const update = useCallback((next: LongMessagesPref) => {
    writeLongMessagesPref(next);
  }, []);
  return [state.pref, update, state.version];
}

export function readFontFamily(): FontFamilyPref {
  const v = readLS(FONT_FAMILY_KEY);
  return v === "system" ? v : "grotesk";
}

export function applyFontFamily(pref: FontFamilyPref = readFontFamily()): void {
  if (typeof document === "undefined") return;
  if (pref === "grotesk") delete document.documentElement.dataset.font;
  else document.documentElement.dataset.font = pref;
}

export function useFontFamily(): [FontFamilyPref, (next: FontFamilyPref) => void] {
  const [pref, setPref] = useState<FontFamilyPref>(readFontFamily);
  useEffect(() => {
    applyFontFamily(pref);
  }, [pref]);
  useEffect(() => {
    const sync = () => {
      const next = readFontFamily();
      applyFontFamily(next);
      setPref(next);
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const update = useCallback((next: FontFamilyPref) => {
    applyFontFamily(next);
    setPref(next);
    writeLS(FONT_FAMILY_KEY, next);
  }, []);
  return [pref, update];
}

export function readFontSize(): FontSizePref {
  const v = readLS(FONT_SIZE_KEY);
  return v === "sm" || v === "lg" || v === "xl" ? v : "md";
}

export function applyFontSize(pref: FontSizePref = readFontSize()): void {
  if (typeof document === "undefined") return;
  if (pref === "md") delete document.documentElement.dataset.fontSize;
  else document.documentElement.dataset.fontSize = pref;
}

export function useFontSize(): [FontSizePref, (next: FontSizePref) => void] {
  const [pref, setPref] = useState<FontSizePref>(readFontSize);
  useEffect(() => {
    applyFontSize(pref);
  }, [pref]);
  useEffect(() => {
    const sync = () => {
      const next = readFontSize();
      applyFontSize(next);
      setPref(next);
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const update = useCallback((next: FontSizePref) => {
    applyFontSize(next);
    setPref(next);
    writeLS(FONT_SIZE_KEY, next);
  }, []);
  return [pref, update];
}

export function applyTypographyPreferences(): void {
  applyFontFamily();
  applyFontSize();
}

export function readSpellCheck(): SpellCheckPref {
  return readLS(SPELL_CHECK_KEY) === "off" ? "off" : "on";
}

export function applySpellCheck(pref: SpellCheckPref = readSpellCheck()): void {
  if (typeof document === "undefined") return;
  if (pref === "off") {
    document.documentElement.dataset.spellcheck = "off";
    document.documentElement.setAttribute("spellcheck", "false");
  } else {
    delete document.documentElement.dataset.spellcheck;
    document.documentElement.removeAttribute("spellcheck");
  }
}

export function writeSpellCheck(next: SpellCheckPref): void {
  applySpellCheck(next);
  writeLS(SPELL_CHECK_KEY, next);
}

export function useSpellCheck(): [SpellCheckPref, (next: SpellCheckPref) => void] {
  const [pref, setPref] = useState<SpellCheckPref>(readSpellCheck);
  useEffect(() => {
    applySpellCheck(pref);
  }, [pref]);
  useEffect(() => {
    const sync = () => {
      const next = readSpellCheck();
      applySpellCheck(next);
      setPref(next);
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const update = useCallback((next: SpellCheckPref) => {
    applySpellCheck(next);
    setPref(next);
    writeLS(SPELL_CHECK_KEY, next);
  }, []);
  return [pref, update];
}

/** Resolves the React spellCheck prop: explicit overrides (e.g. code/URL inputs) win; otherwise off disables it and on keeps browser defaults. */
export function useSpellCheckAttr(override?: boolean | "true" | "false"): boolean | undefined {
  const [pref] = useSpellCheck();
  if (override !== undefined) return override === true || override === "true";
  return pref === "off" ? false : undefined;
}
