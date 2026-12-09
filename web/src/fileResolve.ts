import { useEffect, useMemo, useState } from "react";
import { api, type ResolvedAgentFile } from "./api";

export interface FileResolveContext {
  spaceSlug: string;
  agentID: string;
}

interface CacheEntry {
  value: ResolvedAgentFile;
  expiresAt: number;
}

const FOUND_TTL_MS = 60_000;
const MISS_TTL_MS = 20_000;
const ERROR_TTL_MS = 10_000;
const CACHE_MAX = 2000;
const BATCH_DELAY_MS = 16;
const MAX_BATCH_PATHS = 64;

const cache = new Map<string, CacheEntry>();

function makeDirSig(localDirs: string[]): string {
  if (localDirs.length === 0) return "";
  return Array.from(new Set(localDirs)).sort().join("\u0002");
}

function makeCacheKey(spaceSlug: string, agentID: string, dirSig: string, path: string): string {
  return `${spaceSlug}\u0001${agentID}\u0001${dirSig}\u0001${path}`;
}

function getCached(key: string, now: number): ResolvedAgentFile | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function setCached(key: string, value: ResolvedAgentFile, ttlMs: number, now: number) {
  cache.delete(key);
  cache.set(key, { value, expiresAt: now + ttlMs });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

interface PendingBatch {
  spaceSlug: string;
  agentID: string;
  dirSig: string;
  localDirs: string[];
  paths: Set<string>;
  waiters: Array<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingBatches = new Map<string, PendingBatch>();
const inflightByKey = new Map<string, Promise<void>>();

function flushBatch(batchKey: string) {
  const batch = pendingBatches.get(batchKey);
  if (!batch) return;
  pendingBatches.delete(batchKey);
  if (batch.timer !== null) {
    clearTimeout(batch.timer);
    batch.timer = null;
  }

  const allPaths = Array.from(batch.paths);
  if (allPaths.length === 0) {
    for (const w of batch.waiters) w();
    return;
  }

  const chunks: string[][] = [];
  for (let i = 0; i < allPaths.length; i += MAX_BATCH_PATHS) {
    chunks.push(allPaths.slice(i, i + MAX_BATCH_PATHS));
  }

  const runChunk = async (chunk: string[]) => {
    try {
      const resp = await api.resolveAgentFiles(batch.spaceSlug, batch.agentID, chunk, batch.localDirs);
      const now = Date.now();
      const seen = new Set<string>();
      for (const item of resp.results ?? []) {
        seen.add(item.input);
        const k = makeCacheKey(batch.spaceSlug, batch.agentID, batch.dirSig, item.input);
        setCached(k, item, item.scope ? FOUND_TTL_MS : MISS_TTL_MS, now);
      }
      for (const p of chunk) {
        if (!seen.has(p)) {
          const k = makeCacheKey(batch.spaceSlug, batch.agentID, batch.dirSig, p);
          setCached(k, { input: p, scope: "" }, MISS_TTL_MS, now);
        }
      }
    } catch {
      const now = Date.now();
      for (const p of chunk) {
        const k = makeCacheKey(batch.spaceSlug, batch.agentID, batch.dirSig, p);
        setCached(k, { input: p, scope: "" }, ERROR_TTL_MS, now);
      }
    }
  };

  const p = Promise.all(chunks.map(runChunk)).then(() => {
    for (const path of allPaths) {
      inflightByKey.delete(makeCacheKey(batch.spaceSlug, batch.agentID, batch.dirSig, path));
    }
    for (const w of batch.waiters) w();
  });

  for (const path of allPaths) {
    inflightByKey.set(makeCacheKey(batch.spaceSlug, batch.agentID, batch.dirSig, path), p);
  }
}

export function resolveAgentFileBatch(
  spaceSlug: string,
  agentID: string,
  paths: string[],
  localDirs: string[],
): Promise<Map<string, ResolvedAgentFile>> {
  const dirSig = makeDirSig(localDirs);
  const now = Date.now();
  const out = new Map<string, ResolvedAgentFile>();
  const missing: string[] = [];
  const inflight: Promise<void>[] = [];

  for (const p of paths) {
    const k = makeCacheKey(spaceSlug, agentID, dirSig, p);
    const hit = getCached(k, now);
    if (hit) {
      out.set(p, hit);
      continue;
    }
    const existing = inflightByKey.get(k);
    if (existing) {
      inflight.push(existing);
    } else {
      missing.push(p);
    }
  }

  if (missing.length === 0 && inflight.length === 0) {
    return Promise.resolve(out);
  }

  const waits: Promise<void>[] = [...inflight];
  if (missing.length > 0) {
    const batchKey = `${spaceSlug}\u0001${agentID}\u0001${dirSig}`;
    let batch = pendingBatches.get(batchKey);
    if (!batch) {
      batch = {
        spaceSlug,
        agentID,
        dirSig,
        localDirs: Array.from(new Set(localDirs)),
        paths: new Set(),
        waiters: [],
        timer: null,
      };
      pendingBatches.set(batchKey, batch);
    }
    for (const p of missing) batch.paths.add(p);
    waits.push(
      new Promise<void>((resolve) => {
        batch!.waiters.push(resolve);
      }),
    );
    if (batch.timer === null) {
      batch.timer = setTimeout(() => flushBatch(batchKey), BATCH_DELAY_MS);
    }
  }

  return Promise.all(waits).then(() => {
    const t = Date.now();
    for (const p of paths) {
      const hit = getCached(makeCacheKey(spaceSlug, agentID, dirSig, p), t);
      out.set(p, hit ?? { input: p, scope: "" });
    }
    return out;
  });
}

export function clearFileResolveCache() {
  cache.clear();
  inflightByKey.clear();
  for (const batch of pendingBatches.values()) {
    if (batch.timer !== null) clearTimeout(batch.timer);
  }
  pendingBatches.clear();
}

const EMPTY_RESOLVED = new Map<string, ResolvedAgentFile>();

/**
 * Resolves candidate file paths against the backend for a given agent.
 * Returns `null` when no resolve context is provided (caller falls back to synchronous heuristics).
 */
export function useResolvedAgentFiles(
  ctx: FileResolveContext | undefined,
  paths: string[],
  localDirs: string[],
): Map<string, ResolvedAgentFile> | null {
  const spaceSlug = ctx?.spaceSlug ?? "";
  const agentID = ctx?.agentID ?? "";
  const pathsKey = useMemo(() => paths.join("\u0001"), [paths]);
  const dirsKey = useMemo(() => makeDirSig(localDirs), [localDirs]);

  // Synchronously read any already-cached entries so cached messages render with zero flicker.
  const cachedSnapshot = useMemo(() => {
    if (!spaceSlug || !agentID) return null;
    if (paths.length === 0) return { map: EMPTY_RESOLVED, allHit: true };
    const now = Date.now();
    const map = new Map<string, ResolvedAgentFile>();
    let allHit = true;
    for (const p of paths) {
      const hit = getCached(makeCacheKey(spaceSlug, agentID, dirsKey, p), now);
      if (hit) map.set(p, hit);
      else allHit = false;
    }
    return { map, allHit };
  }, [spaceSlug, agentID, pathsKey, dirsKey]);

  const [asyncResult, setAsyncResult] = useState<{ key: string; map: Map<string, ResolvedAgentFile> } | null>(null);
  const reqKey = `${spaceSlug}\u0000${agentID}\u0000${dirsKey}\u0000${pathsKey}`;

  useEffect(() => {
    if (!spaceSlug || !agentID || paths.length === 0) return;
    if (cachedSnapshot?.allHit) return;
    let cancelled = false;
    void resolveAgentFileBatch(spaceSlug, agentID, paths, localDirs).then((map) => {
      if (!cancelled) {
        setAsyncResult({ key: reqKey, map });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [spaceSlug, agentID, reqKey, cachedSnapshot]);

  if (!spaceSlug || !agentID) return null;
  if (paths.length === 0) return EMPTY_RESOLVED;
  if (asyncResult && asyncResult.key === reqKey) return asyncResult.map;
  if (cachedSnapshot) return cachedSnapshot.map;
  return EMPTY_RESOLVED;
}
