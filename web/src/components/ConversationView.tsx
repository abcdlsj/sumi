import { useMessagePosition, type MessageFocus } from "./useMessagePosition";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  AtSign,
  Bell,
  BellOff,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Clock,
  Copy,
  CornerUpLeft,
  FileText,
  FolderInput,
  Hash,
  Link2,
  ListPlus,
  Lock,
  MessageSquare,
  MessageSquareQuote,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Pin,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
  UserPlus,
  Users,
  Webhook,
  X,
} from "lucide-react";
import { activityLabel, api, channelSlugInput, channelSlugify, formatClock, formatDay, formatTimestamp, type AgentCreateProposal, type BootstrapData, type Conversation, type Member, type Message, type MessageRef, type NotifyLevel, type SearchHit } from "../api";
import { submissionID, useSubmission, type Submission } from "./SubmittedMessage";
import { readDraft, writeDraft } from "../drafts";
import { enqueueOutboxMessage, isRetryableSendError, listOutboxMessages, removeOutboxMessage, subscribeOutbox, type QueuedMessage } from "../outbox";
import { isComposerSendEvent, isMacPlatform, useSendKey, useSpellCheckAttr } from "../preferences";
import { shouldAutoFocusComposer, useIsMobile } from "../mobile";
import { LocalFilePreviewModal } from "./LocalFilePreviewModal";
import { updateFlushRegistry } from "../updateHandoff";
import { ActionCard, isActionCardMessage } from "./ActionCard";
import { ArtifactRefCard, isArtifactRefMessage } from "./Artifacts";
import { ChannelSchedulesModal } from "./ChannelSchedulesModal";
import { isDesktopShell } from "../shell";
import { ChannelWebhooksModal } from "./ChannelWebhooksModal";
import { ConversationSearchBar } from "./ConversationSearchBar";
import { MobileMessageActionSheet } from "./MobileMessageActionSheet";
import { isChannelThreadActive, memberDetailTarget, workingAgentsByThread, type DetailTarget } from "./DetailPane";
import { AgentReadReceipts, buildAgentReadMap, MemberHoverCard, WorkingAgentsPopover } from "./AgentVisibility";
import { agentFocus, agentStatusText, MemberAvatar, StatusDot } from "./Avatar";
import {
  AttachmentDraftRow,
  AttachmentPicker,
  formatAttachmentPlaceholder,
  hasAttachmentPlaceholder,
  insertAttachmentPlaceholders,
  MessageAttachments,
  removeAttachmentPlaceholder,
  useAttachmentDraft,
} from "./Attachments";
import { CollapsibleMessage } from "./CollapsibleMessage";
import { MentionPopup, useMentionMembers, useMentionPicker } from "./MentionPicker";
import { MessageBody } from "./MessageBody";
import { appendQuoteToDraft, SelectionQuotePopover } from "./SelectionQuote";
import { MessageReactions, QuickReactionButton, ReactionPickerButton, useQuickReactionEmoji, useReactionToggle } from "./Reactions";
import type { ReactionEmoji } from "../emojis";
import { maxQuotes, messageQuote, quoteSpec, type DraftQuote } from "../messageQuote";
import { MessageQuote, MessageRefs, MessageTaskLinks } from "./MessageRefs";
import { ThreadReplySummary } from "./ThreadReplies";
import { LoadEarlierButton, mergeMessageIntoCache, NewMessagesPill, removeMessageFromCache, replaceMessageInCache, useOlderMessages, useStickToBottom, type MessagePage } from "./scroll";
import { MessageListSkeleton } from "./Skeletons";
import { Badge, Button, EmptyState, ErrorState, Field, IconButton, Menu, MenuItem, Modal, useAction, useToast } from "./ui";

const GROUP_WINDOW_MS = 5 * 60 * 1000;
/** Set once the browser refuses its speech service, so the mic stays hidden for this page load. */
let webSpeechServiceRefused = false;
const NOTIFY: { value: NotifyLevel; label: string; icon: React.ReactNode }[] = [
  { value: "mentions", label: "Mentions only", icon: <AtSign /> },
  { value: "all", label: "All messages", icon: <Bell /> },
  { value: "mute", label: "Muted", icon: <BellOff /> },
];

function sameDay(a: string, b: string) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

export function continuesMessageGroup(prev: Message | undefined, next: Message): boolean {
  return Boolean(prev && prev.kind === "text" && next.kind === "text" &&
    prev.conversation_id === next.conversation_id && prev.author_member_id === next.author_member_id &&
    sameDay(prev.created_at, next.created_at) &&
    Date.parse(next.created_at) - Date.parse(prev.created_at) < GROUP_WINDOW_MS);
}

function findMentionedOutsideMembers(text: string, spaceMembers: Member[], channelMembers: Member[], selfID: string): Member[] {
  if (!text.includes("@")) return [];
  const inChannelIDs = new Set(channelMembers.map((m) => m.id));
  const byName = new Map<string, Member>();
  for (const m of spaceMembers) {
    if (m.id !== selfID && !inChannelIDs.has(m.id)) {
      byName.set(m.display_name.toLowerCase(), m);
    }
  }
  if (byName.size === 0) return [];
  const re = /(?:^|[^A-Za-z0-9_])@([\p{L}\p{N}_]+)/gu;
  const found = new Map<string, Member>();
  let match = re.exec(text);
  while (match) {
    const m = byName.get(match[1].toLowerCase());
    if (m) found.set(m.id, m);
    match = re.exec(text);
  }
  return Array.from(found.values());
}

/** IDs present on first render are not animated; later arrivals rise in. */
function useArrivals(convID: string, messages: Message[] | undefined) {
  const seen = useRef<{ conv: string; ids: Set<string> | null }>({ conv: "", ids: null });
  if (seen.current.conv !== convID) seen.current = { conv: convID, ids: null };
  if (messages && seen.current.ids === null) seen.current.ids = new Set(messages.map((m) => m.id));
  const initial = seen.current.ids;
  return (id: string) => Boolean(initial && !initial.has(id));
}

export function describeAction(kind?: string, raw?: string): string | undefined {
  try {
    const p = raw ? JSON.parse(raw) : {};
    if (kind === "agent_created") return `created agent ${p.display_name ?? ""}`;
    if (kind === "channel_created") return `created #${p.slug ?? ""}`;
    if (kind === "channel_renamed") return `renamed #${p.from_slug ?? ""} to #${p.to_slug ?? ""}`;
    if (kind === "channel_archived") return `archived #${p.slug ?? ""}`;
    if (kind === "channel_unarchived") return `unarchived #${p.slug ?? ""}`;
    if (kind === "channel_member_joined") return p.self ? `joined #${p.slug ?? ""}` : `added ${p.display_name ?? "a member"}`;
    if (kind === "task_reminder") return `was reminded: no updates on #${p.task_number} for ${p.idle_hours}h`;
    if (kind === "schedule_fired") return p.name ? `ran schedule ${p.name}` : "ran a schedule";
    if (kind === "task_event") {
      if (p.op === "created") return `created #${p.task_number}`;
      if (p.op === "claimed") return `claimed #${p.task_number}`;
      if (p.op === "unclaimed") return `unclaimed #${p.task_number}`;
      if (p.op === "assigned") return `assigned #${p.task_number} to ${p.assignee_name ?? "nobody"}${p.reason ? ` — ${p.reason}` : ""}`;
      if (p.op === "status_changed") return `moved #${p.task_number} from ${String(p.from).replaceAll("_", " ")} to ${String(p.to).replaceAll("_", " ")}`;
      if (p.op === "amended") return `edited #${p.task_number} (rev ${p.revision})`;
    }
  } catch {
    // ignore malformed payload
  }
  return kind;
}

/** Fixed-height runtime line above the composer so agent state transitions stay visible without shifting layout. */
function AgentStatusLine({
  spaceSlug,
  boot,
  conv,
  onOpenDetail,
  onOpenConversation,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  conv: Conversation;
  onOpenDetail: (t: DetailTarget) => void;
  onOpenConversation?: (convID: string, focusMessageID?: string) => void;
}) {
  const qc = useQueryClient();
  const act = useAction();
  const [popOpen, setPopOpen] = useState(false);
  const [stoppingIDs, setStoppingIDs] = useState<Set<string>>(() => new Set());
  const [restartingIDs, setRestartingIDs] = useState<Set<string>>(() => new Set());
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const canGovern = boot.current_member.access_level !== "member";
  const agents = boot.members.filter((m) => m.kind === "agent");
  const peer = conv.kind === "dm" ? agents.find((a) => a.id === conv.peer_member_id) : undefined;
  const busyHere = agents.filter((a) => a.agent?.runtime_state === "working" && a.agent.focus_conversation_id === conv.id);

  // Clear pending stopping/restarting indicators as soon as the agent's runtime state actually transitions.
  useEffect(() => {
    setStoppingIDs((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set(prev);
      for (const id of prev) {
        const st = agents.find((a) => a.id === id)?.agent?.runtime_state;
        if (st !== "working") {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setRestartingIDs((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set(prev);
      for (const id of prev) {
        const st = agents.find((a) => a.id === id)?.agent?.runtime_state;
        if (st !== "error") {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [boot.members]);

  async function controlAgent(agentID: string, action: "stop_turn" | "restart") {
    const setTarget = action === "stop_turn" ? setStoppingIDs : setRestartingIDs;
    setTarget((prev) => {
      const next = new Set(prev);
      next.add(agentID);
      return next;
    });
    const ok = await act.run(() => api.controlAgent(spaceSlug, agentID, action));
    if (!ok) {
      setTarget((prev) => {
        if (!prev.has(agentID)) return prev;
        const next = new Set(prev);
        next.delete(agentID);
        return next;
      });
    } else {
      window.setTimeout(() => {
        setTarget((prev) => {
          if (!prev.has(agentID)) return prev;
          const next = new Set(prev);
          next.delete(agentID);
          return next;
        });
      }, 15_000);
    }
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
  }

  let statusContent: React.ReactNode = null;
  if (busyHere.length > 0 && conv.kind !== "dm") {
    const names = busyHere.map((a) => a.display_name);
    const singleStopping = busyHere.length === 1 && stoppingIDs.has(busyHere[0].id);
    const singleActivity = busyHere.length === 1 ? activityLabel(busyHere[0].agent?.activity) : null;
    const label =
      names.length === 1
        ? `${names[0]} ${singleStopping ? "is stopping…" : "is working"}`
        : names.length === 2
          ? `${names[0]} and ${names[1]} are working`
          : `${names[0]}, ${names[1]} and ${names.length - 2} ${names.length - 2 === 1 ? "other" : "others"} are working`;
    statusContent = (
      <>
        <StatusDot state="working" ring="var(--panel)" size={7} />
        <button
          ref={triggerRef}
          type="button"
          title={busyHere.length === 1 ? (singleActivity ? `${names[0]} · ${singleActivity}` : `Inspect ${names[0]}`) : label}
          onClick={() => (busyHere.length === 1 ? onOpenDetail({ kind: "agent", memberID: busyHere[0].id }) : setPopOpen((v) => !v))}
          className="min-w-0 truncate text-busy hover:underline underline-offset-2"
        >
          {busyHere.length === 1 ? (
            <>
              <span className="font-medium">{names[0]}</span> {singleStopping ? "is stopping…" : "is working"}
            </>
          ) : (
            <span className="font-medium">{label}</span>
          )}
        </button>
        {canGovern && busyHere.length === 1 && (
          <button
            type="button"
            disabled={singleStopping}
            onClick={() => void controlAgent(busyHere[0].id, "stop_turn")}
            aria-label={`Stop ${busyHere[0].display_name}`}
            title={`Stop ${busyHere[0].display_name}'s current turn`}
            className="inline-flex items-center gap-1 px-1.5 h-5 rounded-chip text-caption font-medium text-fg-3 hover:text-danger hover:bg-hover disabled:opacity-60 shrink-0 transition-colors"
          >
            <Square className="size-2.5 fill-current" />
            {singleStopping ? "Stopping…" : "Stop"}
          </button>
        )}
        {busyHere.length > 1 && (
          <WorkingAgentsPopover
            boot={boot}
            agents={busyHere}
            open={popOpen}
            triggerRef={triggerRef}
            align="left"
            onClose={() => setPopOpen(false)}
            onOpenConversation={onOpenConversation}
            onOpenDetail={onOpenDetail}
            onStopAgent={canGovern ? (id) => void controlAgent(id, "stop_turn") : undefined}
            stoppingIDs={stoppingIDs}
          />
        )}
      </>
    );
  } else {
    const subject: Member | undefined = peer ?? busyHere[0];
    // A quota pause resumes on its own; it shows in the sidebar and agent details, not above the composer.
    if (subject?.agent && subject.agent.runtime_state !== "paused") {
      const st = subject.agent.runtime_state;
      const isStopping = stoppingIDs.has(subject.id);
      const isRestarting = restartingIDs.has(subject.id);
      const focus = agentFocus(boot, subject);
      const elsewhere = st === "working" && subject.agent.focus_conversation_id !== conv.id;
      const liveActivity = st === "working" ? activityLabel(subject.agent.activity) : null;
      const tone = st === "error" ? "text-danger" : st === "working" ? "text-busy" : "text-fg-3";
      let text = agentStatusText(boot, subject);
      if (st === "working" && isStopping) text = "is stopping…";
      else if (st === "working" && !elsewhere) text = "is working";
      else if (elsewhere) text = `is busy in ${focus?.label ?? "another conversation"} · your message is queued`;
      else if (st === "idle") text = "is idle · ready for messages";
      else if (st === "offline") text = "is offline · messages wait until its computer reconnects";
      else if (st === "error") text = isRestarting ? "is restarting…" : `hit an error · ${subject.agent.last_error_code || "see details"}`;

      const statusTitle =
        st === "error" && subject.agent.last_error_detail
          ? subject.agent.last_error_detail
          : liveActivity
            ? `${subject.display_name} · ${liveActivity}`
            : `Inspect ${subject.display_name}`;

      statusContent = (
        <>
          <StatusDot state={st} ring="var(--panel)" size={7} />
          <button
            type="button"
            title={statusTitle}
            onClick={() => onOpenDetail({ kind: "agent", memberID: subject.id })}
            className={`min-w-0 truncate hover:underline underline-offset-2 ${tone}`}
          >
            <span className="font-medium">{subject.display_name}</span> {text}
          </button>
          {canGovern && st === "working" && (
            <button
              type="button"
              disabled={isStopping}
              onClick={() => void controlAgent(subject.id, "stop_turn")}
              aria-label={`Stop ${subject.display_name}`}
              title={`Stop ${subject.display_name}'s current turn`}
              className="inline-flex items-center gap-1 px-1.5 h-5 rounded-chip text-caption font-medium text-fg-3 hover:text-danger hover:bg-hover disabled:opacity-60 shrink-0 transition-colors"
            >
              <Square className="size-2.5 fill-current" />
              {isStopping ? "Stopping…" : "Stop"}
            </button>
          )}
          {canGovern && st === "error" && (
            <button
              type="button"
              disabled={isRestarting}
              onClick={() => void controlAgent(subject.id, "restart")}
              aria-label={`Restart ${subject.display_name}`}
              title={`Restart ${subject.display_name}`}
              className="inline-flex items-center gap-1 px-1.5 h-5 rounded-chip text-caption font-medium text-fg-3 hover:text-fg hover:bg-hover disabled:opacity-60 shrink-0 transition-colors"
            >
              <RefreshCw className={`size-2.5 ${isRestarting ? "animate-spin" : ""}`} />
              {isRestarting ? "Restarting…" : "Restart"}
            </button>
          )}
        </>
      );
    }
  }

  return (
    <div className="h-6 px-5 pt-1 flex items-center gap-1.5 text-caption shrink-0" aria-live="polite">
      {statusContent}
    </div>
  );
}

/** Repeated system events (same author firing the same schedule, or reminded about the same task) share a key. */
function repeatKey(m: Message): string | null {
  if (m.action_kind !== "schedule_fired" && m.action_kind !== "task_reminder") return null;
  try {
    const p = m.payload_json ? JSON.parse(m.payload_json) : {};
    const id = m.action_kind === "schedule_fired" ? p.schedule_id ?? p.name : p.task_number;
    return id === undefined || id === null ? null : `${m.action_kind}:${m.author_member_id}:${id}`;
  } catch {
    return null;
  }
}

type ActionLine = { first: Message; last: Message; count: number };

/** Folds consecutive repeats of the same event into one line with a count and a time range. */
export function collapseRepeats(items: Message[]): ActionLine[] {
  const lines: ActionLine[] = [];
  let lastKey: string | null = null;
  for (const m of items) {
    const key = repeatKey(m);
    const cur = lines[lines.length - 1];
    if (cur && key !== null && key === lastKey) {
      cur.last = m;
      cur.count++;
    } else {
      lines.push({ first: m, last: m, count: 1 });
    }
    lastKey = key;
  }
  return lines;
}

const ACTION_DAY_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const ACTION_DAY_YEAR_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

function formatActionDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.getFullYear() === new Date().getFullYear() ? ACTION_DAY_FMT.format(d) : ACTION_DAY_YEAR_FMT.format(d);
}

function actionSpan(first: Message, last: Message): string {
  if (first.id === last.id) return formatClock(last.created_at);
  if (sameDay(first.created_at, last.created_at)) {
    return `${formatClock(first.created_at)}–${formatClock(last.created_at)}`;
  }
  return `${formatActionDay(first.created_at)}–${formatActionDay(last.created_at)}`;
}

function actionRange(first: Message, last: Message, count: number): string {
  if (count > 1 && !sameDay(first.created_at, last.created_at)) {
    return `${count}× · ${formatActionDay(first.created_at)}–${formatActionDay(last.created_at)}`;
  }
  return count > 1 ? `${count}× · ${formatClock(first.created_at)}–${formatClock(last.created_at)}` : formatClock(last.created_at);
}

function ActionLineText({ line }: { line: ActionLine }) {
  const { first, last, count } = line;
  return (
    <>
      <span className="min-w-0 truncate">
        {first.author_display_name} {describeAction(last.action_kind, last.payload_json) ?? last.body_markdown}
      </span>
      <span title={count > 1 ? `${formatTimestamp(first.created_at)} – ${formatTimestamp(last.created_at)}` : formatTimestamp(last.created_at)} className="shrink-0">
        {actionRange(first, last, count)}
      </span>
    </>
  );
}

function groupByDay(items: Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const item of items) {
    const current = groups[groups.length - 1];
    if (current && sameDay(current[0].created_at, item.created_at)) current.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** Consecutive system events form one quiet disclosure, with per-day detail when expanded. */
const ActionMessageGroup = memo(function ActionMessageGroup({
  entryKey,
  items,
  onOpenChange,
}: {
  entryKey: string;
  items: Message[];
  onOpenChange?: (key: string, open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    onOpenChange?.(entryKey, next);
  };
  const lines = collapseRepeats(items);
  const first = items[0];
  const last = items[items.length - 1];
  const authors = Array.from(new Set(items.map((m) => m.author_display_name).filter(Boolean)));
  const summaryAuthors = authors.slice(0, 3).join(", ") + (authors.length > 3 ? ` +${authors.length - 3}` : "");

  const dayGroups = groupByDay(items);
  const spansDays = dayGroups.length > 1;
  const detailGroups = dayGroups.map((dayItems) => ({
    day: dayItems[0].created_at,
    // A single-day repeat expands to every firing; multi-day runs stay summarized per day.
    lines:
      lines.length === 1 && !spansDays
        ? dayItems.map((m) => ({ first: m, last: m, count: 1 }))
        : collapseRepeats(dayItems),
  }));

  return (
    <div className="px-3.5 md:px-6 py-1 flex flex-col items-center">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="h-7 px-2 rounded-control max-w-full flex items-center gap-1.5 font-mono text-caption text-fg-4 hover:bg-hover hover:text-fg transition-colors"
      >
        <ChevronRight className={`size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        {lines.length === 1 ? (
          <ActionLineText line={{ first, last, count: items.length }} />
        ) : (
          <>
            <span className="min-w-0 truncate">
              {lines.length} updates{summaryAuthors ? ` · ${summaryAuthors}` : ""}
            </span>
            <span title={`${formatTimestamp(first.created_at)} – ${formatTimestamp(last.created_at)}`} className="shrink-0">
              {actionSpan(first, last)}
            </span>
          </>
        )}
      </button>
      {open && (
        <div className="pt-1 pb-1 max-w-full flex flex-col items-center gap-2 animate-fade-in">
          {detailGroups.map((group) => (
            <div key={group.day} className="max-w-full flex flex-col items-center gap-0.5">
              {detailGroups.length > 1 && (
                <div className="font-mono text-caption text-fg-4">{formatDay(group.day)}</div>
              )}
              {group.lines.map((line) => (
                <div key={line.first.id} className="max-w-full flex items-center gap-2 font-mono text-caption text-fg-4">
                  <ActionLineText line={line} />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

/**
 * Seq of the first message that is unread for the viewer, or 0. Mirrors ListInbox: another member's
 * schedule firings and task reminders are addressed to that member, so they never open the unread section.
 */
export function firstUnreadSeq(messages: Message[], boundary: number, selfID: string): number {
  if (boundary <= 0) return 0;
  for (const m of messages) {
    if (m.seq <= boundary || m.author_member_id === selfID) continue;
    if (m.action_kind === "schedule_fired" || m.action_kind === "task_reminder") continue;
    return m.seq;
  }
  return 0;
}

type StreamEntry =
  | { kind: "message"; msg: Message; idx: number }
  | { kind: "action_group"; key: string; items: Message[]; firstIdx: number };

function buildStreamEntries(messages: Message[], newSeq: number): StreamEntry[] {
  const entries: StreamEntry[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.kind === "text" || isActionCardMessage(m)) {
      entries.push({ kind: "message", msg: m, idx: i });
      i++;
      continue;
    }
    const run: Message[] = [m];
    let j = i + 1;
    while (j < messages.length) {
      const next = messages[j];
      if (next.kind === "text" || isActionCardMessage(next)) break;
      if (newSeq > 0 && next.seq === newSeq) break;
      run.push(next);
      j++;
    }
    if (run.length >= 2) {
      entries.push({ kind: "action_group", key: `ag:${run[0].id}`, items: run, firstIdx: i });
    } else {
      entries.push({ kind: "message", msg: m, idx: i });
    }
    i = j;
  }
  return entries;
}

function DayDivider({ iso }: { iso: string }) {
  return (
    <div className="px-6 pt-5 pb-1 flex justify-center select-none">
      <span className="font-mono text-caption text-fg-4 whitespace-nowrap">{formatDay(iso)}</span>
    </div>
  );
}

function UnreadDivider() {
  return (
    <div data-unread-anchor="new" className="px-6 pt-3 pb-1 flex items-center gap-2 select-none animate-fade-in">
      <div className="flex-1 min-w-3 h-px bg-accent/50" />
      <span className="font-mono text-caption text-accent-text whitespace-nowrap">New messages</span>
      <div className="flex-1 min-w-3 h-px bg-accent/50" />
    </div>
  );
}

type InsertQuote = (message: Message | undefined, text?: string) => void;

/** Isolated composer so typing never re-renders the message list above it. */
function MessageComposer({
  spaceSlug,
  boot,
  conv,
  title,
  onSent,
  focusRef,
  quoteRef,
  onJumpToRef,
  focusNonce,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  conv: Conversation;
  title: string;
  onSent: () => void;
  focusRef: React.MutableRefObject<(() => void) | null>;
  quoteRef: React.MutableRefObject<InsertQuote | null>;
  onJumpToRef: (ref: MessageRef) => void;
  focusNonce?: number;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [composer, setComposer] = useState(() => readDraft(conv.id)?.text ?? "");
  const [quotes, setQuotes] = useState<DraftQuote[]>(() => readDraft(conv.id)?.quotes ?? []);
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const [sendKey] = useSendKey();
  const spellCheck = useSpellCheckAttr();
  const send = useSubmission(`${spaceSlug}:${boot.current_member.id}:${conv.id}`, deliver, true);
  const inviteAct = useAction();
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const composerRef = useRef(composer);
  composerRef.current = composer;

  const setComposerValue = useCallback((next: string) => {
    composerRef.current = next;
    if (textRef.current && textRef.current.value !== next) {
      textRef.current.value = next;
    }
    setComposer(next);
  }, []);

  const draft = useAttachmentDraft(spaceSlug, {
    initial: readDraft(conv.id)?.attachments,
    onAdded: (items) => {
      const el = textRef.current;
      const current = el?.value ?? composerRef.current;
      const start = el ? (el.selectionStart ?? current.length) : current.length;
      const end = el ? (el.selectionEnd ?? start) : start;
      const placeholders = items.map(({ attachment, index }) => formatAttachmentPlaceholder(index, attachment));
      const { nextText, nextCursor } = insertAttachmentPlaceholders(current, start, end, placeholders);
      setComposerValue(nextText);
      requestAnimationFrame(() => {
        const input = textRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(nextCursor, nextCursor);
      });
    },
    onRemoved: (removedIndex) => {
      const current = textRef.current?.value ?? composerRef.current;
      const nextText = removeAttachmentPlaceholder(current, removedIndex);
      if (nextText !== current) {
        setComposerValue(nextText);
      }
    },
  });
  const uploadingRef = useRef(draft.uploading);
  uploadingRef.current = draft.uploading;
  const pendingAttachmentsRef = useRef(draft.pending);
  pendingAttachmentsRef.current = draft.pending;

  useEffect(() => {
    return updateFlushRegistry.register({
      id: `composer:${conv.id}`,
      getBlockingReason: () => (uploadingRef.current ? "Attachment upload in progress" : null),
      flushBeforeRestart: async () => {
        writeDraft(conv.id, {
          text: composerRef.current,
          quotes: quotesRef.current,
          replyTo: null,
          attachments: pendingAttachmentsRef.current,
        });
      },
    });
  }, [conv.id]);

  // Hydrate an update-handoff draft if it arrives asynchronously after mount while composer is empty.
  useEffect(() => {
    const sync = () => {
      if (composerRef.current || quotesRef.current.length || composingRef.current || pendingAttachmentsRef.current.length > 0) return;
      const saved = readDraft(conv.id);
      if (saved?.text) setComposerValue(saved.text);
      if (saved?.quotes?.length) setQuotes(saved.quotes);
      if (saved?.attachments?.length) draft.replacePending(saved.attachments);
    };
    window.addEventListener("sumi:drafts", sync);
    return () => window.removeEventListener("sumi:drafts", sync);
  }, [conv.id, setComposerValue, draft.replacePending]);

  useEffect(() => {
    focusRef.current = () => textRef.current?.focus();
    quoteRef.current = (message, text) => {
      const quote = message && messageQuote(message, text);
      if (quote) {
        const previous = quotesRef.current;
        const index = previous.findIndex((q) => q.id === quote.id);
        if (index === -1 && previous.length >= maxQuotes) {
          toast(`You can quote up to ${maxQuotes} messages.`, "error");
          return;
        }
        setQuotes(index < 0 ? [...previous, quote] : previous.map((q, i) => i === index ? quote : q));
      } else {
        setComposerValue(appendQuoteToDraft(composerRef.current, text ?? message?.body_markdown ?? ""));
      }
      textRef.current?.focus();
    };
    return () => {
      focusRef.current = null;
      quoteRef.current = null;
    };
  }, [conv.id, focusRef, quoteRef, setComposerValue, toast]);

  useEffect(() => {
    if (!shouldAutoFocusComposer()) return;
    const el = textRef.current;
    if (el && document.activeElement !== el) {
      el.focus();
    }
  }, [conv.id, focusNonce]);

  useEffect(() => {
    writeDraft(conv.id, { text: composer, quotes, replyTo: null, attachments: draft.pending });
  }, [conv.id, composer, quotes, draft.pending]);

  useLayoutEffect(() => {
    if (composingRef.current) return;
    const el = textRef.current;
    if (!el) return;
    const prevScroll = el.scrollTop;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
    if (el.scrollHeight > 220) el.scrollTop = prevScroll;
  }, [composer, quotes.length]);

  const mentionMembers = useMentionMembers(spaceSlug, boot, conv.id, conv.kind === "dm" ? conv.peer_member_id : undefined);
  const isChannel = conv.kind === "public" || conv.kind === "private";
  const canManageMembers =
    boot.current_member.access_level !== "member" || (boot.current_member.permissions ?? []).includes("channel.manage_members");
  const outsideMentions = useMemo(
    () =>
      isChannel && mentionMembers.length > 0
        ? findMentionedOutsideMembers(composer, boot.members, mentionMembers, boot.current_member.id)
        : [],
    [isChannel, composer, boot.members, mentionMembers, boot.current_member.id],
  );
  const mentions = useMentionPicker({
    members: mentionMembers,
    extraMembers: isChannel ? boot.members : [],
    allowAll: isChannel,
    selfID: boot.current_member.id,
    value: composer,
    onChange: setComposerValue,
    inputRef: textRef,
  });

  function handleSend(e?: FormEvent) {
    e?.preventDefault();
    const body = (textRef.current?.value ?? composer).trim();
    if (composingRef.current || (!body && !draft.ids.length) || draft.uploading || send.busy) return;
    const message: Submission = {
      id: submissionID(),
      body: body || `Attached ${draft.pending.map((a) => a.name).join(", ")}`,
      attachmentIDs: draft.ids,
      quotes,
    };
    setComposerValue("");
    setQuotes([]);
    draft.clear();
    mentions.close();
    if (mobile) textRef.current?.blur();
    else textRef.current?.focus();
    void send.submit(message);
  }

  async function deliver({ id, body, attachmentIDs, quotes }: Submission) {
    const refs = quotes?.length ? quotes.map(quoteSpec) : undefined;
    const tempID = `optimistic:${id}`;
    if (!attachmentIDs.length) {
      const page = qc.getQueryData<MessagePage>(["messages", spaceSlug, conv.id]);
      const lastSeq = page?.messages.at(-1)?.seq ?? 0;
      mergeMessageIntoCache(qc, spaceSlug, conv.id, {
        id: tempID,
        space_id: boot.space.id,
        conversation_id: conv.id,
        seq: lastSeq + 1,
        author_member_id: boot.current_member.id,
        author_display_name: boot.current_member.display_name,
        author_kind: boot.current_member.kind,
        kind: "text",
        body_markdown: body,
        refs: quotes,
        created_at: new Date().toISOString(),
      });
    }
    onSent();
    try {
      const res = await api.sendMessage(spaceSlug, conv.id, body, undefined, attachmentIDs, refs, id);
      if (attachmentIDs.length) {
        mergeMessageIntoCache(qc, spaceSlug, conv.id, res.message);
      } else {
        replaceMessageInCache(qc, spaceSlug, conv.id, tempID, res.message);
      }
    } catch (err) {
      if (!attachmentIDs.length) removeMessageFromCache(qc, spaceSlug, conv.id, tempID);
      if (!isRetryableSendError(err)) throw err;
      enqueueOutboxMessage({ spaceSlug, convID: conv.id, bodyMarkdown: body, refs, attachmentIDs, idempotencyKey: id });
      toast("Offline — queued to send on reconnect", "info");
      return;
    }
    void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, conv.id] });
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
  }

  function insertMentionTrigger() {
    const el = textRef.current;
    const current = el?.value ?? composer;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const before = current.slice(0, start);
    const needsSpace = before.length > 0 && !/[\s(]$/.test(before);
    const insert = needsSpace ? " @" : "@";
    const next = before + insert + current.slice(end);
    const caret = before.length + insert.length;
    setComposerValue(next);
    window.requestAnimationFrame(() => {
      const box = textRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(caret, caret);
      mentions.detect();
    });
  }

  const mobile = useIsMobile();
  const [focused, setFocused] = useState(false);

  // Weak-network / offline outbox queue with automatic flush on reconnect.
  const [queued, setQueued] = useState<QueuedMessage[]>(() => listOutboxMessages(spaceSlug, conv.id));
  const flushingRef = useRef(false);

  useEffect(() => {
    setQueued(listOutboxMessages(spaceSlug, conv.id));
    return subscribeOutbox(() => {
      setQueued(listOutboxMessages(spaceSlug, conv.id));
    });
  }, [spaceSlug, conv.id]);

  const flushOutbox = useCallback(async () => {
    if (flushingRef.current) return;
    const pending = listOutboxMessages(spaceSlug, conv.id);
    if (pending.length === 0) return;
    flushingRef.current = true;
    let sentAny = false;
    try {
      for (const item of pending) {
        try {
          const res = await api.sendMessage(item.spaceSlug, item.convID, item.bodyMarkdown, item.replyToMessageID, item.attachmentIDs, item.refs, item.idempotencyKey ?? item.id);
          removeOutboxMessage(item.id);
          if (!item.replyToMessageID && res.message.conversation_id === item.convID) {
            mergeMessageIntoCache(qc, item.spaceSlug, item.convID, res.message);
          }
          sentAny = true;
        } catch (err) {
          if (isRetryableSendError(err)) break;
          toast(err instanceof Error ? err.message : "Failed to send queued message", "error");
          break;
        }
      }
      if (sentAny) {
        void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, conv.id] });
        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      }
    } finally {
      flushingRef.current = false;
    }
  }, [spaceSlug, conv.id, qc, toast]);

  useEffect(() => {
    const onReconnect = () => {
      void flushOutbox();
    };
    window.addEventListener("online", onReconnect);
    window.addEventListener("sumi:resume", onReconnect);
    return () => {
      window.removeEventListener("online", onReconnect);
      window.removeEventListener("sumi:resume", onReconnect);
    };
  }, [flushOutbox]);

  // Voice dictation: native iOS SFSpeechRecognizer bridge, or Web SpeechRecognition in browsers.
  // The macOS app has none; system dictation and voice input methods work in the composer there.
  const [dictating, setDictating] = useState(false);
  const speechPrefixRef = useRef("");
  const webSpeechRef = useRef<{ stop: () => void } | null>(null);
  const iosBridge = typeof window !== "undefined"
    ? (window as unknown as { __SUMI_IOS__?: { speechSupported?: boolean; startSpeech?: () => void; stopSpeech?: () => void } }).__SUMI_IOS__
    : undefined;
  // The macOS app's WKWebView exposes webkitSpeechRecognition but the system refuses it
  // (service-not-allowed), so web dictation is off there; a refusal elsewhere hides it too.
  const [webSpeechRefused, setWebSpeechRefused] = useState(() => webSpeechServiceRefused);
  const webSpeechCtor = typeof window !== "undefined" && !isDesktopShell() && !webSpeechRefused
    ? ((window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).SpeechRecognition ||
        (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition)
    : undefined;
  const speechAvailable = Boolean(iosBridge?.speechSupported || webSpeechCtor);

  useEffect(() => {
    const onSpeech = (ev: Event) => {
      const detail = (ev as CustomEvent<{ text?: string; isFinal?: boolean; recording?: boolean; error?: string }>).detail;
      if (!detail) return;
      if (detail.error) {
        setDictating(false);
        toast(detail.error, "error");
        return;
      }
      if (typeof detail.recording === "boolean") {
        setDictating(detail.recording);
      }
      if (typeof detail.text === "string" && detail.text.length > 0) {
        const prefix = speechPrefixRef.current;
        const sep = prefix && !/\s$/.test(prefix) ? " " : "";
        setComposerValue(prefix + sep + detail.text);
      }
    };
    window.addEventListener("sumi:speech", onSpeech);
    return () => window.removeEventListener("sumi:speech", onSpeech);
  }, [setComposerValue, toast]);

  function toggleDictation() {
    if (dictating) {
      if (iosBridge?.stopSpeech) {
        iosBridge.stopSpeech();
      } else {
        webSpeechRef.current?.stop();
        webSpeechRef.current = null;
      }
      setDictating(false);
      return;
    }
    speechPrefixRef.current = composerRef.current;
    if (iosBridge?.startSpeech) {
      iosBridge.startSpeech();
      setDictating(true);
      return;
    }
    if (typeof webSpeechCtor === "function") {
      try {
        const Rec = webSpeechCtor as new () => {
          continuous: boolean;
          interimResults: boolean;
          lang: string;
          onresult: ((e: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
          onerror: ((e: { error?: string }) => void) | null;
          onend: (() => void) | null;
          start: () => void;
          stop: () => void;
        };
        const rec = new Rec();
        rec.continuous = false;
        rec.interimResults = true;
        rec.lang = navigator.language || "zh-CN";
        rec.onresult = (e) => {
          let full = "";
          for (let i = 0; i < e.results.length; i++) {
            full += e.results[i][0]?.transcript ?? "";
          }
          if (full) {
            const prefix = speechPrefixRef.current;
            const sep = prefix && !/\s$/.test(prefix) ? " " : "";
            setComposerValue(prefix + sep + full);
          }
        };
        rec.onerror = (e) => {
          setDictating(false);
          if (e.error === "service-not-allowed") {
            webSpeechServiceRefused = true;
            setWebSpeechRefused(true);
            toast("Voice input is not available here.", "error");
            return;
          }
          if (e.error && e.error !== "aborted") toast(`Speech input: ${e.error}`, "error");
        };
        rec.onend = () => {
          setDictating(false);
          webSpeechRef.current = null;
        };
        webSpeechRef.current = rec;
        rec.start();
        setDictating(true);
      } catch {
        setDictating(false);
      }
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSend(e)}
      className={
        mobile
          ? "px-2.5 pt-1 pb-[max(0.375rem,calc(env(safe-area-inset-bottom,0px)-0.75rem))] focus-within:pb-1"
          : "px-5 pt-1 pb-3.5"
      }
    >
      <div
        {...draft.dropProps}
        className="relative chat-composer"
        data-dragging={draft.dragging || undefined}
      >
        <MentionPopup picker={mentions} />
        {send.status}
        {queued.length > 0 && (
          <div className="mx-2 mt-2 px-3 py-2 rounded-chip bg-subtle border border-line flex items-center gap-2 text-footnote animate-fade-in">
            <Clock className="size-3.5 text-fg-3 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-fg-2">
              {queued.length} queued {queued.length === 1 ? "message" : "messages"} · will send on reconnect
            </span>
            <button
              type="button"
              onClick={() => void flushOutbox()}
              className="text-caption font-medium text-accent hover:underline shrink-0"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => {
                for (const qItem of queued) removeOutboxMessage(qItem.id);
              }}
              className="text-caption text-fg-4 hover:text-danger shrink-0"
            >
              Discard
            </button>
          </div>
        )}
        {outsideMentions.length > 0 && (
          <div className="mx-2 mt-2 px-3 py-2 rounded-chip bg-busy-soft/60 border border-busy/25 flex items-center gap-2 text-footnote text-fg-2 animate-fade-in">
            <UserPlus className="size-3.5 text-busy shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              <span className="font-semibold text-fg">{outsideMentions.map((m) => `@${m.display_name}`).join(", ")}</span>{" "}
              {outsideMentions.length === 1 ? "isn't" : "aren't"} in #{title} and won&apos;t see or wake from this message.
            </span>
            {canManageMembers && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                loading={inviteAct.busy}
                onClick={() =>
                  void inviteAct.run(async () => {
                    for (const m of outsideMentions) {
                      await api.inviteToChannel(spaceSlug, conv.id, m.id);
                    }
                    toast(`Added ${outsideMentions.map((m) => m.display_name).join(", ")} to #${title}`, "success");
                    await qc.invalidateQueries({ queryKey: ["conv-members", spaceSlug, conv.id] });
                    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                  })
                }
              >
                Invite
              </Button>
            )}
          </div>
        )}
        {quotes.length > 0 && (
          <div className="px-3 pt-3 flex flex-col items-start gap-1 max-h-[30dvh] overflow-y-auto">
            {quotes.map((q) => (
              <MessageQuote key={q.id} quote={q} onOpen={onJumpToRef} onRemove={() => {
                setQuotes((prev) => prev.filter((v) => v.id !== q.id));
                textRef.current?.focus();
              }} />
            ))}
          </div>
        )}
        <textarea
          ref={textRef}
          rows={1}
          defaultValue={composer}
          spellCheck={spellCheck}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const next = e.currentTarget.value;
            composerRef.current = next;
            setComposer(next);
            mentions.detect();
          }}
          onChange={(e) => {
            if (composingRef.current || (e.nativeEvent as InputEvent | undefined)?.isComposing) return;
            const next = e.target.value;
            composerRef.current = next;
            setComposer(next);
            mentions.detect();
          }}
          onClick={mentions.detect}
          onPaste={draft.handlePaste}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            mentions.close();
          }}
          onKeyDown={(e) => {
            if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) return;
            if (mentions.handleKeyDown(e)) return;
            if (!mobile && isComposerSendEvent(e, sendKey)) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder={`Message ${conv.kind === "dm" ? title : "#" + title}`}
          aria-label={`Message ${conv.kind === "dm" ? title : "#" + title}`}
          className={`block w-full px-3 pb-1.5 ${quotes.length ? "pt-1.5 min-h-9" : "pt-3 min-h-[44px]"} ${mobile ? "text-[16px] leading-6" : "text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)]"} bg-transparent outline-none resize-none placeholder:text-fg-4 scroll-thin`}
        />
        <AttachmentDraftRow draft={draft} />
        <div className="px-2 pt-0.5 pb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-0.5">
            <AttachmentPicker draft={draft} />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={insertMentionTrigger}
              title="Mention someone (@)"
              aria-label="Mention someone"
              className="size-[30px] rounded-control hover:bg-hover text-fg-3 hover:text-fg flex items-center justify-center transition-colors"
            >
              <AtSign className="size-[18px]" />
            </button>
            {speechAvailable && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={toggleDictation}
                title={dictating ? "Stop voice input" : "Voice input"}
                aria-label={dictating ? "Stop voice input" : "Voice input"}
                className={`size-[30px] rounded-control flex items-center justify-center transition-colors ${
                  dictating
                    ? "bg-danger-soft text-danger animate-pulse"
                    : "hover:bg-hover text-fg-3 hover:text-fg"
                }`}
              >
                <svg viewBox="0 0 24 24" className="size-[17px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0" />
                  <path d="M12 18v3" />
                </svg>
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 md:gap-3">
            <span className={`font-kbd text-label text-fg-4 hidden ${composer ? "" : "md:inline"}`}>
              {sendKey === "mod_enter" ? (
                <>
                  <kbd>{isMacPlatform() ? "⌘" : "Ctrl"}+Enter</kbd> send · <kbd>Enter</kbd> newline
                </>
              ) : (
                <>
                  <kbd>Enter</kbd> send · <kbd>Shift+Enter</kbd> newline
                </>
              )}
            </span>
            {mobile && focused && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => textRef.current?.blur()}
                title="Hide keyboard"
                aria-label="Hide keyboard"
                className="size-9 rounded-control bg-accent-soft text-accent-text active:brightness-95 grid place-items-center"
              >
                <ChevronDown className="size-[18px]" strokeWidth={2.25} />
              </button>
            )}
            <button
              type="submit"
              onMouseDown={(e) => e.preventDefault()}
              aria-label="Send"
              title={sendKey === "mod_enter" ? `Send (${isMacPlatform() ? "⌘" : "Ctrl"}+Enter)` : "Send (Enter)"}
              disabled={(!composer.trim() && draft.ids.length === 0) || draft.uploading || send.busy}
              className="chat-send"
            >
              <Send className="size-4" />
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}

/** Memoized single message row so scroll-state flips and single-row menus skip reconciling unchanged rows. */
const MessageRow = memo(function MessageRow({
  spaceSlug,
  convSlug,
  boot,
  m,
  author,
  grouped,
  animateArrival,
  showDay,
  showNew,
  highlighted,
  isArchived,
  isMobile,
  canGovern,
  creatingTask,
  editing,
  canEdit,
  newTaskTitle,
  taskBusy,
  taskInputSpellCheck,
  reactionPickerOpen,
  moreMenuOpen,
  quickEmoji,
  readAgents,
  threadUnreadCount,
  onOpenDetail,
  onOpenDM,
  onReviewAgentProposal,
  onReply,
  onQuote,
  onStartTask,
  onChangeTaskTitle,
  onCancelTask,
  onSubmitTask,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onToggleReaction,
  onReactionPickerChange,
  onMoreMenuChange,
  onCopyText,
  onCopyLink,
  onOpenMobileSheet,
  onJumpToRef,
}: {
  spaceSlug: string;
  convSlug: string;
  boot: BootstrapData;
  m: Message;
  author?: Member;
  grouped: boolean;
  animateArrival: boolean;
  showDay: boolean;
  showNew: boolean;
  highlighted: boolean;
  isArchived: boolean;
  isMobile: boolean;
  canGovern: boolean;
  creatingTask: boolean;
  editing: boolean;
  canEdit: boolean;
  newTaskTitle: string;
  taskBusy: boolean;
  taskInputSpellCheck?: boolean;
  reactionPickerOpen: boolean;
  moreMenuOpen: boolean;
  quickEmoji: ReactionEmoji;
  readAgents?: Member[];
  threadUnreadCount?: number;
  onOpenDetail: (t: DetailTarget) => void;
  onOpenDM?: (memberID: string) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
  onReply: (messageID: string) => void;
  onQuote: (message: Message) => void;
  onStartTask: (messageID: string) => void;
  onChangeTaskTitle: (title: string) => void;
  onCancelTask: () => void;
  onSubmitTask: (e: FormEvent, sourceMsgID: string) => void;
  onStartEdit: (messageID: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (messageID: string, body: string) => Promise<void>;
  onToggleReaction: (messageID: string, emoji: ReactionEmoji, reacted: boolean) => void;
  onReactionPickerChange: (messageID: string, open: boolean) => void;
  onMoreMenuChange: (messageID: string, open: boolean) => void;
  onCopyText: (body: string) => void;
  onCopyLink: (messageID: string) => void;
  onOpenMobileSheet?: (m: Message) => void;
  onJumpToRef?: (ref: MessageRef) => void;
}) {
  const toolbarPinned = reactionPickerOpen || moreMenuOpen;
  const retiredAuthor = !author ? boot.retired_members?.find((rm) => rm.id === m.author_member_id) : undefined;
  const [localPreviewPath, setLocalPreviewPath] = useState<string | null>(null);
  const openAttachmentRef = useRef<((attachmentID: string) => void) | null>(null);
  const toast = useToast();
  const [sendKey] = useSendKey();
  const editSpellCheck = useSpellCheckAttr();
  const [editText, setEditText] = useState(m.body_markdown);
  const [editSaving, setEditSaving] = useState(false);
  const editRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!editing) return;
    setEditText(m.body_markdown);
    const frame = requestAnimationFrame(() => {
      const el = editRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [editing, m.id]);

  useLayoutEffect(() => {
    if (!editing) return;
    const el = editRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [editing, editText]);

  const submitEdit = async () => {
    const body = editText.trim();
    if (!body || editSaving) return;
    if (body === m.body_markdown.trim()) {
      onCancelEdit();
      return;
    }
    setEditSaving(true);
    try {
      await onSaveEdit(m.id, body);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn’t edit message. Try again.", "error");
    } finally {
      setEditSaving(false);
    }
  };

  return (
    <div
      data-message-id={m.id}
      data-stream-id={m.id}
      data-stream-seq={m.seq}
      className={animateArrival ? "animate-rise-in" : undefined}
    >
      {showDay && <DayDivider iso={m.created_at} />}
      {showNew && <UnreadDivider />}
      {isActionCardMessage(m) ? (
        <article className="msg-row px-2 md:px-5 pt-3 pb-1 flex items-start gap-3">
          <div className="w-[27px] shrink-0">
            <button
              type="button"
              onClick={() => onOpenDetail(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
              className="block mt-0.5"
              aria-label={m.author_kind === "agent" ? `Inspect ${m.author_display_name}` : `View ${m.author_display_name}`}
            >
              <MemberAvatar
                id={m.author_member_id}
                name={m.author_display_name ?? "?"}
                kind={m.author_kind ?? "human"}
                size="sm"
                state={author?.agent?.runtime_state}
              />
            </button>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-1.5 min-h-[21px] min-w-0">
              <button
                type="button"
                onClick={() => onOpenDetail(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
                className={`text-[length:var(--msg-font-size)] leading-[1.4] font-bold ${retiredAuthor ? "text-fg-3" : "text-fg"} hover:underline decoration-[1.5px] underline-offset-[3px] min-w-0 truncate`}
              >
                {m.author_display_name}
              </button>
              {retiredAuthor && <span className="font-mono text-label text-fg-4 shrink-0">retired</span>}
              <span title={formatTimestamp(m.created_at)} className="font-mono text-caption text-fg-3 shrink-0 whitespace-nowrap">
                {formatClock(m.created_at)}
              </span>
            </div>
            <ActionCard
              spaceSlug={spaceSlug}
              message={m}
              canGovern={canGovern}
              onReviewAgentProposal={onReviewAgentProposal}
              onInspectAgent={(memberID) => onOpenDetail({ kind: "agent", memberID })}
            />
          </div>
        </article>
      ) : m.kind !== "text" ? (
        <div className="msg-row px-3.5 md:px-6 py-1 flex items-center justify-center gap-2 font-mono text-caption text-fg-4">
          <ActionLineText line={{ first: m, last: m, count: 1 }} />
        </div>
      ) : (
        <article
          onClick={(e) => {
            if (!isMobile || !onOpenMobileSheet) return;
            const el = e.target as HTMLElement | null;
            if (el?.closest("a, button, input, textarea, pre, img, [role='button']")) return;
            if (window.getSelection?.()?.toString().trim()) return;
            onOpenMobileSheet(m);
          }}
          className={`msg-row relative px-2 md:px-5 ${grouped ? "pt-1" : "pt-3"} pb-1 flex items-start gap-3 group transition-colors duration-150 ${
            highlighted ? "bg-accent-soft" : toolbarPinned ? "bg-hover/60" : "hover:bg-hover/60"
          }`}
        >
          <div className="w-[27px] shrink-0">
            {grouped ? (
              <span title={formatTimestamp(m.created_at)} className="flex justify-end whitespace-nowrap font-mono text-label leading-[var(--msg-line-height)] text-fg-4 opacity-0 group-hover:opacity-100 transition-opacity">
                {formatClock(m.created_at)}
              </span>
            ) : (
              <button
                onClick={() => onOpenDetail(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
                className="block mt-0.5"
                aria-label={m.author_kind === "agent" ? `Inspect ${m.author_display_name}` : `View ${m.author_display_name}`}
              >
                <MemberAvatar
                  id={m.author_member_id}
                  name={m.author_display_name ?? "?"}
                  kind={m.author_kind ?? "human"}
                  size="sm"
                  state={author?.agent?.runtime_state}
                />
              </button>
            )}
          </div>
          <div className="min-w-0 flex-1">
            {!grouped && (
              <div className="flex items-baseline gap-1.5 min-h-[21px] min-w-0">
                <MemberHoverCard
                  boot={boot}
                  member={author}
                  onInspect={(member) => onOpenDetail(memberDetailTarget(member))}
                  onMessage={onOpenDM}
                >
                  <button
                    type="button"
                    onClick={() => onOpenDetail(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
                    className={`text-[length:var(--msg-font-size)] leading-[1.4] font-bold ${retiredAuthor ? "text-fg-3" : "text-fg"} hover:underline decoration-[1.5px] underline-offset-[3px] min-w-0 truncate`}
                  >
                    {m.author_display_name}
                  </button>
                </MemberHoverCard>
                {retiredAuthor && <span className="font-mono text-label text-fg-4 shrink-0">retired</span>}
                <span title={formatTimestamp(m.created_at)} className="font-mono text-caption text-fg-3 shrink-0 whitespace-nowrap">
                  {formatClock(m.created_at)}
                </span>
                {m.edited_at && (
                  <span title={`Edited ${formatTimestamp(m.edited_at)}`} className="font-mono text-caption text-fg-4 shrink-0 whitespace-nowrap">
                    edited
                  </span>
                )}
              </div>
            )}
            <MessageRefs
              refs={m.refs}
              onOpenMessage={onJumpToRef}
              onOpenArtifact={(artifactID) => onOpenDetail({ kind: "artifact", artifactID })}
            />
            {editing ? (
              <div className="mt-0.5">
                <textarea
                  ref={editRef}
                  value={editText}
                  spellCheck={editSpellCheck}
                  onChange={(e) => setEditText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      onCancelEdit();
                    } else if (isComposerSendEvent(e, sendKey)) {
                      e.preventDefault();
                      void submitEdit();
                    }
                  }}
                  aria-label="Edit message"
                  className="w-full min-h-[84px] resize-y rounded-container border border-line bg-card px-3 py-2 text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)] text-fg outline-none focus:border-accent focus:shadow-[var(--ring)] transition-colors"
                />
                <div className="mt-1.5 flex items-center gap-2">
                  <Button size="sm" loading={editSaving} disabled={!editText.trim() || editSaving} onClick={() => void submitEdit()}>
                    Save
                  </Button>
                  <Button size="sm" variant="ghost" onClick={onCancelEdit} disabled={editSaving}>
                    Cancel
                  </Button>
                  <span className="text-caption text-fg-4">
                    {sendKey === "mod_enter" ? `${isMacPlatform() ? "⌘" : "Ctrl"}+Enter` : "Enter"} to save · Esc to cancel
                  </span>
                </div>
              </div>
            ) : m.body_markdown.trim() !== "" ? (
              <div data-quote-source="true" className="text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)] text-fg md">
                <CollapsibleMessage messageID={m.id}>
                  <MessageBody
                    body={m.body_markdown}
                    members={boot.members}
                    tasks={boot.tasks}
                    attachments={m.attachments}
                    boot={boot}
                    selfID={boot.current_member.id}
                    fileResolveContext={m.author_kind === "agent" ? { spaceSlug, agentID: m.author_member_id } : undefined}
                    onSelectMember={(member) => onOpenDetail(memberDetailTarget(member))}
                    onSelectTask={(tk) => onOpenDetail({ kind: "task", taskID: tk.id })}
                    onSelectArtifact={(idOrSlug) => onOpenDetail({ kind: "artifact", artifactID: idOrSlug })}
                    onSelectAttachment={(att) => openAttachmentRef.current?.(att.id)}
                    onOpenWorkspaceFile={
                      m.author_kind === "agent"
                        ? (filePath) =>
                            onOpenDetail({
                              kind: "agent",
                              memberID: m.author_member_id,
                              tab: "workspace",
                              filePath,
                              openNonce: Date.now(),
                            })
                        : undefined
                    }
                    onOpenMemoryFile={
                      m.author_kind === "agent"
                        ? (filePath) =>
                            onOpenDetail({
                              kind: "agent",
                              memberID: m.author_member_id,
                              tab: "memory",
                              filePath,
                              openNonce: Date.now(),
                            })
                        : undefined
                    }
                    onOpenLocalFile={m.author_kind === "agent" ? (filePath) => setLocalPreviewPath(filePath) : undefined}
                  />
                </CollapsibleMessage>
              </div>
            ) : null}
            {grouped && m.edited_at && !editing && (
              <div title={`Edited ${formatTimestamp(m.edited_at)}`} className="text-caption text-fg-4">
                edited
              </div>
            )}
            {isArtifactRefMessage(m) && (
              <ArtifactRefCard
                message={m}
                boot={boot}
                onOpenArtifact={(artifactID) => onOpenDetail({ kind: "artifact", artifactID })}
              />
            )}
            {localPreviewPath && (
              <LocalFilePreviewModal
                spaceSlug={spaceSlug}
                agentID={m.author_member_id}
                filePath={localPreviewPath}
                onClose={() => setLocalPreviewPath(null)}
              />
            )}

            <MessageAttachments
              spaceSlug={spaceSlug}
              attachments={m.attachments}
              showIndexBadges={hasAttachmentPlaceholder(m.body_markdown)}
              openAttachmentRef={openAttachmentRef}
            />

            <MessageTaskLinks message={m} onOpenTask={(taskID) => onOpenDetail({ kind: "task", taskID })} />

            <MessageReactions
              reactions={m.reactions}
              members={boot.members}
              onToggle={(emoji, reacted) => onToggleReaction(m.id, emoji, reacted)}
            />

            {creatingTask && (
              <form onSubmit={(e) => onSubmitTask(e, m.id)} className="mt-2.5 flex items-center gap-2 max-w-[560px] animate-rise-in">
                <input
                  autoFocus
                  value={newTaskTitle}
                  spellCheck={taskInputSpellCheck}
                  onChange={(e) => onChangeTaskTitle(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && onCancelTask()}
                  placeholder="Task title"
                  className="flex-1 h-9 px-3 rounded-container border border-accent bg-card text-callout outline-none shadow-[var(--ring)]"
                />
                <Button type="submit" size="sm" loading={taskBusy} disabled={!newTaskTitle.trim()}>
                  Create task
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={onCancelTask}>
                  Cancel
                </Button>
              </form>
            )}

            {m.reply_count && m.reply_count > 0 && m.thread_conversation_id ? (
              <ThreadReplySummary
                replyCount={m.reply_count}
                unreadCount={threadUnreadCount}
                lastReplyAt={m.last_reply_at}
                replies={m.latest_replies}
                onOpen={() =>
                  onOpenDetail({
                    kind: "thread",
                    threadConvID: m.thread_conversation_id!,
                    rootMessageID: m.id,
                    parentSlug: convSlug,
                    fromChannelID: convSlug ? m.conversation_id : undefined,
                  })
                }
              />
            ) : null}

            <AgentReadReceipts
              agents={readAgents}
              boot={boot}
              onSelectAgent={(memberID) => onOpenDetail({ kind: "agent", memberID })}
            />
          </div>

          {!isArchived && !isMobile && (
            <div
              className={`absolute right-5 -top-3.5 ${
                toolbarPinned
                  ? "opacity-100 pointer-events-auto"
                  : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto"
              } flex items-center gap-0.5 bg-card border border-line-seam rounded-container p-1 shadow-md z-20`}
            >
              <QuickReactionButton
                reactions={m.reactions}
                favorite={quickEmoji}
                onToggle={(emoji, reacted) => onToggleReaction(m.id, emoji, reacted)}
              />
              <ReactionPickerButton
                compact
                reactions={m.reactions}
                open={reactionPickerOpen}
                onOpenChange={(open) => onReactionPickerChange(m.id, open)}
                onToggle={(emoji, reacted) => onToggleReaction(m.id, emoji, reacted)}
              />
              <button
                type="button"
                title="Reply in thread"
                aria-label="Reply"
                onClick={() => onReply(m.id)}
                className="size-7 rounded-chip text-fg-3 hover:bg-hover hover:text-fg flex items-center justify-center transition-colors"
              >
                <CornerUpLeft className="size-4" />
              </button>
              <button
                type="button"
                title="Create task from message"
                aria-label="Create task"
                onClick={() => onStartTask(m.id)}
                className="size-7 rounded-chip text-fg-3 hover:bg-hover hover:text-fg flex items-center justify-center transition-colors"
              >
                <ListPlus className="size-4" />
              </button>
              <Menu
                width={160}
                onOpenChange={(open) => onMoreMenuChange(m.id, open)}
                trigger={(open, toggle) => (
                  <button
                    type="button"
                    title="More message actions"
                    aria-label="More message actions"
                    aria-expanded={open}
                    onClick={toggle}
                    className={`size-7 rounded-chip text-fg-3 hover:bg-hover hover:text-fg flex items-center justify-center transition-colors ${
                      open ? "bg-hover text-fg" : ""
                    }`}
                  >
                    <MoreHorizontal className="size-4" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {canEdit && (
                      <MenuItem
                        icon={<Pencil />}
                        onSelect={() => {
                          close();
                          onStartEdit(m.id);
                        }}
                      >
                        Edit message
                      </MenuItem>
                    )}
                    <MenuItem
                      icon={<MessageSquareQuote />}
                      onSelect={() => {
                        close();
                        onQuote(m);
                      }}
                    >
                      Quote in reply
                    </MenuItem>
                    <MenuItem
                      icon={<Copy />}
                      onSelect={() => {
                        close();
                        onCopyText(m.body_markdown);
                      }}
                    >
                      Copy text
                    </MenuItem>
                    <MenuItem
                      icon={<Link2 />}
                      onSelect={() => {
                        close();
                        onCopyLink(m.id);
                      }}
                    >
                      Copy link
                    </MenuItem>
                  </>
                )}
              </Menu>
            </div>
          )}
        </article>
      )}
    </div>
  );
});

function isWindowActive(): boolean {
  if (typeof document === "undefined") return true;
  if (document.visibilityState !== "visible") return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

function useWindowActive(): boolean {
  const [active, setActive] = useState<boolean>(isWindowActive);
  useEffect(() => {
    const sync = () => setActive(isWindowActive());
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return active;
}

export function ConversationView({
  spaceSlug,
  boot,
  conv,
  focus,
  composerFocusNonce,
  activeDetail,
  covered = false,
  onOpenDetail,
  onOpenConversation,
  onOpenDM,
  onReviewAgentProposal,
  onArchived,
  onUnarchived,
  onDeleted,
  onMobileBack,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  conv: Conversation;
  focus?: MessageFocus;
  composerFocusNonce?: number;
  activeDetail?: DetailTarget | null;
  covered?: boolean;
  onOpenDetail: (t: DetailTarget) => void;
  onOpenConversation?: (convID: string, focusMessageID?: string) => void;
  onOpenDM?: (memberID: string) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
  onArchived?: (conv: Conversation) => void;
  onUnarchived?: (conv: Conversation) => void;
  onDeleted?: () => void;
  onMobileBack?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [creatingTaskOnMsg, setCreatingTaskOnMsg] = useState<string | null>(null);
  const [editingMessageID, setEditingMessageID] = useState<string | null>(null);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const taskInputSpellCheck = useSpellCheckAttr();
  const [reactionPickerMsgID, setReactionPickerMsgID] = useState<string | null>(null);
  const [moreMenuMsgID, setMoreMenuMsgID] = useState<string | null>(null);
  const [openActionGroups, setOpenActionGroups] = useState<Set<string>>(() => new Set());
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [webhooksOpen, setWebhooksOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [mobileSheetMsg, setMobileSheetMsg] = useState<Message | null>(null);
  const isMobile = useIsMobile();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameSlug, setRenameSlug] = useState("");
  const [renameTopic, setRenameTopic] = useState("");
  const taskAction = useAction();
  const notify = useAction();
  const archiveAct = useAction();
  const channelEditAct = useAction();
  const composerFocusRef = useRef<(() => void) | null>(null);
  const composerQuoteRef = useRef<InsertQuote | null>(null);
  const quoteMessage = useCallback((message: Message) => composerQuoteRef.current?.(message), []);
  const isArchived = Boolean(conv.archived_at);
  const canGovern = boot.current_member.access_level !== "member";
  const isChannel = conv.kind === "public" || conv.kind === "private";

  const windowActive = useWindowActive() && !covered;
  const prevWindowActiveRef = useRef(windowActive);
  const lastMarkedSeqRef = useRef(0);
  const lastAutoRefetchSeqRef = useRef(0);

  const msgsQ = useQuery({
    queryKey: ["messages", spaceSlug, conv.id],
    queryFn: () => api.listMessages(spaceSlug, conv.id, !covered && isWindowActive()),
    refetchOnMount: "always",
  });
  const tailMessages = msgsQ.data?.messages;
  const isNew = useArrivals(conv.id, tailMessages);
  const lastTailMsg = tailMessages && tailMessages.length > 0 ? tailMessages[tailMessages.length - 1] : undefined;
  const { ref: scrollRef, onScroll, newCount, farFromEnd, jumpToEnd, syncScrollTop } = useStickToBottom({
    streamKey: conv.id,
    count: tailMessages?.length ?? 0,
    lastSeq: lastTailMsg?.seq,
    lastId: lastTailMsg?.id,
    anchorId: "new",
  });

  useEffect(() => {
    return updateFlushRegistry.register({
      id: `scroll:${conv.id}`,
      captureState: () => {
        const el = scrollRef.current;
        if (!el) return {};
        return { scroll_conv_id: conv.id, scroll_top: Math.round(el.scrollTop) };
      },
    });
  }, [conv.id, scrollRef]);
  const history = useOlderMessages({
    spaceSlug,
    convID: conv.id,
    latest: tailMessages,
    latestHasMore: msgsQ.data?.has_more,
    scrollRef,
    onAdjustScroll: syncScrollTop,
  });
  const messages = history.messages;
  const { jump, highlighted: highlightedMsgID, clear: clearJump } = useMessagePosition({
    scrollRef, messages, focus, ensureSeqLoaded: history.ensureSeqLoaded, failed: msgsQ.isError,
    sync: syncScrollTop, remember: `${boot.current_member.id}:${conv.id}`,
  });
  const agentReadMap = useMemo(
    () => buildAgentReadMap(messages, msgsQ.data?.agent_reads, boot.members),
    [messages, msgsQ.data?.agent_reads, boot.members],
  );
  const reactions = useReactionToggle(
    spaceSlug,
    conv.id,
    (messageID, next) => {
      history.patchMessage(messageID, (m) => ({ ...m, reactions: next }));
    },
    boot.current_member.id,
  );

  useEffect(() => {
    setCreatingTaskOnMsg(null);
    setEditingMessageID(null);
    setReactionPickerMsgID(null);
    setSearchOpen(false);
  }, [conv.id]);

  useEffect(() => {
    const onOpenConvSearch = () => {
      setSearchOpen(true);
      setSearchFocusNonce((n) => n + 1);
    };
    window.addEventListener("sumi:open-conv-search", onOpenConvSearch);
    return () => window.removeEventListener("sumi:open-conv-search", onOpenConvSearch);
  }, []);

  const handleJumpToSearchHit = useCallback((hit: SearchHit) => jump(hit.message_id, hit.seq), [jump]);
  const handleJumpToRef = useCallback((ref: MessageRef) => {
    if (ref.conversation_id && ref.conversation_id !== conv.id) {
      onOpenConversation?.(ref.conversation_id, ref.id);
    } else {
      jump(ref.id, ref.seq);
    }
  }, [conv.id, onOpenConversation, jump]);

  const peer = conv.kind === "dm" ? boot.members.find((m) => m.id === conv.peer_member_id) : undefined;
  const title = conv.kind === "dm" ? conv.peer_display_name ?? "Direct message" : conv.slug ?? "";
  const level = conv.notify_level ?? "all";
  const readSeq = msgsQ.data?.read_seq ?? 0;
  // The unread boundary of this visit: later fetches advance the watermark, the divider stays put.
  const settled = msgsQ.isFetchedAfterMount || msgsQ.isError;
  const [unreadBase, setUnreadBase] = useState<number | null>(null);
  const boundary = unreadBase ?? readSeq;

  useEffect(() => {
    setUnreadBase(null);
    lastMarkedSeqRef.current = 0;
    lastAutoRefetchSeqRef.current = 0;
  }, [conv.id]);
  useEffect(() => {
    if (settled && unreadBase === null && msgsQ.data) setUnreadBase(msgsQ.data.read_seq);
  }, [settled, msgsQ.data, unreadBase]);

  const hasUnreadTail = Boolean(
    msgsQ.data &&
      msgsQ.data.messages.some(
        (m) => m.seq > msgsQ.data.read_seq && m.author_member_id !== boot.current_member.id,
      ),
  );
  const latestTailSeq = lastTailMsg?.seq ?? 0;
  const serverLatestSeq = Math.max(0, (conv.next_seq ?? 1) - 1);

  // Self-heal if bootstrap/inbox already knows about newer messages than the loaded tail
  // (e.g. an SSE event was missed while the conversation was open or cached).
  useEffect(() => {
    if (!msgsQ.isFetchedAfterMount || msgsQ.isFetching) return;
    if (serverLatestSeq > latestTailSeq && lastAutoRefetchSeqRef.current < serverLatestSeq) {
      lastAutoRefetchSeqRef.current = serverLatestSeq;
      void msgsQ.refetch();
    }
  }, [msgsQ.isFetchedAfterMount, msgsQ.isFetching, serverLatestSeq, latestTailSeq, msgsQ.refetch]);

  // When returning to an already-open conversation after the window was hidden/blurred,
  // anchor the New divider at the pre-read watermark before marking messages read.
  useEffect(() => {
    const becameActive = windowActive && !prevWindowActiveRef.current;
    prevWindowActiveRef.current = windowActive;
    if (becameActive && msgsQ.data && (hasUnreadTail || conv.unread_count > 0)) {
      setUnreadBase(msgsQ.data.read_seq);
    }
  }, [windowActive, msgsQ.data, hasUnreadTail, conv.unread_count]);

  // Clear sidebar unread badge & inbox entry on open/focus and advance server read_seq if needed.
  // Never mark read while the window is hidden/unfocused or before the mount fetch has loaded fresh messages.
  const inBootInbox = boot.inbox.some((i) => i.conversation_id === conv.id);
  useEffect(() => {
    if (!windowActive) return;
    if (conv.unread_count <= 0 && conv.mention_count <= 0 && !inBootInbox && !hasUnreadTail) return;
    if (!msgsQ.isFetchedAfterMount || msgsQ.isFetching || !msgsQ.data) return;
    if (!hasUnreadTail && serverLatestSeq > latestTailSeq && lastAutoRefetchSeqRef.current < serverLatestSeq) return;
    qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        conversations: prev.conversations.map((c) =>
          c.id === conv.id ? { ...c, unread_count: 0, mention_count: 0 } : c,
        ),
        inbox: prev.inbox.filter((i) => i.conversation_id !== conv.id),
      };
    });
    const targetSeq = Math.max(latestTailSeq, msgsQ.data.read_seq);
    if (targetSeq > lastMarkedSeqRef.current || conv.unread_count > 0 || conv.mention_count > 0 || inBootInbox) {
      lastMarkedSeqRef.current = targetSeq;
      void api
        .markRead(spaceSlug, conv.id, targetSeq)
        .then(() => {
          qc.setQueryData<typeof msgsQ.data>(["messages", spaceSlug, conv.id], (prev) =>
            prev ? { ...prev, read_seq: Math.max(prev.read_seq, targetSeq) } : prev,
          );
          void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["me"] });
        })
        .catch(() => {});
    }
  }, [
    windowActive,
    conv.id,
    conv.unread_count,
    conv.mention_count,
    inBootInbox,
    hasUnreadTail,
    latestTailSeq,
    serverLatestSeq,
    msgsQ.data,
    msgsQ.isFetching,
    msgsQ.isFetchedAfterMount,
    qc,
    spaceSlug,
  ]);

  const membersQ = useQuery({
    queryKey: ["conv-members", spaceSlug, conv.id],
    queryFn: () => api.listConversationMembers(spaceSlug, conv.id),
    enabled: conv.kind === "public" || conv.kind === "private",
  });
  const memberCount = membersQ.data?.members.length;
  const activeChannelTasks = useMemo(
    () => boot.tasks.filter((t) => t.channel_id === conv.id && t.status !== "done" && t.status !== "closed").length,
    [boot.tasks, conv.id],
  );
  const channelArtifactsCount = useMemo(
    () => (boot.artifacts ?? []).filter((a) => a.channel_id === conv.id).length,
    [boot.artifacts, conv.id],
  );
  const channelThreadsQ = useQuery({
    queryKey: ["channel-threads", spaceSlug, conv.id],
    queryFn: () => api.listChannelThreads(spaceSlug, conv.id).then((r) => r.threads),
    enabled: isChannel,
  });
  const workingByThread = useMemo(() => workingAgentsByThread(boot.members), [boot.members]);
  const channelThreadsSummary = useMemo(() => {
    const list = channelThreadsQ.data ?? [];
    let activeCount = 0;
    let hasUnread = false;
    let hasWorking = false;
    for (const t of list) {
      if (workingByThread.has(t.thread_conversation_id)) hasWorking = true;
      if (isChannelThreadActive(t, workingByThread)) {
        activeCount++;
        if (t.unread_count > 0) hasUnread = true;
      }
    }
    return { activeCount, hasUnread, hasWorking };
  }, [channelThreadsQ.data, workingByThread]);
  const threadUnreadByID = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of channelThreadsQ.data ?? []) {
      if (t.unread_count > 0) map.set(t.thread_conversation_id, t.unread_count);
    }
    return map;
  }, [channelThreadsQ.data]);
  const quickEmoji = useQuickReactionEmoji();
  const memberByID = useMemo(() => new Map(boot.members.map((m) => [m.id, m])), [boot.members]);
  const newSeq = useMemo(() => (messages ? firstUnreadSeq(messages, boundary, boot.current_member.id) : 0), [messages, boundary, boot.current_member.id]);
  const streamEntries = useMemo(() => (messages ? buildStreamEntries(messages, newSeq) : []), [messages, newSeq]);

  const handleReplyToMessage = useCallback(
    (messageID: string) => {
      const m = messages?.find((x) => x.id === messageID);
      if (!m) return;
      onOpenDetail({
        kind: "thread",
        threadConvID: m.thread_conversation_id ?? "",
        rootMessageID: m.id,
        parentSlug: conv.slug ?? "dm",
        fromChannelID: m.conversation_id,
        pendingRoot: m.thread_conversation_id ? undefined : m,
      });
    },
    [messages, onOpenDetail, conv.slug],
  );
  const handleStartTask = useCallback((messageID: string) => {
    setNewTaskTitle("");
    setCreatingTaskOnMsg(messageID);
  }, []);
  const handleCancelTask = useCallback(() => setCreatingTaskOnMsg(null), []);
  const handleReactionPickerChange = useCallback((messageID: string, open: boolean) => {
    setReactionPickerMsgID(open ? messageID : null);
  }, []);
  const handleMoreMenuChange = useCallback((messageID: string, open: boolean) => {
    setMoreMenuMsgID(open ? messageID : null);
  }, []);
  const handleToggleReaction = useCallback(
    (messageID: string, emoji: ReactionEmoji, reacted: boolean) => {
      void reactions.toggle(messageID, emoji, reacted);
    },
    [reactions.toggle],
  );
  const handleCopyText = useCallback(
    (body: string) => {
      void navigator.clipboard?.writeText(body).then(() => toast("Copied message text", "success"));
    },
    [toast],
  );
  const handleCopyLink = useCallback(
    (messageID: string) => {
      const link = `${window.location.origin}${window.location.pathname}#${spaceSlug}/c/${conv.id}/m/${messageID}`;
      void navigator.clipboard?.writeText(link).then(() => toast("Copied message link", "success"));
    },
    [spaceSlug, conv.id, toast],
  );
  const handleStartEdit = useCallback((messageID: string) => {
    setCreatingTaskOnMsg(null);
    setReactionPickerMsgID(null);
    setMoreMenuMsgID(null);
    setEditingMessageID(messageID);
  }, []);
  const handleCancelEdit = useCallback(() => setEditingMessageID(null), []);
  const handleSaveEdit = useCallback(
    async (messageID: string, body: string) => {
      const res = await api.updateMessage(spaceSlug, messageID, body);
      const patch = (m: Message): Message =>
        m.id === messageID ? { ...m, body_markdown: res.message.body_markdown, edited_at: res.message.edited_at } : m;
      qc.setQueryData<MessagePage>(["messages", spaceSlug, conv.id], (old) =>
        old ? { ...old, messages: old.messages.map(patch) } : old,
      );
      history.patchMessage(messageID, (m) => ({
        ...m,
        body_markdown: res.message.body_markdown,
        edited_at: res.message.edited_at,
      }));
      setEditingMessageID(null);
    },
    [spaceSlug, conv.id, qc, history.patchMessage],
  );
  const canEditMessage = useCallback(
    (m: Message) =>
      m.kind === "text" && m.author_kind === "human" && m.author_member_id === boot.current_member.id,
    [boot.current_member.id],
  );

  const newTaskTitleRef = useRef(newTaskTitle);
  newTaskTitleRef.current = newTaskTitle;
  const handleCreateTask = useCallback(
    (e: FormEvent, sourceMsgID: string) => {
      e.preventDefault();
      const title = newTaskTitleRef.current.trim();
      if (!title) return;
      void taskAction.run(async () => {
        const res = await api.createTask(spaceSlug, { channel_id: conv.id, source_message_id: sourceMsgID, title });
        setNewTaskTitle("");
        setCreatingTaskOnMsg(null);
        onOpenDetail({ kind: "task", taskID: res.task.id });
        void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, conv.id] });
        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      });
    },
    [taskAction.run, spaceSlug, conv.id, onOpenDetail, qc],
  );
  const handleActionGroupOpenChange = useCallback((key: string, open: boolean) => {
    setOpenActionGroups((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const switchableChannels = useMemo(
    () =>
      boot.conversations
        .filter((c) => (c.kind === "public" || c.kind === "private") && (!c.archived_at || c.id === conv.id))
        .sort((a, b) => {
          if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
          return (a.slug ?? "").localeCompare(b.slug ?? "");
        }),
    [boot.conversations, conv.id],
  );

  const togglePin = useCallback(() => {
    const nextPinned = !conv.pinned;
    const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
    if (prev) {
      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
        ...prev,
        conversations: prev.conversations.map((c) => (c.id === conv.id ? { ...c, pinned: nextPinned } : c)),
      });
    }
    void notify.run(async () => {
      try {
        await api.setConversationPinned(spaceSlug, conv.id, nextPinned);
      } catch (err) {
        if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }, [conv.id, conv.pinned, notify, qc, spaceSlug]);

  const setConvNotifyLevel = useCallback(
    (nextLevel: NotifyLevel) => {
      const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
      if (prev) {
        qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
          ...prev,
          conversations: prev.conversations.map((c) => (c.id === conv.id ? { ...c, notify_level: nextLevel } : c)),
        });
      }
      void notify.run(async () => {
        try {
          await api.setNotifyLevel(spaceSlug, conv.id, nextLevel);
        } catch (err) {
          if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
          throw err;
        }
        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      });
    },
    [conv.id, notify, qc, spaceSlug],
  );

  const compactMobileChannelHeader = isMobile && isChannel;
  const headerRef = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setNarrow(el.clientWidth > 0 && el.clientWidth < 570);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const compactActions = isChannel && (isMobile || narrow);

  return (
    <section className="flex flex-col h-full min-h-0 bg-panel">
      <header ref={headerRef} className={`h-[52px] ${onMobileBack ? "px-3 gap-2" : "px-5 gap-4"} border-b border-line flex items-center justify-between shrink-0 titlebar-drag`}>
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {onMobileBack && (
            <IconButton label="Back" onClick={onMobileBack}>
              <ArrowLeft />
            </IconButton>
          )}
          {compactMobileChannelHeader ? (
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <Menu
                align="left"
                width={240}
                className="min-w-0 max-w-full"
                trigger={(open, toggle) => (
                  <button
                    type="button"
                    onClick={toggle}
                    aria-label="Switch channel"
                    aria-expanded={open}
                    title="Switch channel"
                    className={`flex items-center gap-1.5 min-w-0 max-w-full rounded-control px-1.5 py-1 transition-colors ${
                      open ? "bg-subtle text-fg" : "hover:bg-hover active:bg-hover"
                    }`}
                  >
                    {conv.kind === "private" ? (
                      <Lock className="size-4 text-fg-3 shrink-0" />
                    ) : (
                      <Hash className="size-4 text-fg-3 shrink-0" />
                    )}
                    <h1 className="text-headline font-semibold text-fg tracking-[-0.01em] truncate min-w-0">{title}</h1>
                    <ChevronsUpDown className="size-3.5 text-fg-4 shrink-0" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    <div className="px-2.5 pt-1 pb-1 text-label font-semibold uppercase tracking-[0.04em] text-fg-4">Channels</div>
                    {switchableChannels.map((c) => (
                      <MenuItem
                        key={c.id}
                        active={c.id === conv.id}
                        icon={c.kind === "private" ? <Lock /> : <Hash />}
                        onSelect={() => {
                          close();
                          if (c.id !== conv.id) onOpenConversation?.(c.id);
                        }}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate">{c.slug ?? c.id}</span>
                          {c.unread_count > 0 && c.id !== conv.id && (
                            <span className="font-mono text-label text-accent-text tabular shrink-0">{c.unread_count}</span>
                          )}
                        </span>
                      </MenuItem>
                    ))}
                  </>
                )}
              </Menu>
              {isArchived && (
                <Badge tone="neutral" className="self-center shrink-0">
                  <Archive className="size-3" />
                  Archived
                </Badge>
              )}
            </div>
          ) : (
            <>
              {conv.kind === "dm" ? (
                peer ? (
                  <button
                    type="button"
                    onClick={() => onOpenDetail(memberDetailTarget(peer))}
                    title={peer.kind === "agent" ? `Inspect ${title}` : `View ${title}`}
                    aria-label={peer.kind === "agent" ? `Inspect ${title}` : `View ${title}`}
                    className="shrink-0"
                  >
                    <MemberAvatar
                      id={conv.peer_member_id ?? ""}
                      name={title}
                      kind={conv.peer_kind ?? "human"}
                      size="sm"
                      state={peer.agent?.runtime_state}
                    />
                  </button>
                ) : (
                  <MemberAvatar
                    id={conv.peer_member_id ?? ""}
                    name={title}
                    kind={conv.peer_kind ?? "human"}
                    size="sm"
                  />
                )
              ) : conv.kind === "private" ? (
                <Lock className="size-4 text-fg-3 shrink-0" />
              ) : (
                <Hash className="size-4 text-fg-3 shrink-0" />
              )}
              <div className="flex items-baseline gap-2.5 min-w-0 flex-1">
                <h1
                  title={conv.kind === "dm" && peer ? undefined : title}
                  className="text-headline font-semibold text-fg tracking-[-0.01em] min-w-0 max-w-full truncate"
                >
                  {conv.kind === "dm" && peer ? (
                    <button
                      type="button"
                      onClick={() => onOpenDetail(memberDetailTarget(peer))}
                      title={peer.kind === "agent" ? `Inspect ${title}` : `View ${title}`}
                      className="block max-w-full truncate hover:underline underline-offset-2"
                    >
                      {title}
                    </button>
                  ) : (
                    title
                  )}
                </h1>
                {isArchived && (
                  <Badge tone="neutral" className="self-center">
                    <Archive className="size-3" />
                    Archived
                  </Badge>
                )}
                {!onMobileBack && !narrow && (conv.topic || (conv.kind === "dm" && peer?.agent?.role_text?.trim())) && (() => {
                  const sub = conv.topic || peer!.agent!.role_text.replace(/\s+/g, " ").trim();
                  return (
                    <span className="min-w-0 flex-1 text-caption text-fg-4 truncate" title={sub}>{sub}</span>
                  );
                })()}
              </div>
            </>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!compactMobileChannelHeader && (
            <IconButton
              label={`Search in conversation (${isMacPlatform() ? "⌘F" : "Ctrl+F"})`}
              active={searchOpen}
              aria-expanded={searchOpen}
              onClick={() => {
                setSearchOpen((v) => {
                  if (!v) setSearchFocusNonce((n) => n + 1);
                  return !v;
                });
              }}
            >
              <Search />
            </IconButton>
          )}
          {!compactActions && isChannel && !isArchived && (
            <IconButton
              label={conv.pinned ? "Unpin channel" : "Pin channel"}
              active={Boolean(conv.pinned)}
              aria-pressed={Boolean(conv.pinned)}
              onClick={togglePin}
            >
              <Pin />
            </IconButton>
          )}
          {!compactActions && conv.kind !== "dm" && !isArchived && (
            <Menu
              width={176}
              trigger={(open, toggle) => {
                const cur = NOTIFY.find((n) => n.value === level);
                return (
                  <IconButton
                    label={`Notifications: ${cur?.label}`}
                    active={open}
                    aria-expanded={open}
                    onClick={toggle}
                    className={level === "mute" && !open ? "text-fg-4" : ""}
                  >
                    {cur?.icon}
                  </IconButton>
                );
              }}
            >
              {(close) =>
                NOTIFY.map((n) => (
                  <MenuItem
                    key={n.value}
                    active={n.value === level}
                    icon={n.icon}
                    onSelect={() => {
                      close();
                      setConvNotifyLevel(n.value);
                    }}
                  >
                    {n.label}
                  </MenuItem>
                ))
              }
            </Menu>
          )}
          {!compactActions && isChannel && (
            <button
              onClick={() => onOpenDetail({ kind: "channel_threads", convID: conv.id })}
              aria-label="Channel threads"
              aria-pressed={activeDetail?.kind === "channel_threads" && activeDetail.convID === conv.id}
              title="Active threads"
              className={`h-8 ${channelThreadsSummary.activeCount > 0 ? "pl-2 pr-2.5" : "px-2"} rounded-chip border shrink-0 whitespace-nowrap flex items-center gap-1.5 text-footnote transition-colors ${
                activeDetail?.kind === "channel_threads" && activeDetail.convID === conv.id
                  ? "bg-subtle border-line-strong text-fg font-medium"
                  : "border-transparent text-fg-2 hover:bg-hover"
              }`}
            >
              <MessageSquare className="size-4 text-fg-3 shrink-0" />
              {channelThreadsSummary.activeCount > 0 && <span className="tabular leading-none min-w-[1ch] text-center">{channelThreadsSummary.activeCount}</span>}
              {channelThreadsSummary.hasWorking ? (
                <span className="size-1.5 rounded-full bg-dot-busy ring-1 ring-ink shrink-0" />
              ) : channelThreadsSummary.hasUnread ? (
                <span className="size-1.5 rounded-full bg-accent shrink-0" />
              ) : null}
            </button>
          )}
          {!compactActions && isChannel && (
            <button
              onClick={() => onOpenDetail({ kind: "channel_artifacts", convID: conv.id })}
              aria-label="Channel artifacts"
              aria-pressed={activeDetail?.kind === "channel_artifacts" && activeDetail.convID === conv.id}
              title="Channel artifacts"
              className={`h-8 ${channelArtifactsCount > 0 ? "pl-2 pr-2.5" : "px-2"} rounded-chip border shrink-0 whitespace-nowrap flex items-center gap-1.5 text-footnote transition-colors ${
                activeDetail?.kind === "channel_artifacts" && activeDetail.convID === conv.id
                  ? "bg-subtle border-line-strong text-fg font-medium"
                  : "border-transparent text-fg-2 hover:bg-hover"
              }`}
            >
              <FileText className="size-4 text-fg-3 shrink-0" />
              {channelArtifactsCount > 0 && <span className="tabular leading-none min-w-[1ch] text-center">{channelArtifactsCount}</span>}
            </button>
          )}
          {!compactActions && isChannel && (
            <button
              onClick={() => onOpenDetail({ kind: "channel_tasks", convID: conv.id })}
              aria-label="Channel tasks"
              aria-pressed={activeDetail?.kind === "channel_tasks" && activeDetail.convID === conv.id}
              title="Channel tasks"
              className={`h-8 ${activeChannelTasks > 0 ? "pl-2 pr-2.5" : "px-2"} rounded-chip border shrink-0 whitespace-nowrap flex items-center gap-1.5 text-footnote transition-colors ${
                activeDetail?.kind === "channel_tasks" && activeDetail.convID === conv.id
                  ? "bg-subtle border-line-strong text-fg font-medium"
                  : "border-transparent text-fg-2 hover:bg-hover"
              }`}
            >
              <CheckCircle2 className="size-4 text-fg-3 shrink-0" />
              {activeChannelTasks > 0 && <span className="tabular leading-none min-w-[1ch] text-center">{activeChannelTasks}</span>}
            </button>
          )}
          {!compactActions && isChannel && (
            <button
              onClick={() => onOpenDetail({ kind: "members", convID: conv.id })}
              aria-label="Members"
              aria-pressed={activeDetail?.kind === "members" && activeDetail.convID === conv.id}
              title="Members"
              className={`h-8 pl-2 pr-2.5 rounded-chip border shrink-0 whitespace-nowrap flex items-center gap-1.5 text-footnote transition-colors ${
                activeDetail?.kind === "members" && activeDetail.convID === conv.id
                  ? "bg-subtle border-line-strong text-fg font-medium"
                  : "border-transparent text-fg-2 hover:bg-hover"
              }`}
            >
              <Users className="size-4 text-fg-3 shrink-0" />
              <span className="tabular leading-none min-w-[1ch] text-center">{memberCount ?? "·"}</span>
            </button>
          )}
          {isChannel && (compactActions || (!isArchived && (canGovern || (boot.channel_groups?.length ?? 0) > 0))) && (
            <Menu
              width={216}
              trigger={(open, toggle) => (
                <IconButton label="Channel actions" active={open} onClick={toggle}>
                  <MoreHorizontal />
                </IconButton>
              )}
            >
              {(close) => {
                const groups = boot.channel_groups ?? [];
                const currentGroupID = groups.find((g) => g.conversation_ids.includes(conv.id))?.id ?? "";
                const moveGroup = (targetGroupID: string) => {
                  close();
                  const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
                  if (prev) {
                    qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
                      ...prev,
                      channel_groups: (prev.channel_groups ?? []).map((g) => {
                        const without = g.conversation_ids.filter((id) => id !== conv.id);
                        return g.id === targetGroupID ? { ...g, conversation_ids: [...without, conv.id] } : { ...g, conversation_ids: without };
                      }),
                    });
                  }
                  void notify.run(async () => {
                    try {
                      await api.setConversationGroup(spaceSlug, conv.id, targetGroupID);
                    } catch (err) {
                      if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
                      throw err;
                    }
                    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                  });
                };
                const hasManageSection = !isArchived && (canGovern || groups.length > 0);
                return (
                  <>
                    {compactActions && (
                      <>
                        {compactMobileChannelHeader && (
                          <MenuItem
                            icon={<Search />}
                            onSelect={() => {
                              close();
                              setSearchOpen((v) => {
                                if (!v) setSearchFocusNonce((n) => n + 1);
                                return !v;
                              });
                            }}
                          >
                            Search in channel
                          </MenuItem>
                        )}
                        <MenuItem
                          icon={<MessageSquare />}
                          onSelect={() => {
                            close();
                            onOpenDetail({ kind: "channel_threads", convID: conv.id });
                          }}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5">Threads
                              {channelThreadsSummary.hasWorking ? <span aria-label="Working" className="size-1.5 rounded-full bg-dot-busy" />
                                : channelThreadsSummary.hasUnread && <span aria-label="Unread" className="size-1.5 rounded-full bg-accent" />}
                            </span>
                            <span className="font-mono text-label text-fg-3 tabular">{channelThreadsSummary.activeCount}</span>
                          </span>
                        </MenuItem>
                        <MenuItem
                          icon={<FileText />}
                          onSelect={() => {
                            close();
                            onOpenDetail({ kind: "channel_artifacts", convID: conv.id });
                          }}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span>Artifacts</span>
                            <span className="font-mono text-label text-fg-3 tabular">{channelArtifactsCount}</span>
                          </span>
                        </MenuItem>
                        <MenuItem
                          icon={<CheckCircle2 />}
                          onSelect={() => {
                            close();
                            onOpenDetail({ kind: "channel_tasks", convID: conv.id });
                          }}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span>Tasks</span>
                            <span className="font-mono text-label text-fg-3 tabular">{activeChannelTasks}</span>
                          </span>
                        </MenuItem>
                        <MenuItem
                          icon={<Users />}
                          onSelect={() => {
                            close();
                            onOpenDetail({ kind: "members", convID: conv.id });
                          }}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span>Members</span>
                            <span className="font-mono text-label text-fg-3 tabular">{memberCount ?? "·"}</span>
                          </span>
                        </MenuItem>
                        {!isArchived && (
                          <>
                            <div className="my-1 border-t border-line" />
                            <MenuItem
                              icon={<Pin />}
                              active={Boolean(conv.pinned)}
                              onSelect={() => {
                                close();
                                togglePin();
                              }}
                            >
                              {conv.pinned ? "Unpin channel" : "Pin channel"}
                            </MenuItem>
                            <div className="my-1 border-t border-line" />
                            <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium uppercase tracking-[0.04em] text-fg-4">Notifications</div>
                            {NOTIFY.map((n) => (
                              <MenuItem
                                key={n.value}
                                active={n.value === level}
                                icon={n.icon}
                                onSelect={() => {
                                  close();
                                  setConvNotifyLevel(n.value);
                                }}
                              >
                                {n.label}
                              </MenuItem>
                            ))}
                          </>
                        )}
                        {hasManageSection && <div className="my-1 border-t border-line" />}
                      </>
                    )}
                    {!isArchived && groups.length > 0 && (
                      <div className="pb-1">
                        <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium uppercase tracking-[0.04em] text-fg-4">Move to group</div>
                        {groups.map((g) => (
                          <MenuItem key={g.id} active={currentGroupID === g.id} icon={<FolderInput />} onSelect={() => moveGroup(g.id)}>
                            {g.name}
                          </MenuItem>
                        ))}
                        {currentGroupID && (
                          <MenuItem icon={<X />} onSelect={() => moveGroup("")}>
                            Remove from group
                          </MenuItem>
                        )}
                        {canGovern && <div className="my-1 border-t border-line" />}
                      </div>
                    )}
                    {!isArchived && canGovern && conv.slug !== "general" && (
                      <>
                        <MenuItem
                          icon={<Pencil />}
                          onSelect={() => {
                            close();
                            setRenameSlug(conv.slug ?? "");
                            setRenameTopic(conv.topic ?? "");
                            setRenameOpen(true);
                          }}
                        >
                          Rename channel
                        </MenuItem>
                        <MenuItem
                          icon={conv.kind === "public" ? <Lock /> : <Hash />}
                          onSelect={() => {
                            close();
                            const nextKind = conv.kind === "public" ? "private" : "public";
                            void channelEditAct.run(async () => {
                              await api.updateChannel(spaceSlug, conv.id, { kind: nextKind });
                              toast(nextKind === "private" ? `Made #${conv.slug} private` : `Made #${conv.slug} public`, "success");
                              await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                            });
                          }}
                        >
                          {conv.kind === "public" ? "Make private" : "Make public"}
                        </MenuItem>
                        <div className="my-1 border-t border-line" />
                      </>
                    )}
                    {!isArchived && canGovern && (
                      <>
                        <MenuItem
                          icon={<Clock />}
                          onSelect={() => {
                            close();
                            setSchedulesOpen(true);
                          }}
                        >
                          Scheduled triggers
                        </MenuItem>
                        <MenuItem
                          icon={<Webhook />}
                          onSelect={() => {
                            close();
                            setWebhooksOpen(true);
                          }}
                        >
                          Incoming webhooks
                        </MenuItem>
                      </>
                    )}
                    {!isArchived && canGovern && <div className="my-1 border-t border-line" />}
                    {!isArchived && canGovern && (
                      <MenuItem
                        icon={<Archive />}
                        tone="danger"
                        onSelect={() => {
                          close();
                          setConfirmArchive(true);
                        }}
                      >
                        Archive channel
                      </MenuItem>
                    )}
                    {!isArchived && canGovern && conv.slug !== "general" && (
                      <MenuItem
                        icon={<Trash2 />}
                        tone="danger"
                        onSelect={() => {
                          close();
                          setConfirmDelete(true);
                        }}
                      >
                        Delete channel
                      </MenuItem>
                    )}
                  </>
                );
              }}
            </Menu>
          )}
          {peer && (
            <IconButton
              label={peer.kind === "agent" ? "Agent details" : "Person details"}
              active={
                (peer.kind === "agent" && activeDetail?.kind === "agent" && activeDetail.memberID === peer.id) ||
                (peer.kind === "human" && activeDetail?.kind === "human" && activeDetail.memberID === peer.id)
              }
              onClick={() => onOpenDetail(memberDetailTarget(peer))}
            >
              <PanelRight />
            </IconButton>
          )}
        </div>
      </header>
      <ConversationSearchBar
        spaceSlug={spaceSlug}
        convID={conv.id}
        placeholder={conv.kind === "dm" ? `Search in ${title}…` : `Search in #${title}…`}
        open={searchOpen}
        focusNonce={searchFocusNonce}
        compact={Boolean(onMobileBack)}
        onClose={() => {
          setSearchOpen(false);
          clearJump();
          if (shouldAutoFocusComposer()) {
            composerFocusRef.current?.();
          }
        }}
        onClear={() => {
          clearJump();
        }}
        onJumpToHit={handleJumpToSearchHit}
      />

      <div className="relative flex-1 min-h-0">
        <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto scroll-thin">
          <SelectionQuotePopover
            containerRef={scrollRef}
            disabled={isArchived}
            onQuote={(text, messageID) => composerQuoteRef.current?.(messages?.find((m) => m.id === messageID), text)}
          />
          {msgsQ.isLoading ? (
            <MessageListSkeleton />
          ) : msgsQ.isError && !messages ? (
            <ErrorState
              title="Couldn't load messages"
              message={msgsQ.error instanceof Error ? msgsQ.error.message : "Check your connection and try again."}
              onRetry={() => void msgsQ.refetch()}
            />
          ) : !messages || messages.length === 0 ? (
            peer?.kind === "agent" ? (
              <EmptyState
                icon={<Sparkles />}
                title={`Say hi to ${title}`}
                body={`${title} replies in this DM. Describe what you need in one message — it reads the context it needs on its own.`}
              />
            ) : (
              <EmptyState
                icon={conv.kind === "dm" ? <MessageSquare /> : <Hash />}
                title={conv.kind === "dm" ? `Start a conversation with ${title}` : `Welcome to #${title}`}
                body={
                  conv.kind === "dm"
                    ? "Direct messages always notify the other person."
                    : `${memberCount !== undefined ? `${memberCount} members. ` : ""}@mention an agent to get it working, or turn any message into a Task.`
                }
              />
            )
          ) : (
            <div data-message-stream="true" className="pb-7">
              <LoadEarlierButton hasMore={history.hasMore} loading={history.loading} onClick={() => void history.loadEarlier()} />
              {streamEntries.map((entry, entryIdx) => {
                const prevEntry = entryIdx > 0 ? streamEntries[entryIdx - 1] : undefined;
                const prevSpansDays =
                  prevEntry?.kind === "action_group" &&
                  !sameDay(prevEntry.items[0].created_at, prevEntry.items[prevEntry.items.length - 1].created_at);
                const prevGroupOpen = prevEntry?.kind === "action_group" && openActionGroups.has(prevEntry.key);
                // A collapsed multi-day group hides its last day label, so the next entry restores it.
                const dayAfterGroup = prevSpansDays && !prevGroupOpen;
                if (entry.kind === "action_group") {
                  const first = entry.items[0];
                  const last = entry.items[entry.items.length - 1];
                  const prev = messages[entry.firstIdx - 1];
                  // A multi-day group already carries its own date range and per-day labels.
                  const showDay =
                    sameDay(first.created_at, last.created_at) &&
                    (!prev || !sameDay(prev.created_at, first.created_at) || dayAfterGroup);
                  const showNew = newSeq > 0 && first.seq === newSeq;
                  return (
                    <div key={entry.key}>
                      {showDay && <DayDivider iso={first.created_at} />}
                      {showNew && <UnreadDivider />}
                      <ActionMessageGroup
                        entryKey={entry.key}
                        items={entry.items}
                        onOpenChange={handleActionGroupOpenChange}
                      />
                    </div>
                  );
                }
                const m = entry.msg;
                const prev = messages[entry.idx - 1];
                const showDay = !prev || !sameDay(prev.created_at, m.created_at) || dayAfterGroup;
                const showNew = newSeq > 0 && m.seq === newSeq;
                const grouped = !showNew && continuesMessageGroup(prev, m);
                const creatingTask = creatingTaskOnMsg === m.id;
                return (
                  <MessageRow
                    key={m.id}
                    spaceSlug={spaceSlug}
                    convSlug={conv.slug ?? "dm"}
                    boot={boot}
                    m={m}
                    author={memberByID.get(m.author_member_id)}
                    grouped={grouped}
                    animateArrival={isNew(m.id)}
                    showDay={showDay}
                    showNew={showNew}
                    highlighted={highlightedMsgID === m.id}
                    isArchived={isArchived}
                    isMobile={isMobile}
                    canGovern={canGovern}
                    creatingTask={creatingTask}
                    editing={editingMessageID === m.id}
                    canEdit={canEditMessage(m)}
                    newTaskTitle={creatingTask ? newTaskTitle : ""}
                    taskBusy={creatingTask ? taskAction.busy : false}
                    taskInputSpellCheck={creatingTask ? taskInputSpellCheck : undefined}
                    reactionPickerOpen={reactionPickerMsgID === m.id}
                    moreMenuOpen={moreMenuMsgID === m.id}
                    quickEmoji={quickEmoji}
                    readAgents={agentReadMap.get(m.id)}
                    threadUnreadCount={m.thread_conversation_id ? threadUnreadByID.get(m.thread_conversation_id) ?? 0 : 0}
                    onOpenDetail={onOpenDetail}
                    onOpenDM={onOpenDM}
                    onReviewAgentProposal={onReviewAgentProposal}
                    onReply={handleReplyToMessage}
                    onQuote={quoteMessage}
                    onStartTask={handleStartTask}
                    onChangeTaskTitle={setNewTaskTitle}
                    onCancelTask={handleCancelTask}
                    onSubmitTask={handleCreateTask}
                    onStartEdit={handleStartEdit}
                    onCancelEdit={handleCancelEdit}
                    onSaveEdit={handleSaveEdit}
                    onToggleReaction={handleToggleReaction}
                    onReactionPickerChange={handleReactionPickerChange}
                    onMoreMenuChange={handleMoreMenuChange}
                    onCopyText={handleCopyText}
                    onCopyLink={handleCopyLink}
                    onOpenMobileSheet={isMobile && !isArchived ? setMobileSheetMsg : undefined}
                    onJumpToRef={handleJumpToRef}
                  />
                );
              })}
            </div>
          )}
        </div>
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-panel to-transparent z-10" />
        <NewMessagesPill count={newCount} farFromEnd={farFromEnd} onClick={jumpToEnd} />
      </div>

      {isArchived ? (
        <div className="shrink-0 px-6 py-4 bg-bg/70 border-t border-line flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="size-9 rounded-container bg-subtle border border-line text-fg-3 flex items-center justify-center shrink-0">
              <Archive className="size-4" />
            </span>
            <div className="min-w-0">
              <div className="text-callout font-medium text-fg">This channel is archived</div>
              <div className="text-footnote text-fg-3">No new messages, task updates, or notifications are allowed while archived.</div>
            </div>
          </div>
          {canGovern && (
            <div className="flex items-center gap-2 shrink-0">
              {conv.slug !== "general" && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 className="text-danger" />}
                  disabled={archiveAct.busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                icon={<ArchiveRestore />}
                loading={archiveAct.busy}
                onClick={() =>
                  void archiveAct.run(async () => {
                    const res = await api.unarchiveChannel(spaceSlug, conv.id);
                    toast(`Unarchived #${conv.slug}`, "success");
                    await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                    await qc.invalidateQueries({ queryKey: ["archived-channels", spaceSlug] });
                    onUnarchived?.(res.conversation);
                  })
                }
              >
                Unarchive
              </Button>
            </div>
          )}
        </div>
      ) : (
      <div className="shrink-0 bg-panel">
        <AgentStatusLine spaceSlug={spaceSlug} boot={boot} conv={conv} onOpenDetail={onOpenDetail} onOpenConversation={onOpenConversation} />
        <MessageComposer
          spaceSlug={spaceSlug}
          boot={boot}
          conv={conv}
          title={title}
          onSent={jumpToEnd}
          focusRef={composerFocusRef}
          key={conv.id}
          quoteRef={composerQuoteRef}
          onJumpToRef={handleJumpToRef}
          focusNonce={composerFocusNonce}
        />
      </div>
      )}

      <Modal
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        label="Rename channel"
        title={`Rename #${conv.slug}`}
        description="Update this channel's name or topic. Existing messages, threads, and tasks stay intact."
        width={440}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const cleanSlug = channelSlugify(renameSlug);
            if (!cleanSlug) return;
            void channelEditAct.run(async () => {
              const res = await api.updateChannel(spaceSlug, conv.id, {
                slug: cleanSlug,
                topic: renameTopic.trim(),
              });
              setRenameOpen(false);
              toast(`Updated #${res.conversation.slug}`, "success");
              await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
            });
          }}
          className="px-6 pb-6 pt-4 space-y-4"
        >
          <Field
            label="Name"
            autoFocus
            leading={conv.kind === "private" ? <Lock /> : <Hash />}
            value={renameSlug}
            onChange={(e) => setRenameSlug(channelSlugInput(e.target.value))}
            placeholder="sumi_dev"
            required
          />
          <Field
            label="Topic"
            optional
            value={renameTopic}
            onChange={(e) => setRenameTopic(e.target.value)}
            placeholder="What is this channel about?"
          />
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => setRenameOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={channelEditAct.busy}
              disabled={!channelSlugify(renameSlug)}
            >
              Save changes
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={confirmArchive}
        onClose={() => setConfirmArchive(false)}
        label="Archive channel"
        title={`Archive #${conv.slug}?`}
        description="People and agents will no longer be able to post messages or receive notifications from this channel. You can unarchive it anytime in Settings."
        width={440}
      >
        <div className="px-6 pb-6 pt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setConfirmArchive(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            icon={<Archive />}
            loading={archiveAct.busy}
            onClick={() =>
              void archiveAct.run(async () => {
                const res = await api.archiveChannel(spaceSlug, conv.id);
                setConfirmArchive(false);
                toast(`Archived #${conv.slug}`, "success");
                await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                await qc.invalidateQueries({ queryKey: ["archived-channels", spaceSlug] });
                onArchived?.(res.conversation);
              })
            }
          >
            Archive channel
          </Button>
        </div>
      </Modal>
      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        label="Delete channel"
        title={`Delete #${conv.slug} permanently?`}
        description="Removes this channel along with all of its messages, threads, and tasks so you can recreate it with a fresh history. This cannot be undone."
        width={440}
      >
        <div className="px-6 pb-6 pt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setConfirmDelete(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            icon={<Trash2 />}
            loading={archiveAct.busy}
            onClick={() =>
              void archiveAct.run(async () => {
                await api.deleteChannel(spaceSlug, conv.id);
                setConfirmDelete(false);
                toast(`Deleted #${conv.slug}`, "success");
                await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                await qc.invalidateQueries({ queryKey: ["archived-channels", spaceSlug] });
                await qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
                onDeleted?.();
              })
            }
          >
            Delete channel
          </Button>
        </div>
      </Modal>
      {isMobile && !isArchived && (
        <MobileMessageActionSheet
          message={mobileSheetMsg}
          onClose={() => setMobileSheetMsg(null)}
          onToggleReaction={handleToggleReaction}
          onReply={handleReplyToMessage}
          onQuote={quoteMessage}
          onStartTask={handleStartTask}
          onCopyText={handleCopyText}
          onCopyLink={handleCopyLink}
          onEdit={mobileSheetMsg && canEditMessage(mobileSheetMsg) ? (msg) => handleStartEdit(msg.id) : undefined}
        />
      )}
      {isChannel && !isArchived && canGovern && (
        <>
          <ChannelSchedulesModal
            open={schedulesOpen}
            onClose={() => setSchedulesOpen(false)}
            spaceSlug={spaceSlug}
            convID={conv.id}
            channelSlug={conv.slug ?? ""}
          />
          <ChannelWebhooksModal
            open={webhooksOpen}
            onClose={() => setWebhooksOpen(false)}
            spaceSlug={spaceSlug}
            convID={conv.id}
            channelSlug={conv.slug ?? ""}
          />
        </>
      )}
    </section>
  );
}
