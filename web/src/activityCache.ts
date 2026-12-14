import type { AgentActivityStep } from "./api";

const STORAGE_KEY = "sumi:activity-cache:v1";
export const MAX_STEPS_PER_AGENT = 100;
const MAX_CACHED_AGENTS = 24;

export interface CachedAgentActivity {
  steps: AgentActivityStep[];
  focusLabel?: string;
  updatedAt: number;
}

type CacheStore = Record<string, CachedAgentActivity>;

const memoryStore: CacheStore = {};

function cacheKey(spaceSlug: string, memberID: string): string {
  return `${spaceSlug}:${memberID}`;
}

function readStore(): CacheStore {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...memoryStore };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...memoryStore };
    return { ...memoryStore, ...(parsed as CacheStore) };
  } catch {
    return { ...memoryStore };
  }
}

function writeStore(store: CacheStore): void {
  const entries = Object.entries(store);
  if (entries.length > MAX_CACHED_AGENTS) {
    entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
    store = Object.fromEntries(entries.slice(0, MAX_CACHED_AGENTS));
  }
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
  Object.assign(memoryStore, store);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore quota or storage access errors.
  }
}

export function mergeAgentActivitySteps(existing: AgentActivityStep[], incoming: AgentActivityStep[]): AgentActivityStep[] {
  if (incoming.length === 0) return existing;
  const out = existing.slice();
  for (const step of incoming) {
    const idx = step.id ? out.findIndex((s) => s.id && s.id === step.id) : -1;
    if (idx >= 0) {
      out[idx] = { ...out[idx], ...step };
    } else {
      out.push(step);
    }
  }
  return out.length > MAX_STEPS_PER_AGENT ? out.slice(-MAX_STEPS_PER_AGENT) : out;
}

export function readAgentActivityCache(spaceSlug: string, memberID: string): CachedAgentActivity | null {
  if (!spaceSlug || !memberID) return null;
  const entry = readStore()[cacheKey(spaceSlug, memberID)];
  if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) return null;
  return entry;
}

export function recordAgentActivityCache(
  spaceSlug: string,
  memberID: string,
  update: { steps?: AgentActivityStep[]; focusLabel?: string; working: boolean },
): void {
  if (!spaceSlug || !memberID) return;
  const store = readStore();
  const key = cacheKey(spaceSlug, memberID);
  const prev = store[key];
  const incoming = update.steps ?? [];
  if (incoming.length === 0 && !prev) return;

  let merged = mergeAgentActivitySteps(prev?.steps ?? [], incoming);
  if (!update.working) {
    merged = merged.map((s) => (s.status === "running" ? { ...s, status: "done" } : s));
  }
  if (merged.length === 0) return;

  store[key] = {
    steps: merged,
    focusLabel: update.focusLabel || prev?.focusLabel,
    updatedAt: Date.now(),
  };
  writeStore(store);
}

export function clearAgentActivityCache(spaceSlug: string, memberID: string): void {
  if (!spaceSlug || !memberID) return;
  const store = readStore();
  const key = cacheKey(spaceSlug, memberID);
  if (!(key in store)) return;
  delete store[key];
  writeStore(store);
}

export function clearAllActivityCacheForTests(): void {
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage access errors in headless tests.
  }
}
