import { desktopListen, type DesktopBridge } from "./shell";

// Composer dictation in the macOS app. The desktop shell runs `sumi-listen dictate` (local
// SenseVoice with punctuation); recognized sentences arrive after each pause and are joined here.

/** "preparing" = the speech model is downloading on first use. */
export type DictationPhase = "starting" | "preparing" | "listening" | "finishing";

export interface DictationHandlers {
  onPhase: (phase: DictationPhase) => void;
  /** Full text recognized so far in this session. */
  onText: (text: string) => void;
  /** Session ended; `error` is set when it failed. */
  onEnd: (error?: string) => void;
}

const POLL_MS = 250;
const CJK = /[　-〿㐀-鿿豈-﫿＀-￯]/;

/** Joins two recognized sentences: no space around CJK text, one space between Latin words. */
export function joinDictation(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  const a = prev[prev.length - 1];
  const b = next[0];
  if (CJK.test(a) || CJK.test(b) || /\s/.test(a)) return prev + next;
  return `${prev} ${next}`;
}

export interface DictationSession {
  stop: () => void;
  /** Stops without waiting for the last sentence, e.g. when the composer unmounts. */
  cancel: () => void;
}

export function startDesktopDictation(bridge: DesktopBridge, h: DictationHandlers): DictationSession {
  let cursor = 0;
  let text = "";
  let timer: number | null = null;
  let ended = false;
  let stopping = false;

  const end = (error?: string) => {
    if (ended) return;
    ended = true;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    h.onEnd(error);
  };

  const poll = async () => {
    timer = null;
    if (ended) return;
    try {
      const res = await desktopListen.events(bridge, cursor);
      for (const ev of res.events) {
        cursor = Math.max(cursor, ev.n);
        const p = ev.payload;
        if (ev.type === "progress") {
          if (!stopping && p.stage === "asr" && p.phase === "download") h.onPhase("preparing");
        } else if (ev.type === "ready") {
          if (!stopping) h.onPhase("listening");
        } else if (ev.type === "segment") {
          const t = String(p.text ?? "").trim();
          if (t) {
            text = joinDictation(text, t);
            h.onText(text);
          }
        } else if (ev.type === "error") {
          end(String(p.message ?? "Voice input failed."));
          return;
        } else if (ev.type === "done") {
          end();
          return;
        }
      }
      // The helper exited without a done event (crash, kill); stop waiting.
      if (!res.status.recording && res.events.length === 0 && cursor > 0) {
        end();
        return;
      }
    } catch {
      // Transient bridge hiccup; keep polling.
    }
    if (!ended) timer = window.setTimeout(() => void poll(), POLL_MS);
  };

  h.onPhase("starting");
  void desktopListen
    .dictate(bridge)
    .then(() => {
      if (ended) return;
      if (stopping) void desktopListen.stopDictation(bridge).catch(() => undefined);
      void poll();
    })
    .catch((err: unknown) => end(err instanceof Error ? err.message : String(err)));

  return {
    stop: () => {
      if (ended || stopping) return;
      stopping = true;
      h.onPhase("finishing");
      void desktopListen.stopDictation(bridge).catch(() => end());
    },
    cancel: () => {
      if (ended) return;
      void desktopListen.stopDictation(bridge).catch(() => undefined);
      ended = true;
      if (timer !== null) window.clearTimeout(timer);
    },
  };
}
