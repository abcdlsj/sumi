const STORAGE_KEY = "sumi:outbox:v1";
const MAX_QUEUED = 40;

export interface QueuedMessage {
  id: string;
  spaceSlug: string;
  convID: string;
  bodyMarkdown: string;
  replyToMessageID?: string;
  attachmentIDs?: string[];
  refs?: string[];
  idempotencyKey?: string;
  createdAt: string;
}

const listeners = new Set<() => void>();
let memoryItems: QueuedMessage[] = [];

function notify() {
  for (const cb of listeners) cb();
}

function readAll(): QueuedMessage[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return memoryItems.slice();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as QueuedMessage[]) : memoryItems.slice();
  } catch {
    return memoryItems.slice();
  }
}

function writeAll(items: QueuedMessage[]): void {
  const bounded = items.length > MAX_QUEUED ? items.slice(-MAX_QUEUED) : items;
  memoryItems = bounded.slice();
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota errors.
  }
  notify();
}

export function clearOutboxForTests(): void {
  memoryItems = [];
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage access errors in headless tests.
  }
  notify();
}

export function listOutboxMessages(spaceSlug: string, convID?: string): QueuedMessage[] {
  return readAll().filter((m) => m.spaceSlug === spaceSlug && (!convID || m.convID === convID));
}

export function enqueueOutboxMessage(item: Omit<QueuedMessage, "id" | "createdAt">): QueuedMessage {
  const entry: QueuedMessage = {
    ...item,
    id: `outbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
  };
  writeAll([...readAll(), entry]);
  return entry;
}

export function removeOutboxMessage(id: string): void {
  const prev = readAll();
  const next = prev.filter((m) => m.id !== id);
  if (next.length !== prev.length) writeAll(next);
}

export function subscribeOutbox(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Returns true when a send failure looks like a transient offline / proxy / network drop. */
export function isRetryableSendError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!err) return false;
  const status = (err as { status?: number }).status;
  if (typeof status === "number") {
    return status === 0 || status === 502 || status === 503 || status === 504;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|load failed|networkerror|network request failed|offline|502|503|504|bad gateway|service unavailable/i.test(msg);
}
