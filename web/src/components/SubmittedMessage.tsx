import { useSyncExternalStore } from "react";
import type { DraftQuote } from "../messageQuote";
import type { SelectionCapture } from "./SelectionQuote";

/** A submitted payload is independent of the editable draft, including on remount. */
export interface Submission {
  id: string;
  body: string;
  attachmentIDs: string[];
  quotes?: DraftQuote[];
  annotation?: SelectionCapture;
}

export function submissionID() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");
}

type Delivery = { message: Submission; sending: boolean; error?: string };
const deliveries = new Map<string, Delivery>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function update(key: string, value?: Delivery) {
  if (value) deliveries.set(key, value);
  else deliveries.delete(key);
  for (const listener of listeners) listener();
}

export function useSubmission(key: string, deliver: (message: Submission) => Promise<void>, optimistic = false) {
  const current = useSyncExternalStore(subscribe, () => deliveries.get(key));
  async function submit(message: Submission) {
    if (deliveries.get(key)?.sending) return;
    update(key, { message, sending: true });
    try {
      await deliver(message);
      update(key);
    } catch (err) {
      update(key, { message, sending: false, error: err instanceof Error ? err.message : "Couldn't send message" });
    }
  }
  const status = current && (!current.sending || !optimistic || current.message.attachmentIDs.length > 0) && (
    <div role="status" className="mx-2 mt-2 px-2 py-1.5 rounded-chip bg-subtle flex flex-wrap items-center gap-x-2 gap-y-1 text-caption">
      <span className={current.sending ? "text-fg-3" : "text-danger"}>{current.sending ? "Sending…" : "Not sent"}</span>
      <span className="min-w-0 flex-1 truncate text-fg-2" title={current.message.body}>{current.message.body}</span>
      {!current.sending && (
        <>
          <button type="button" className="text-accent-text font-semibold px-1" onClick={() => void submit(current.message)}>Retry</button>
          <button type="button" className="text-fg-3 hover:text-danger px-1" onClick={() => update(key)}>Discard</button>
          <span className="basis-full text-fg-3 truncate" title={current.error}>{current.error}</span>
        </>
      )}
    </div>
  );
  return { submit, status, busy: !!current };
}
