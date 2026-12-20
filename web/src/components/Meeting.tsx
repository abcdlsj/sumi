import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AudioLines, FileText, Square } from "lucide-react";
import {
  api,
  type Attachment,
  type BootstrapData,
  type Meeting,
  type MeetingCapture,
  type MeetingCardPayload,
  type MeetingSegment,
  type Message,
} from "../api";
import { desktopListen, getDesktopBridge, type DesktopBridge, type DesktopListenStatus } from "../shell";
import { Badge, Button, Field, Modal, Segmented, Select, useAction, useToast, type SelectOption } from "./ui";

export function parseMeetingCard(raw?: string): MeetingCardPayload | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as MeetingCardPayload;
    return p && typeof p.meeting_id === "string" && p.meeting_id ? p : null;
  } catch {
    return null;
  }
}

export function isMeetingCardMessage(m: Pick<Message, "kind" | "action_kind">): boolean {
  return m.kind === "action" && m.action_kind === "meeting";
}

export function formatMeetingClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function speakerLabel(seg: Pick<MeetingSegment, "source" | "speaker">, capture: MeetingCapture): string {
  if (seg.speaker) return seg.speaker;
  if (seg.source === "system") return "对方";
  return capture === "mic+system" ? "我" : "现场";
}

function isNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "status" in err && (err as { status: number }).status === 404);
}

function detectTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// ---------------------------------------------------------------------------
// Recorder controller: one per page. It owns the desktop recorder session, forwards recognized
// sentences to the Server in order, and on stop uploads the audio and ends the meeting.

type RecorderPhase = "idle" | "starting" | "recording" | "stopping" | "error";

export interface RecorderState {
  phase: RecorderPhase;
  spaceSlug?: string;
  meeting?: Meeting;
  levels: Partial<Record<"mic" | "system", number>>;
  warning?: string;
  error?: string;
  /** Segments recognized locally but not yet accepted by the Server. */
  pending: number;
}

const idleState: RecorderState = { phase: "idle", levels: {}, pending: 0 };
const POLL_MS = 400;

class RecorderController {
  private state: RecorderState = idleState;
  private listeners = new Set<() => void>();
  private bridge: DesktopBridge | null = null;
  private cursor = 0;
  private queue: MeetingSegment[] = [];
  private flushing = false;
  private timer: number | null = null;
  private onDone: ((m: Meeting) => void) | null = null;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getState = () => this.state;

  private set(patch: Partial<RecorderState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  async start(spaceSlug: string, meeting: Meeting, onDone: (m: Meeting) => void) {
    const bridge = getDesktopBridge();
    if (!bridge) throw new Error("Meeting recording needs the Sumi desktop app");
    this.bridge = bridge;
    this.cursor = 0;
    this.queue = [];
    this.onDone = onDone;
    this.set({ ...idleState, phase: "starting", spaceSlug, meeting });
    try {
      await desktopListen.start(bridge, meeting.id, meeting.capture === "mic+system");
    } catch (err) {
      this.set({ phase: "error", error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    this.schedule(0);
  }

  async stop() {
    if (!this.bridge || (this.state.phase !== "recording" && this.state.phase !== "starting")) return;
    this.set({ phase: "stopping" });
    await desktopListen.stop(this.bridge).catch(() => undefined);
  }

  /** Clears a failed session. The meeting stays open on the Server so it can still be ended. */
  dismiss() {
    if (this.state.phase === "error") this.set(idleState);
  }

  private schedule(delay: number) {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.poll(), delay);
  }

  private async poll() {
    this.timer = null;
    const bridge = this.bridge;
    const meeting = this.state.meeting;
    if (!bridge || !meeting) return;
    let done: Record<string, unknown> | null = null;
    try {
      const res = await desktopListen.events(bridge, this.cursor);
      for (const ev of res.events) {
        this.cursor = Math.max(this.cursor, ev.n);
        const p = ev.payload;
        if (ev.type === "ready") {
          if (this.state.phase === "starting") this.set({ phase: "recording" });
        } else if (ev.type === "segment") {
          const seg: MeetingSegment = {
            seq: Number(p.seq),
            source: p.source === "system" ? "system" : "mic",
            start_ms: Number(p.start_ms) || 0,
            end_ms: Number(p.end_ms) || 0,
            text: String(p.text ?? ""),
          };
          if (seg.seq > 0 && seg.text.trim()) this.queue.push(seg);
        } else if (ev.type === "error") {
          const code = String(p.code ?? "");
          const message = String(p.message ?? "Recording failed");
          // Missing call audio still leaves a usable room recording.
          if (code === "system_audio_failed") this.set({ warning: message });
          else if (this.state.phase !== "stopping" || code === "recorder_exited") this.set({ phase: "error", error: message });
        } else if (ev.type === "done") {
          done = p;
        }
      }
      this.set({ levels: res.status.levels ?? {}, pending: this.queue.length });
    } catch {
      // Transient bridge hiccup; keep polling.
    }
    await this.flush(meeting);
    if (done) {
      await this.finish(meeting, done);
      return;
    }
    if (this.state.phase === "error") return;
    this.schedule(POLL_MS);
  }

  private async flush(meeting: Meeting) {
    const spaceSlug = this.state.spaceSlug;
    if (this.flushing || this.queue.length === 0 || !spaceSlug) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.slice(0, 50);
        await api.appendMeetingSegments(spaceSlug, meeting.id, batch);
        this.queue.splice(0, batch.length);
      }
    } catch {
      // Keep the queue; seq makes the retry idempotent.
    } finally {
      this.flushing = false;
      this.set({ pending: this.queue.length });
    }
  }

  private async finish(meeting: Meeting, done: Record<string, unknown>) {
    const bridge = this.bridge;
    const spaceSlug = this.state.spaceSlug;
    if (!bridge || !spaceSlug) return;
    for (let i = 0; i < 5 && this.queue.length > 0; i++) await this.flush(meeting);
    const files = Array.isArray(done.files) ? (done.files as { source?: string }[]) : [];
    const uploaded: Attachment[] = [];
    try {
      for (const f of files) {
        const source = f.source === "system" ? "system" : "mic";
        const blob = await desktopListen.file(bridge, meeting.id, source);
        const name = `${meeting.title} · ${source === "system" ? "call" : meeting.capture === "mic+system" ? "me" : "room"}.m4a`;
        uploaded.push(await api.uploadAttachment(spaceSlug, new File([blob], name, { type: "audio/mp4" })));
      }
      const res = await api.endMeeting(spaceSlug, meeting.id, uploaded.map((a) => a.id));
      await desktopListen.discard(bridge, meeting.id).catch(() => undefined);
      this.set(idleState);
      this.onDone?.(res.meeting);
    } catch (err) {
      // Local audio is kept so a retry from the transcript panel can upload it again.
      this.set({ phase: "error", error: err instanceof Error ? err.message : "Could not end the meeting" });
    }
  }
}

export const recorder = new RecorderController();

export function useRecorder(): RecorderState {
  return useSyncExternalStore(recorder.subscribe, recorder.getState, recorder.getState);
}

export function useListenStatus(enabled: boolean) {
  const bridge = getDesktopBridge();
  return useQuery<DesktopListenStatus | null>({
    queryKey: ["desktop-listen-status"],
    queryFn: () => (bridge ? desktopListen.status(bridge) : Promise.resolve(null)),
    enabled: enabled && Boolean(bridge),
    refetchInterval: (q) => (q.state.data?.preparing ? 1000 : false),
  });
}

// ---------------------------------------------------------------------------

export function StartMeetingModal({
  open,
  onClose,
  spaceSlug,
  boot,
  convID,
  channelSlug,
  onStarted,
}: {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  boot: BootstrapData;
  convID: string;
  channelSlug: string;
  onStarted: (m: Meeting) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const act = useAction();
  const prepAct = useAction();
  const [title, setTitle] = useState("");
  const [capture, setCapture] = useState<MeetingCapture>("mic+system");
  const [agentID, setAgentID] = useState("");
  const statusQ = useListenStatus(open);
  const status = statusQ.data;
  const membersQ = useQuery({
    queryKey: ["conv-members", spaceSlug, convID],
    queryFn: () => api.listConversationMembers(spaceSlug, convID),
    enabled: open,
  });
  const agentOptions = useMemo<SelectOption<string>[]>(() => {
    const agents = (membersQ.data?.members ?? []).filter((m) => m.kind === "agent");
    return [{ value: "", label: "No agent" }, ...agents.map((a) => ({ value: a.id, label: a.display_name }))];
  }, [membersQ.data]);
  useEffect(() => {
    if (!open || agentID || agentOptions.length !== 2) return;
    setAgentID(agentOptions[1].value);
  }, [open, agentID, agentOptions]);

  const recState = useRecorder();
  const busy = recState.phase !== "idle" && recState.phase !== "error";
  const unavailable = !getDesktopBridge()
    ? "Meeting recording runs in the Sumi desktop app on a Mac."
    : status && !status.available
      ? status.reason || "Meeting recording is unavailable on this Mac."
      : undefined;

  const start = () =>
    void act.run(async () => {
      const res = await api.startMeeting(spaceSlug, {
        channel_id: convID,
        title: title.trim() || undefined,
        agent_member_id: agentID || undefined,
        capture,
        timezone: detectTimezone(),
      });
      try {
        await recorder.start(spaceSlug, res.meeting, (m) => {
          toast(`Meeting notes saved to ${m.artifact_slug ?? "an artifact"}`, "success");
          void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
        });
      } catch (err) {
        // The meeting exists on the Server; end it right away so it does not linger as recording.
        await api.endMeeting(spaceSlug, res.meeting.id, []).catch(() => undefined);
        throw err;
      }
      setTitle("");
      onStarted(res.meeting);
      onClose();
    });

  return (
    <Modal open={open} onClose={onClose} label="Start meeting" title="Start meeting" description={`Transcribe a meeting into #${channelSlug}. Speech is recognized on this Mac.`}>
      <div className="px-4 sm:px-6 pb-5 sm:pb-6 pt-4 flex flex-col gap-4">
        {unavailable ? (
          <div className="px-3.5 py-2.5 rounded-container bg-subtle text-callout text-fg-2">{unavailable}</div>
        ) : (
          <>
            <Field label="Title" optional value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Weekly sync" maxLength={80} />
            <div className="flex flex-col gap-1.5">
              <span className="text-footnote font-medium text-fg-2">Audio</span>
              <Segmented<MeetingCapture>
                full
                value={capture}
                onChange={setCapture}
                ariaLabel="Audio source"
                options={[
                  { value: "mic+system", label: "Online call" },
                  { value: "mic", label: "In the room" },
                ]}
              />
              <span className="text-caption text-fg-3">
                {capture === "mic+system"
                  ? "Records your microphone and the call audio on this Mac. Use headphones so the call is not picked up twice."
                  : "Records the microphone only. Everyone in the room shows as one speaker."}
              </span>
            </div>
            <Select<string>
              label="Notes by"
              hint="This agent is woken once when the meeting ends to write notes and follow up."
              value={agentID}
              onChange={setAgentID}
              options={agentOptions}
            />
            {status && !status.models_ready && (
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-container bg-subtle text-callout text-fg-2">
                <span>{status.preparing ? "Downloading the speech model (about 230 MB)…" : "The speech model (about 230 MB) downloads on first use."}</span>
                {!status.preparing && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={prepAct.busy}
                    onClick={() =>
                      void prepAct.run(async () => {
                        const bridge = getDesktopBridge();
                        if (bridge) await desktopListen.prepare(bridge);
                        await statusQ.refetch();
                      })
                    }
                  >
                    Download now
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button icon={<AudioLines />} loading={act.busy} disabled={Boolean(unavailable) || busy || Boolean(status?.preparing)} onClick={start}>
            {busy ? "Already recording" : "Start"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------

function RecordingDot() {
  return <span className="size-2 rounded-full bg-danger animate-pulse shrink-0" aria-hidden />;
}

function useElapsed(startIso: string | undefined, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  return startIso ? now - new Date(startIso).getTime() : 0;
}

/** Channel-stream card for action_kind="meeting". */
export function MeetingCard({
  message,
  onOpenThread,
  onOpenArtifact,
}: {
  message: Message;
  onOpenThread: (threadConvID: string) => void;
  onOpenArtifact: (artifactID: string) => void;
}) {
  const p = parseMeetingCard(message.payload_json);
  const rec = useRecorder();
  const recordingHere = rec.meeting?.id === p?.meeting_id && (rec.phase === "recording" || rec.phase === "starting" || rec.phase === "stopping");
  const live = p?.status === "recording";
  const elapsed = useElapsed(message.created_at, live);
  if (!p) return null;
  const clock = live ? formatMeetingClock(elapsed) : p.duration_ms ? formatMeetingClock(p.duration_ms) : null;
  const sub = [p.agent_display_name ? `Notes by ${p.agent_display_name}` : null, p.segment_count ? `${p.segment_count} lines` : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      data-testid="meeting-card"
      data-status={p.status}
      className={`mt-1.5 max-w-[460px] rounded-container border bg-card overflow-hidden ${live ? "border-danger/45" : "border-line-strong"}`}
    >
      <div className="px-3.5 py-3 flex items-center gap-3">
        <span
          className={`size-10 rounded-container flex items-center justify-center shrink-0 ${
            live ? "bg-danger-soft text-danger" : "bg-subtle border border-line text-fg-2"
          }`}
          aria-hidden
        >
          {live ? <LiveBars /> : <AudioLines className="size-5" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-subhead font-semibold text-fg truncate">{p.title}</div>
          <div className="text-footnote text-fg-3 truncate">{sub || (live ? "Listening…" : "Meeting")}</div>
        </div>
        <div className="shrink-0 flex flex-col items-end gap-1">
          {live ? (
            <Badge tone="danger">
              <span className="size-1.5 rounded-full bg-danger animate-breathe" aria-hidden />
              {recordingHere ? "Recording" : "Live"}
            </Badge>
          ) : (
            <Badge tone="neutral">Ended</Badge>
          )}
          {clock && <span className="font-mono text-footnote text-fg-2 tabular">{clock}</span>}
        </div>
      </div>
      <div className="px-3.5 py-2.5 border-t border-line bg-subtle/20 flex items-center gap-2">
        {p.artifact_id && (
          <Button size="sm" variant="soft" icon={<FileText />} onClick={() => onOpenArtifact(p.artifact_id!)}>
            Notes
          </Button>
        )}
        <Button size="sm" variant={p.artifact_id ? "ghost" : "secondary"} icon={<AudioLines />} onClick={() => onOpenThread(p.thread_conversation_id)}>
          Transcript
        </Button>
      </div>
    </div>
  );
}

/** Four bars bouncing out of phase: reads as "audio is live" at a glance. */
function LiveBars() {
  return (
    <span className="flex items-center gap-[3px] h-5">
      {[0, 220, 110, 330].map((delay, i) => (
        <span key={i} className="w-[3px] h-full rounded-full bg-current origin-center animate-meeting-bar" style={{ animationDelay: `${delay}ms` }} />
      ))}
    </span>
  );
}

function LevelMeter({ level }: { level?: number }) {
  // RMS of speech sits around 0.02–0.2; map to 0–1 on a log scale.
  const v = level && level > 0 ? Math.min(1, Math.max(0, (Math.log10(level) + 2.5) / 2)) : 0;
  return (
    <span className="w-10 h-1 rounded-full bg-line overflow-hidden shrink-0" aria-hidden>
      <span className="block h-full bg-fg-3 transition-[width] duration-150" style={{ width: `${Math.round(v * 100)}%` }} />
    </span>
  );
}

/**
 * Live transcript for a meeting thread. Shown above the thread's messages in the DetailPane.
 * Segments are fetched incrementally on `meeting.segments` events (see Workbench SSE).
 */
export function MeetingPanel({
  spaceSlug,
  threadConvID,
  currentMemberID,
  onOpenArtifact,
}: {
  spaceSlug: string;
  threadConvID: string;
  currentMemberID: string;
  onOpenArtifact: (artifactID: string) => void;
}) {
  const qc = useQueryClient();
  const rec = useRecorder();
  const endAct = useAction();
  const segsRef = useRef<MeetingSegment[]>([]);
  const q = useQuery({
    queryKey: ["meeting", spaceSlug, threadConvID],
    queryFn: async () => {
      const after = segsRef.current.length ? segsRef.current[segsRef.current.length - 1].seq : 0;
      const res = await api.readMeeting(spaceSlug, threadConvID, after);
      segsRef.current = [...segsRef.current, ...res.segments];
      return { meeting: res.meeting, segments: segsRef.current };
    },
    // Any thread may be a meeting; a 404 just means it is not, so stay quiet and do not retry.
    retry: (count, err) => !isNotFound(err) && count < 2,
    staleTime: 30_000,
  });
  const listRef = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const count = q.data?.segments.length ?? 0;
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [count]);

  const meeting = q.data?.meeting;
  const live = meeting?.status === "recording";
  const elapsed = useElapsed(meeting?.started_at, live);
  if (!meeting) return null;

  const mine = meeting.started_by_member_id === currentMemberID;
  const recordingHere = rec.meeting?.id === meeting.id && rec.phase !== "idle";
  const orphaned = live && mine && !recordingHere;
  const segments = q.data?.segments ?? [];

  return (
    <section className="border-b border-line bg-panel">
      <div className="h-10 px-5 flex items-center gap-2.5">
        {live ? <RecordingDot /> : <AudioLines className="size-3.5 text-fg-3 shrink-0" />}
        <span className="text-callout font-semibold text-fg min-w-0 truncate">{meeting.title}</span>
        <span className="font-mono text-caption text-fg-3 shrink-0 tabular">
          {live ? formatMeetingClock(elapsed) : meeting.ended_at ? formatMeetingClock(new Date(meeting.ended_at).getTime() - new Date(meeting.started_at).getTime()) : ""}
        </span>
        {recordingHere && rec.phase === "recording" && (
          <span className="flex items-center gap-1.5 shrink-0" title="Input level">
            <LevelMeter level={rec.levels.mic} />
            {meeting.capture === "mic+system" && <LevelMeter level={rec.levels.system} />}
          </span>
        )}
        <span className="flex-1" />
        {meeting.artifact_id && (
          <Button size="sm" variant="ghost" icon={<FileText />} onClick={() => onOpenArtifact(meeting.artifact_id!)}>
            Notes
          </Button>
        )}
        {recordingHere && (rec.phase === "recording" || rec.phase === "starting") && (
          <Button size="sm" variant="secondary" icon={<Square />} onClick={() => void recorder.stop()}>
            Stop
          </Button>
        )}
        {recordingHere && rec.phase === "stopping" && (
          <Button size="sm" variant="secondary" loading>
            Saving
          </Button>
        )}
        {orphaned && (
          <Button
            size="sm"
            variant="secondary"
            loading={endAct.busy}
            onClick={() =>
              void endAct.run(async () => {
                await api.endMeeting(spaceSlug, meeting.id, []);
                void qc.invalidateQueries({ queryKey: ["meeting", spaceSlug, threadConvID] });
              })
            }
          >
            End meeting
          </Button>
        )}
      </div>
      {recordingHere && (rec.error || rec.warning) && (
        <div className={`mx-5 mb-2 px-3 py-2 rounded-container text-footnote ${rec.error ? "bg-danger-soft text-danger" : "bg-subtle text-fg-2"}`}>
          {rec.error ?? rec.warning}
          {rec.error && (
            <button type="button" className="ml-2 underline underline-offset-2" onClick={() => recorder.dismiss()}>
              Dismiss
            </button>
          )}
        </div>
      )}
      {orphaned && !recordingHere && (
        <div className="mx-5 mb-2 text-footnote text-fg-3">This meeting is not recording on this device. End it to save the transcript.</div>
      )}
      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="max-h-[38vh] overflow-y-auto scroll-thin px-5 pb-3"
      >
        {segments.length === 0 ? (
          <div className="py-2 text-footnote text-fg-3">{live ? "Listening… sentences appear here about a second after each pause." : "No speech was recognized."}</div>
        ) : (
          <ol className="flex flex-col">
            {segments.map((sg) => (
              <li key={sg.seq} className="py-1 flex items-baseline gap-2.5 text-callout leading-relaxed">
                <span className="font-mono text-caption text-fg-4 shrink-0 tabular w-11">{formatMeetingClock(sg.start_ms)}</span>
                <span className="text-footnote font-medium text-fg-3 shrink-0 w-8">{speakerLabel(sg, meeting.capture)}</span>
                <span className="text-fg min-w-0">{sg.text}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
