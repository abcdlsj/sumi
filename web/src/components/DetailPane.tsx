import { stripMarkdownPreview } from "../markdownPreview";
import { useMessagePosition, type MessageFocus } from "./useMessagePosition";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, AtSign, Bell, BellOff, Bookmark, Brain, Check, CheckCircle2, ChevronDown, ChevronRight, ChevronsLeft, ChevronsRight, ChevronUp, Copy, Dices, Eraser, FileText, FolderOpen, Hash, Lock, MessageSquare, Monitor, MoreHorizontal, Pencil, Pin, Plus, Puzzle, Quote, RefreshCw, RotateCcw, Send, Sparkles, Square, Trash2, UserPlus, X } from "lucide-react";
import { agentDriverSummary, saveAgentTemplate, templateDriverSummary, templateFromAgent, templateFromDriver, useAgentTemplates, type AgentTemplate } from "../agentTemplates";
import { clearAgentActivityCache, mergeAgentActivitySteps, readAgentActivityCache, recordAgentActivityCache } from "../activityCache";
import { activityIsWarning, activityLabel, api, formatClock, formatDay, formatShortTime, formatTimestamp, nameInput, resumeLabel, type AgentActivity, type AgentActivityStep, type AgentCreateProposal, type BootstrapData, type ChannelThread, type Member, type Message, type MessageRef, type NotifyLevel, type Permission, type Task, type TaskStatus } from "../api";
import { isComposerSendEvent, isMacPlatform, useSendKey, useSpellCheckAttr, useTaskDetailsCollapsed } from "../preferences";
import { shouldAutoFocusComposer, useIsMobile } from "../mobile";
import { submissionID, useSubmission } from "./SubmittedMessage";
import { formatQuoteMarkdown, type SelectionCapture } from "./SelectionQuote";
import { readDraft, writeDraft } from "../drafts";
import { takePendingReplyDraft, updateFlushRegistry } from "../updateHandoff";
import { ActionCard, isActionCardMessage } from "./ActionCard";
import { ArtifactDetail, ArtifactRefCard, isArtifactRefMessage, NewArtifactModal } from "./Artifacts";
import { AgentReadReceipts, buildAgentReadMap, ThreadOutlineRail } from "./AgentVisibility";
import { agentFocus, MemberAvatar, pickRandomAvatarPreset, StatusDot, stateLabel } from "./Avatar";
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
import { draftFromAgent, draftFromTemplate, driverInput, DriverFields, mergeDraft, splitCommandArgs, validateDriver, type DriverDraft } from "./AgentForm";
import { ApplyDriverDialog } from "./AgentPresets";
import { AgentExtensionsTab } from "./AgentExtensions";
import { AgentWorkspace } from "./AgentWorkspace";
import { useAgentUsage } from "./AgentUsage";
import { continuesMessageGroup, describeAction } from "./ConversationView";
import { MentionPopup, useMentionMembers, useMentionPicker } from "./MentionPicker";
import { MessageBody } from "./MessageBody";
import { MessageRefs, MessageTaskLinks } from "./MessageRefs";
import { LocalFilePreviewModal } from "./LocalFilePreviewModal";
import { MessageReactions, ReactionPickerButton, useReactionToggle } from "./Reactions";
import { mergeMessageIntoCache, NewMessagesPill, useStickToBottom, useOlderMessages, LoadEarlierButton } from "./scroll";
import { DetailSkeleton, MessageListSkeleton } from "./Skeletons";
import { Badge, Button, EmptyState, ErrorState, IconButton, Menu, MenuItem, Segmented, Select, TaskStatusIcon, taskStatusLabel, useAction, useToast, type SelectOption } from "./ui";

type ThreadTarget = {
  kind: "thread"; threadConvID: string; rootMessageID: string; parentSlug: string;
  fromChannelID?: string; pendingRoot?: Message; focus?: MessageFocus;
};

export type DetailTarget =
  | { kind: "task"; taskID: string; returnTo?: ThreadTarget; focus?: MessageFocus }
  | { kind: "artifact"; artifactID: string; fromChannelID?: string; focus?: MessageFocus }
  /**
   * `threadConvID` is empty when replying to a message that has no thread yet: the pane shows
   * `pendingRoot` and the first reply creates the thread.
   */
  | ThreadTarget
  | { kind: "agent"; memberID: string; tab?: "overview" | "workspace" | "memory" | "extensions"; filePath?: string; openNonce?: number }
  | { kind: "human"; memberID: string }
  | { kind: "members"; convID: string }
  | { kind: "channel_threads"; convID: string }
  | { kind: "channel_tasks"; convID: string }
  | { kind: "channel_artifacts"; convID: string };

/** The main view a detail panel is shown next to, as far as `detailFitsView` needs it. */
export type DetailHostView = { kind: "conversation"; convID: string } | { kind: "inbox" | "tasks" | "artifacts" | "admin" };

/**
 * Whether an open detail panel still belongs next to `next` after the main view changes. Member
 * profiles follow you anywhere; a task stays on Tasks, an artifact on Artifacts, and
 * channel-scoped panels stay only on their own channel. Anything else would show the panel of
 * the view you just left.
 */
export function detailFitsView(detail: DetailTarget, next: DetailHostView, prevConvID?: string): boolean {
  if (detail.kind === "agent" || detail.kind === "human") return true;
  switch (next.kind) {
    case "tasks":
      return detail.kind === "task";
    case "artifacts":
      return detail.kind === "artifact";
    case "conversation":
      if ("convID" in detail) return detail.convID === next.convID;
      if ("fromChannelID" in detail && detail.fromChannelID) return detail.fromChannelID === next.convID;
      return prevConvID === next.convID;
    default:
      return false;
  }
}

export function memberDetailTarget(member: Pick<Member, "id" | "kind">): DetailTarget {
  return member.kind === "agent" ? { kind: "agent", memberID: member.id } : { kind: "human", memberID: member.id };
}

/** Compact utility drawers stay at a calm narrow width instead of inheriting wide reader/workspace widths. */
export function isCompactDetailTarget(target: DetailTarget): boolean {
  return (
    target.kind === "members" ||
    target.kind === "human" ||
    target.kind === "channel_threads" ||
    target.kind === "channel_tasks" ||
    target.kind === "channel_artifacts"
  );
}

const PERMISSIONS: { code: Permission; label: string; hint: string }[] = [
  { code: "agent.create", label: "Create agents", hint: "Spin up new agents on its computer" },
  { code: "channel.create", label: "Create channels", hint: "Open new public or private channels" },
  { code: "channel.manage_members", label: "Manage channel members", hint: "Invite and remove members" },
];
const STATUSES: TaskStatus[] = ["todo", "in_progress", "in_review", "done", "closed"];

const DetailPaneLayoutContext = createContext<{ expanded: boolean; onToggleExpand: () => void } | null>(null);

export function PaneHeader({ children, onClose, actions }: { children: ReactNode; onClose: () => void; actions?: ReactNode }) {
  const mobile = useIsMobile();
  const layout = useContext(DetailPaneLayoutContext);
  return (
    <header className={`h-[52px] ${mobile ? "px-3" : "px-4"} border-b border-line flex items-center justify-between gap-2 shrink-0 titlebar-drag`}>
      <div className="flex items-center gap-2 min-w-0 flex-1 whitespace-nowrap text-callout">
        {mobile && (
          <IconButton label="Back" onClick={onClose}>
            <ArrowLeft />
          </IconButton>
        )}
        {children}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {actions}
        {!mobile && layout && (
          <IconButton
            label={layout.expanded ? "Shrink panel" : "Expand panel"}
            active={layout.expanded}
            onClick={layout.onToggleExpand}
          >
            {layout.expanded ? <ChevronsRight /> : <ChevronsLeft />}
          </IconButton>
        )}
        {!mobile && (
          <IconButton label="Close panel" onClick={onClose}>
            <X />
          </IconButton>
        )}
      </div>
    </header>
  );
}

function KV({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <span className="text-footnote text-fg-3 min-h-7 py-1 flex items-center">{label}</span>
      <div className="min-w-0 min-h-7 py-1 flex items-center text-callout text-fg">{children}</div>
    </>
  );
}

export const CompactMessage = memo(function CompactMessage({
  m,
  spaceSlug,
  boot,
  onSelectTarget,
  onReviewAgentProposal,
  pickerOpen,
  onPickerOpenChange,
  onToggleReaction,
  onJumpToRef,
  grouped = false,
}: {
  m: Message;
  grouped?: boolean;
  spaceSlug: string;
  boot: BootstrapData;
  onSelectTarget: (t: DetailTarget) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  onToggleReaction: (messageID: string, emoji: Parameters<typeof api.addReaction>[2], reacted: boolean) => void;
  onJumpToRef?: (ref: MessageRef) => void;
}) {
  const toast = useToast();
  const [localPreviewPath, setLocalPreviewPath] = useState<string | null>(null);
  const openAttachmentRef = useRef<((attachmentID: string) => void) | null>(null);
  const canGovern = boot.current_member.access_level !== "member";
  if (isActionCardMessage(m)) {
    const author = boot.members.find((x) => x.id === m.author_member_id);
    return (
      <article className="flex items-start gap-3">
        <button
          type="button"
          onClick={() => onSelectTarget(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
          aria-label={m.author_kind === "agent" ? `Inspect ${m.author_display_name}` : `View ${m.author_display_name}`}
          className="shrink-0 mt-0.5"
        >
          <MemberAvatar
            id={m.author_member_id}
            name={m.author_display_name ?? "?"}
            kind={m.author_kind ?? "human"}
            size="sm"
            state={author?.agent?.runtime_state}
          />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 h-5 min-w-0">
            <button
              type="button"
              onClick={() => onSelectTarget(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
              className="text-callout font-semibold text-fg hover:underline underline-offset-2 min-w-0 truncate"
            >
              {m.author_display_name}
            </button>
            <span className="tabular text-caption text-fg-4 shrink-0 whitespace-nowrap" title={formatTimestamp(m.created_at)}>
              {formatClock(m.created_at)}
            </span>
          </div>
          <ActionCard
            spaceSlug={spaceSlug}
            message={m}
            canGovern={canGovern}
            onReviewAgentProposal={onReviewAgentProposal}
            onInspectAgent={(memberID) => onSelectTarget({ kind: "agent", memberID })}
          />
        </div>
      </article>
    );
  }
  if (m.kind !== "text") {
    return (
      <div className="flex items-center gap-2 text-footnote text-fg-3 pl-1">
        <span className="size-1.5 rounded-full bg-fg-4 shrink-0" />
        <span className="min-w-0">
          <span className="font-medium text-fg-2">{m.author_display_name}</span> {describeAction(m.action_kind, m.payload_json) ?? m.body_markdown}
        </span>
        <span className="tabular text-caption text-fg-4 shrink-0" title={formatTimestamp(m.created_at)}>
          {formatClock(m.created_at)}
        </span>
      </div>
    );
  }
  const author = boot.members.find((x) => x.id === m.author_member_id);
  const retiredAuthor = !author ? boot.retired_members?.find((x) => x.id === m.author_member_id) : undefined;
  return (
    <article className="msg-row relative group flex items-start gap-3">
      {grouped ? (
        <span className="w-[27px] shrink-0 flex justify-end whitespace-nowrap text-label text-fg-3 leading-[var(--msg-line-height)] opacity-0 group-hover:opacity-100"
          title={formatTimestamp(m.created_at)}>{formatClock(m.created_at)}</span>
      ) : (
        <button
          type="button"
          onClick={() => onSelectTarget(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
          aria-label={m.author_kind === "agent" ? `Inspect ${m.author_display_name}` : `View ${m.author_display_name}`}
          className="shrink-0 mt-0.5"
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
      <div className="min-w-0 flex-1">
        {grouped ? <span className="sr-only">{m.author_display_name}</span> : (
          <div className="flex items-center gap-2 h-5 min-w-0">
            <button
              type="button"
              onClick={() => onSelectTarget(memberDetailTarget({ id: m.author_member_id, kind: m.author_kind ?? "human" }))}
              className={`text-callout font-bold ${retiredAuthor ? "text-fg-3" : "text-fg"} hover:underline underline-offset-2 min-w-0 truncate`}
            >
              {m.author_display_name}
            </button>
            {retiredAuthor && <span className="font-mono text-label text-fg-4 shrink-0">retired</span>}
            <span className="tabular text-caption text-fg-4 shrink-0 whitespace-nowrap" title={formatTimestamp(m.created_at)}>
              {formatClock(m.created_at)}
            </span>
          </div>
        )}
        <MessageRefs
          refs={m.refs}
          onOpenMessage={onJumpToRef}
          onOpenArtifact={(artifactID) => onSelectTarget({ kind: "artifact", artifactID })}
        />
        <div className="mt-0.5 text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)] text-fg md">
          <MessageBody
            body={m.body_markdown}
            members={boot.members}
            tasks={boot.tasks}
            attachments={m.attachments}
            boot={boot}
            selfID={boot.current_member.id}
            fileResolveContext={m.author_kind === "agent" ? { spaceSlug, agentID: m.author_member_id } : undefined}
            onSelectMember={(member) => onSelectTarget(memberDetailTarget(member))}
            onSelectTask={(tk) => onSelectTarget({ kind: "task", taskID: tk.id })}
            onSelectArtifact={(idOrSlug) => onSelectTarget({ kind: "artifact", artifactID: idOrSlug })}
            onSelectAttachment={(att) => openAttachmentRef.current?.(att.id)}
            onOpenWorkspaceFile={
              m.author_kind === "agent"
                ? (filePath) =>
                    onSelectTarget({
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
                    onSelectTarget({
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
        </div>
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
        <MessageTaskLinks message={m} onOpenTask={(taskID) => onSelectTarget({ kind: "task", taskID })} />
        <MessageReactions
          reactions={m.reactions}
          members={boot.members}
          onToggle={(emoji, reacted) => onToggleReaction(m.id, emoji, reacted)}
        />
      </div>
      <div
        className={`absolute right-0 -top-2 ${
          pickerOpen
            ? "opacity-100 pointer-events-auto"
            : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto"
        } flex items-center gap-0.5 bg-card border border-line-strong rounded-control p-0.5 shadow-sm z-20`}
      >
        <ReactionPickerButton
          reactions={m.reactions}
          open={pickerOpen}
          onOpenChange={onPickerOpenChange}
          onToggle={(emoji, reacted) => onToggleReaction(m.id, emoji, reacted)}
          compact
        />
        <button
          type="button"
          aria-label="Copy message text"
          title="Copy text"
          onClick={() => void navigator.clipboard?.writeText(m.body_markdown).then(() => toast("Copied message text", "success"))}
          className="size-6 rounded-chip text-fg-3 hover:bg-hover hover:text-fg flex items-center justify-center transition-colors"
        >
          <Copy className="size-3.5" />
        </button>
      </div>
    </article>
  );
});

export function ReplyBox({
  spaceSlug,
  draftKey,
  placeholder,
  members,
  selfID,
  quoteRef,
  annotation,
  onSubmitAnnotation,
  focusNonce,
  autoFocus = false,
  onEscapeEmpty,
  onSend,
}: {
  spaceSlug: string;
  draftKey?: string;
  placeholder: string;
  members: Member[];
  selfID: string;
  quoteRef?: React.MutableRefObject<((text: string) => void) | null>;
  annotation?: SelectionCapture | null;
  onSubmitAnnotation?: () => void;
  focusNonce?: number;
  autoFocus?: boolean;
  onEscapeEmpty?: () => void;
  onSend: (body: string, attachmentIDs: string[], id: string, annotation?: SelectionCapture) => Promise<void>;
}) {
  const [reply, setReply] = useState(() => {
    if (!draftKey) return "";
    return takePendingReplyDraft(draftKey) ?? readDraft(draftKey)?.text ?? "";
  });
  const [passages, setPassages] = useState<string[]>(() => draftKey && quoteRef ? readDraft(draftKey)?.passages ?? [] : []);
  const passagesRef = useRef(passages);
  passagesRef.current = passages;
  const [sendKey] = useSendKey();
  const spellCheck = useSpellCheckAttr();
  const { busy, status, submit: submitMessage } = useSubmission(`${spaceSlug}:${selfID}:${draftKey}`,
    (message) => onSend(message.body, message.attachmentIDs, message.id, message.annotation));
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const setReplyValue = useCallback((next: string) => {
    replyRef.current = next;
    if (textRef.current && textRef.current.value !== next) {
      textRef.current.value = next;
    }
    setReply(next);
  }, []);
  const draft = useAttachmentDraft(spaceSlug, {
    initial: draftKey ? readDraft(draftKey)?.attachments : undefined,
    onAdded: (items) => {
      const el = textRef.current;
      const current = el?.value ?? replyRef.current;
      const start = el ? (el.selectionStart ?? current.length) : current.length;
      const end = el ? (el.selectionEnd ?? start) : start;
      const placeholders = items.map(({ attachment, index }) => formatAttachmentPlaceholder(index, attachment));
      const { nextText, nextCursor } = insertAttachmentPlaceholders(current, start, end, placeholders);
      setReplyValue(nextText);
      requestAnimationFrame(() => {
        const input = textRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(nextCursor, nextCursor);
      });
    },
    onRemoved: (removedIndex) => {
      const current = textRef.current?.value ?? replyRef.current;
      const nextText = removeAttachmentPlaceholder(current, removedIndex);
      if (nextText !== current) {
        setReplyValue(nextText);
      }
    },
  });
  const uploadingRef = useRef(draft.uploading);
  uploadingRef.current = draft.uploading;
  const pendingAttachmentsRef = useRef(draft.pending);
  pendingAttachmentsRef.current = draft.pending;
  const mentions = useMentionPicker({ members, allowAll: true, selfID, value: reply, onChange: setReplyValue, inputRef: textRef });

  useEffect(() => {
    if (!autoFocus || !shouldAutoFocusComposer()) return;
    const el = textRef.current;
    if (el && document.activeElement !== el) {
      el.focus();
    }
  }, [autoFocus, draftKey]);

  useEffect(() => {
    if (!draftKey) return;
    writeDraft(draftKey, { text: reply, passages, replyTo: null, attachments: draft.pending });
  }, [draftKey, reply, passages, draft.pending]);

  useEffect(() => {
    if (!focusNonce) return;
    requestAnimationFrame(() => textRef.current?.focus());
  }, [focusNonce]);

  useEffect(() => {
    if (!quoteRef) return;
    quoteRef.current = (text) => {
      setPassages((prev) => prev.includes(text) ? prev : [...prev, text]);
      textRef.current?.focus();
    };
    return () => { quoteRef.current = null; };
  }, [quoteRef]);

  useEffect(() => {
    if (!draftKey) return;
    return updateFlushRegistry.register({
      id: `reply-box:${draftKey}`,
      getBlockingReason: () => (uploadingRef.current ? "Attachment upload in progress" : null),
      flushBeforeRestart: async () => {
        writeDraft(draftKey, {
          text: replyRef.current,
          passages: passagesRef.current,
          replyTo: null,
          attachments: pendingAttachmentsRef.current,
        });
      },
      captureState: () =>
        replyRef.current.trim() ? { reply_box_draft: { key: draftKey, text: replyRef.current } } : {},
    });
  }, [draftKey]);

  useLayoutEffect(() => {
    if (composingRef.current) return;
    const el = textRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [reply]);

  function submit(e?: FormEvent) {
    e?.preventDefault();
    const rawBody = textRef.current?.value ?? reply;
    if (composingRef.current || (!rawBody.trim() && !passages.length && !draft.ids.length) || draft.uploading || busy) return;
    const body = (passages.map(formatQuoteMarkdown).join("") + rawBody.trim()).trim();
    const message = {
      id: submissionID(), body: body || `Attached ${draft.pending.map((a) => a.name).join(", ")}`,
      attachmentIDs: draft.ids, annotation: annotation ?? undefined,
    };
    setPassages([]);
    if (annotation) onSubmitAnnotation?.();
    setReplyValue("");
    draft.clear();
    mentions.close();
    if (mobile) textRef.current?.blur();
    else textRef.current?.focus();
    void submitMessage(message);
  }

  const mobile = useIsMobile();
  const [focused, setFocused] = useState(false);

  return (
    <form onSubmit={submit} className="p-3 focus-within:pb-1.5 md:focus-within:pb-3 border-t border-line shrink-0">
      <div
        {...draft.dropProps}
        className="relative chat-composer"
        data-dragging={draft.dragging || undefined}
      >
        <MentionPopup picker={mentions} />
        {status}
        {passages.length > 0 && (
          <div className="flex flex-col items-start gap-1 px-2 pt-2 max-h-[30dvh] overflow-y-auto">
            {passages.map((text, i) => (
              <div key={i} className="flex shrink-0 items-start quote-surface rounded-chip min-w-0 max-w-full text-footnote text-fg-2">
                <details className="min-w-0 group">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 min-h-[30px] md:pointer-fine:min-h-[26px] pl-2 pr-1 [&::-webkit-details-marker]:hidden">
                    <Quote className="size-3.5 shrink-0" />
                    <span className="truncate group-open:whitespace-normal group-open:py-1.5 group-open:[overflow-wrap:anywhere]">{text}</span>
                  </summary>
                </details>
                <button type="button" aria-label={`Remove passage ${i + 1}`} onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { setPassages((prev) => prev.filter((_, j) => j !== i)); textRef.current?.focus(); }}
                  className="size-[30px] md:pointer-fine:size-[26px] shrink-0 grid place-items-center hover:bg-press rounded-chip">
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        <AttachmentDraftRow draft={draft} />
        <div className="p-1.5 flex items-end gap-1">
          <AttachmentPicker draft={draft} />
          <textarea
            ref={textRef}
            rows={1}
            defaultValue={reply}
            spellCheck={spellCheck}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              const next = e.currentTarget.value;
              replyRef.current = next;
              setReply(next);
              mentions.detect();
            }}
            onChange={(e) => {
              if (composingRef.current || (e.nativeEvent as InputEvent | undefined)?.isComposing) return;
              const next = e.target.value;
              replyRef.current = next;
              setReply(next);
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
              if (e.key === "Escape" && onEscapeEmpty && !passages.length && !(textRef.current?.value ?? reply).trim() && draft.pending.length === 0) {
                e.preventDefault();
                onEscapeEmpty();
                return;
              }
              if (!mobile && isComposerSendEvent(e, sendKey)) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={placeholder}
            aria-label={placeholder}
            className="flex-1 min-h-8 px-1.5 py-1.5 text-callout leading-relaxed bg-transparent outline-none resize-none placeholder:text-fg-4 scroll-thin"
          />
          {mobile && focused && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => textRef.current?.blur()}
              aria-label="Hide keyboard"
              title="Hide keyboard"
              className="size-9 rounded-control bg-accent-soft text-accent-text active:brightness-95 grid place-items-center shrink-0"
            >
              <ChevronDown className="size-[18px]" strokeWidth={2.25} />
            </button>
          )}
          <button
            type="submit"
            onMouseDown={(e) => e.preventDefault()}
            aria-label="Send"
            title={sendKey === "mod_enter" ? `Send (${isMacPlatform() ? "⌘" : "Ctrl"}+Enter)` : "Send (Enter)"}
            disabled={busy || (!reply.trim() && !passages.length && draft.ids.length === 0) || draft.uploading}
            className="chat-send"
          >
            <Send className="size-4" />
          </button>
        </div>
      </div>
    </form>
  );
}

export function DetailPane({
  spaceSlug,
  boot,
  target,
  expanded = false,
  onToggleExpand,
  onClose,
  onSelectTarget,
  onOpenConversation,
  onOpenDM,
  onCopyAgent,
  onReviewAgentProposal,
  onExpandArtifact,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  target: DetailTarget;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
  onOpenConversation?: (convID: string, focusMessageID?: string) => void;
  onOpenDM?: (memberID: string) => void;
  onCopyAgent?: (agent: Member) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
  onExpandArtifact?: (artifactID: string) => void;
}) {
  const layoutCtx = useMemo(
    () => (onToggleExpand ? { expanded, onToggleExpand } : null),
    [expanded, onToggleExpand],
  );
  return (
    <DetailPaneLayoutContext.Provider value={layoutCtx}>
    <aside className="h-full bg-panel border-l border-line flex flex-col min-h-0">
      {target.kind === "artifact" && (
        <ArtifactDetail
          spaceSlug={spaceSlug}
          artifactID={target.artifactID}
          focus={target.focus}
          boot={boot}
          mode="pane"
          onBack={
            target.fromChannelID
              ? () => onSelectTarget({ kind: "channel_artifacts", convID: target.fromChannelID! })
              : undefined
          }
          onClose={onClose}
          onExpand={onExpandArtifact}
          onSelectTarget={onSelectTarget}
          onReviewAgentProposal={onReviewAgentProposal}
        />
      )}
      {target.kind === "task" && (
        <TaskDetail
          spaceSlug={spaceSlug}
          boot={boot}
          taskID={target.taskID}
          focus={target.focus}
          backToThread={!!target.returnTo}
          onClose={onClose}
          onSelectTarget={onSelectTarget}
          onOpenConversation={onOpenConversation}
          onReviewAgentProposal={onReviewAgentProposal}
        />
      )}
      {target.kind === "thread" && (
        <ThreadDetail
          spaceSlug={spaceSlug}
          boot={boot}
          threadConvID={target.threadConvID}
          focus={target.focus}
          rootMessageID={target.rootMessageID}
          pendingRoot={target.pendingRoot}
          parentSlug={target.parentSlug}
          fromChannelID={target.fromChannelID}
          onBack={
            target.fromChannelID
              ? () => onSelectTarget({ kind: "channel_threads", convID: target.fromChannelID! })
              : undefined
          }
          onClose={onClose}
          onSelectTarget={onSelectTarget}
          onOpenConversation={onOpenConversation}
          onReviewAgentProposal={onReviewAgentProposal}
        />
      )}
      {target.kind === "members" && <MembersDetail spaceSlug={spaceSlug} boot={boot} convID={target.convID} onClose={onClose} onSelectTarget={onSelectTarget} />}
      {target.kind === "channel_threads" && <ChannelThreadsDetail spaceSlug={spaceSlug} boot={boot} convID={target.convID} onClose={onClose} onSelectTarget={onSelectTarget} />}
      {target.kind === "channel_tasks" && <ChannelTasksDetail spaceSlug={spaceSlug} boot={boot} convID={target.convID} onClose={onClose} onSelectTarget={onSelectTarget} />}
      {target.kind === "channel_artifacts" && <ChannelArtifactsDetail spaceSlug={spaceSlug} boot={boot} convID={target.convID} onClose={onClose} onSelectTarget={onSelectTarget} />}
      {target.kind === "agent" && (
        <AgentDetail
          key={target.memberID}
          spaceSlug={spaceSlug}
          boot={boot}
          memberID={target.memberID}
          initialTab={target.tab}
          initialFilePath={target.filePath}
          openNonce={target.openNonce}
          onClose={onClose}
          onSelectTarget={onSelectTarget}
          onOpenConversation={onOpenConversation}
          onOpenDM={onOpenDM}
          onCopyAgent={onCopyAgent}
        />
      )}
      {target.kind === "human" && (
        <HumanDetail
          boot={boot}
          memberID={target.memberID}
          onClose={onClose}
          onSelectTarget={onSelectTarget}
          onOpenDM={onOpenDM}
        />
      )}
    </aside>
    </DetailPaneLayoutContext.Provider>
  );
}

export function workingAgentsByThread(members: Member[]): Map<string, Member> {
  const map = new Map<string, Member>();
  for (const m of members) {
    if (m.kind === "agent" && m.agent?.runtime_state === "working" && m.agent.focus_conversation_id) {
      map.set(m.agent.focus_conversation_id, m);
    }
  }
  return map;
}

export function isChannelThreadActive(t: ChannelThread, workingByThread: Map<string, Member>): boolean {
  return t.active || workingByThread.has(t.thread_conversation_id);
}

function ChannelThreadsDetail({
  spaceSlug,
  boot,
  convID,
  onClose,
  onSelectTarget,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  convID: string;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const act = useAction();
  const [scope, setScope] = useState<"active" | "all">("active");

  const conv = boot.conversations.find((c) => c.id === convID);
  const threadsQ = useQuery({
    queryKey: ["channel-threads", spaceSlug, convID],
    queryFn: () => api.listChannelThreads(spaceSlug, convID).then((r) => r.threads),
  });
  const allThreads = threadsQ.data ?? [];
  const workingByThread = useMemo(() => workingAgentsByThread(boot.members), [boot.members]);

  const sortedAll = useMemo(() => {
    return [...allThreads].sort((a, b) => {
      const aWork = workingByThread.has(a.thread_conversation_id) ? 1 : 0;
      const bWork = workingByThread.has(b.thread_conversation_id) ? 1 : 0;
      if (aWork !== bWork) return bWork - aWork;
      const aUnread = a.unread_count > 0 ? 1 : 0;
      const bUnread = b.unread_count > 0 ? 1 : 0;
      if (aUnread !== bUnread) return bUnread - aUnread;
      return b.last_reply_at.localeCompare(a.last_reply_at);
    });
  }, [allThreads, workingByThread]);

  const activeThreads = useMemo(
    () => sortedAll.filter((t) => isChannelThreadActive(t, workingByThread)),
    [sortedAll, workingByThread],
  );
  const visible = scope === "active" ? activeThreads : sortedAll;

  function toggleDone(t: ChannelThread, nextDone: boolean) {
    const key = ["channel-threads", spaceSlug, convID];
    const prev = qc.getQueryData<ChannelThread[]>(key);
    if (prev) {
      qc.setQueryData<ChannelThread[]>(
        key,
        prev.map((row) =>
          row.thread_conversation_id === t.thread_conversation_id
            ? {
                ...row,
                done: nextDone,
                active: nextDone ? false : true,
                unread_count: nextDone ? 0 : row.unread_count,
                following: nextDone ? row.following : true,
              }
            : row,
        ),
      );
    }
    void act.run(async () => {
      try {
        if (nextDone) await api.markDone(spaceSlug, t.thread_conversation_id);
        else await api.unmarkDone(spaceSlug, t.thread_conversation_id);
      } catch (err) {
        if (prev) qc.setQueryData(key, prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: key });
      void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, t.thread_conversation_id] });
      void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }

  return (
    <>
      <PaneHeader onClose={onClose}>
        <MessageSquare className="size-4 text-fg-3 shrink-0" />
        <span className="font-semibold text-fg shrink-0">Threads</span>
        {conv?.slug && (
          <span className="text-fg-3 min-w-0 flex items-center gap-1" title={`#${conv.slug}`}>
            <Hash className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{conv.slug}</span>
          </span>
        )}
      </PaneHeader>
      <div className="px-4 py-2.5 border-b border-line flex items-center justify-between gap-2 shrink-0">
        <Segmented
          value={scope}
          onChange={(v) => setScope(v as "active" | "all")}
          options={[
            {
              value: "active",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>Active</span>
                  <span className="font-mono text-caption text-fg-3 tabular">{activeThreads.length}</span>
                </span>
              ),
            },
            {
              value: "all",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>All</span>
                  <span className="font-mono text-caption text-fg-4 tabular">{allThreads.length}</span>
                </span>
              ),
            },
          ]}
        />
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin px-2 py-2">
        {threadsQ.isLoading && !threadsQ.data ? (
          <DetailSkeleton />
        ) : threadsQ.isError && !threadsQ.data ? (
          <ErrorState
            compact
            title="Couldn't load threads"
            message={threadsQ.error instanceof Error ? threadsQ.error.message : undefined}
            onRetry={() => void threadsQ.refetch()}
          />
        ) : visible.length === 0 ? (
          <EmptyState
            icon={<MessageSquare className="size-5" />}
            title={scope === "active" ? "No active threads" : "No threads yet"}
            body={
              scope === "active"
                ? allThreads.length > 0
                  ? "All caught up. Switch to All to browse done threads."
                  : "Reply on any message in this channel to start a focused thread."
                : "Reply on any message in this channel to start a focused thread."
            }
          />
        ) : (
          <div className="space-y-0.5">
            {visible.map((t) => {
              const workingAgent = workingByThread.get(t.thread_conversation_id);
              const isUnread = t.unread_count > 0;
              return (
                <div
                  key={t.thread_conversation_id}
                  role="button"
                  tabIndex={0}
                  onClick={() =>
                    onSelectTarget({
                      kind: "thread",
                      threadConvID: t.thread_conversation_id,
                      rootMessageID: t.root_message_id,
                      parentSlug: conv?.slug ?? "",
                      fromChannelID: convID,
                    })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectTarget({
                        kind: "thread",
                        threadConvID: t.thread_conversation_id,
                        rootMessageID: t.root_message_id,
                        parentSlug: conv?.slug ?? "",
                        fromChannelID: convID,
                      });
                    }
                  }}
                  className="group px-2.5 py-2 rounded-chip hover:bg-hover cursor-pointer flex items-start gap-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                >
                  <span className="mt-1.5 w-3.5 flex items-center justify-center shrink-0">
                    {workingAgent ? (
                      <span
                        className="size-1.5 rounded-full bg-dot-busy ring-1 ring-ink"
                        title={`${workingAgent.display_name} is working`}
                      />
                    ) : isUnread ? (
                      <span className="size-1.5 rounded-full bg-accent" title={`${t.unread_count} unread`} />
                    ) : (
                      <MessageSquare className="size-3.5 text-fg-4 -mt-0.5" />
                    )}
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={`text-footnote truncate ${isUnread || workingAgent ? "font-medium text-fg" : "text-fg-2"}`}>
                        {t.root_preview || "Thread"}
                      </span>
                      <span className="font-mono text-caption text-fg-4 tabular shrink-0">
                        {formatShortTime(t.last_reply_at)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span className="text-caption text-fg-3 truncate">
                        {t.last_reply_author ? (
                          <>
                            <span className="text-fg-2 font-medium">{t.last_reply_author}:</span>{" "}
                            {t.last_reply_preview}
                          </>
                        ) : (
                          t.last_reply_preview || `${t.reply_count} ${t.reply_count === 1 ? "reply" : "replies"}`
                        )}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {workingAgent ? (
                          <span className="font-mono text-caption text-busy">working</span>
                        ) : isUnread ? (
                          <span className="font-mono text-caption text-accent-text font-medium tabular">+{t.unread_count}</span>
                        ) : (
                          <span className="font-mono text-caption text-fg-4 tabular">{t.reply_count}</span>
                        )}
                        <button
                          type="button"
                          disabled={act.busy}
                          title={t.done ? "Restore to active" : "Mark thread done"}
                          aria-label={t.done ? "Restore thread to active" : "Mark thread done"}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleDone(t, !t.done);
                          }}
                          className="size-5 rounded flex items-center justify-center text-fg-3 hover:text-online hover:bg-panel opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                        >
                          {t.done ? <RotateCcw className="size-3" /> : <Check className="size-3.5" />}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

function ChannelArtifactsDetail({
  spaceSlug,
  boot,
  convID,
  onClose,
  onSelectTarget,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  convID: string;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const [scope, setScope] = useState<"all" | "pinned">("all");
  const [newOpen, setNewOpen] = useState(false);

  const conv = boot.conversations.find((c) => c.id === convID);
  const isArchived = !conv || Boolean(conv.archived_at);
  const channels = useMemo(
    () => boot.conversations.filter((c) => (c.kind === "public" || c.kind === "private") && !c.archived_at),
    [boot.conversations],
  );
  const artifactsQ = useQuery({
    queryKey: ["channel-artifacts", spaceSlug, convID],
    queryFn: () => api.listArtifacts(spaceSlug, { channel_id: convID }).then((r) => r.artifacts),
  });
  const allChannelArtifacts = useMemo(() => {
    const list = artifactsQ.data ?? (boot.artifacts ?? []).filter((a) => a.channel_id === convID);
    return [...list].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
    });
  }, [artifactsQ.data, boot.artifacts, convID]);

  const pinnedCount = useMemo(() => allChannelArtifacts.filter((a) => a.pinned).length, [allChannelArtifacts]);
  const visible = useMemo(
    () => (scope === "pinned" ? allChannelArtifacts.filter((a) => a.pinned) : allChannelArtifacts),
    [allChannelArtifacts, scope],
  );

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          !isArchived ? (
            <IconButton label="New artifact" onClick={() => setNewOpen(true)}>
              <Plus />
            </IconButton>
          ) : undefined
        }
      >
        <FileText className="size-4 text-fg-3 shrink-0" />
        <span className="font-semibold text-fg min-w-0 truncate" title={conv?.slug ? `#${conv.slug}` : undefined}>
          #{conv?.slug}
        </span>
        <span className="text-fg-3 shrink-0 whitespace-nowrap">· Artifacts</span>
      </PaneHeader>

      <div className="px-4 py-2.5 border-b border-line shrink-0 bg-panel">
        <Segmented
          full
          value={scope}
          onChange={setScope}
          options={[
            { value: "all", label: allChannelArtifacts.length > 0 ? `All (${allChannelArtifacts.length})` : "All" },
            { value: "pinned", label: pinnedCount > 0 ? `Pinned (${pinnedCount})` : "Pinned" },
          ]}
        />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin p-3">
        {visible.length === 0 ? (
          <EmptyState
            icon={<FileText />}
            title={scope === "pinned" ? "No pinned artifacts" : `No artifacts in #${conv?.slug ?? "channel"}`}
            body="Create a channel artifact or run `sumi artifact create --channel` to publish shared specs and notes here."
          />
        ) : (
          <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
            {visible.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => onSelectTarget({ kind: "artifact", artifactID: a.id, fromChannelID: convID })}
                className="w-full px-3 py-2.5 hover:bg-subtle text-left transition-colors block"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {a.pinned ? (
                    <Pin className="size-3.5 text-accent-text shrink-0" />
                  ) : (
                    <FileText className="size-3.5 text-fg-4 shrink-0" />
                  )}
                  <span className="text-callout font-medium text-fg min-w-0 truncate flex-1">{a.title}</span>
                  <span className="font-mono tabular text-caption text-fg-4 shrink-0">v{a.current_version}</span>
                </div>
                {a.summary && (
                  <p className="mt-1 pl-[22px] text-footnote text-fg-3 line-clamp-2 leading-snug">{a.summary}</p>
                )}
                <div className="mt-1 pl-[22px] flex items-center gap-2 text-caption text-fg-4 min-w-0">
                  <span className="font-mono truncate">artifact:{a.slug}</span>
                  <span className="shrink-0">·</span>
                  <span className="shrink-0">{formatShortTime(a.updated_at)}</span>
                  {a.message_count > 0 && (
                    <>
                      <span className="shrink-0">·</span>
                      <span className="tabular shrink-0">{a.message_count}</span>
                    </>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      <NewArtifactModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        spaceSlug={spaceSlug}
        channels={channels}
        defaultChannelID={convID}
        onCreated={(created) => {
          void qc.invalidateQueries({ queryKey: ["channel-artifacts", spaceSlug, convID] });
          void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          onSelectTarget({ kind: "artifact", artifactID: created.id, fromChannelID: convID });
        }}
      />
    </>
  );
}

const CHANNEL_TASK_ORDER: TaskStatus[] = ["in_progress", "in_review", "todo", "done", "closed"];

function ChannelTasksDetail({
  spaceSlug,
  boot,
  convID,
  onClose,
  onSelectTarget,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  convID: string;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const act = useAction();
  const spellCheck = useSpellCheckAttr();
  const [scope, setScope] = useState<"all" | "mine">("all");
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [collapsed, setCollapsed] = useState<Record<TaskStatus, boolean>>({
    in_progress: false,
    in_review: false,
    todo: false,
    done: true,
    closed: true,
  });

  const conv = boot.conversations.find((c) => c.id === convID);
  const isArchived = !conv || Boolean(conv.archived_at);
  const tasksQ = useQuery({
    queryKey: ["channel-tasks", spaceSlug, convID],
    queryFn: () => api.listTasks(spaceSlug, "all").then((r) => r.tasks.filter((t) => t.channel_id === convID)),
  });
  const allChannelTasks = useMemo(
    () => tasksQ.data ?? boot.tasks.filter((t) => t.channel_id === convID),
    [tasksQ.data, boot.tasks, convID],
  );
  const myID = boot.current_member.id;
  const visible = useMemo(
    () => (scope === "mine" ? allChannelTasks.filter((t) => t.assignee_member_id === myID) : allChannelTasks),
    [allChannelTasks, scope, myID],
  );
  const activeCount = useMemo(
    () => allChannelTasks.filter((t) => t.status !== "done" && t.status !== "closed").length,
    [allChannelTasks],
  );
  const mineActiveCount = useMemo(
    () => allChannelTasks.filter((t) => t.assignee_member_id === myID && t.status !== "done" && t.status !== "closed").length,
    [allChannelTasks, myID],
  );
  const groups = useMemo(
    () =>
      CHANNEL_TASK_ORDER.map((status) => ({
        status,
        tasks: visible.filter((t) => t.status === status).sort((a, b) => b.number - a.number),
      })).filter((g) => g.tasks.length > 0),
    [visible],
  );

  async function submitNewTask(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || isArchived) return;
    await act.run(async () => {
      const res = await api.createTask(spaceSlug, { channel_id: convID, title: title.trim() });
      setTitle("");
      setCreating(false);
      void qc.invalidateQueries({ queryKey: ["channel-tasks", spaceSlug, convID] });
      void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onSelectTarget({ kind: "task", taskID: res.task.id });
    });
  }

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          !isArchived ? (
            <IconButton label="New task" active={creating} onClick={() => setCreating((v) => !v)}>
              <Plus />
            </IconButton>
          ) : undefined
        }
      >
        <CheckCircle2 className="size-4 text-fg-3 shrink-0" />
        <span className="font-semibold text-fg min-w-0 truncate" title={conv?.slug ? `#${conv.slug}` : undefined}>
          #{conv?.slug}
        </span>
        <span className="text-fg-3 shrink-0 whitespace-nowrap">· Tasks</span>
      </PaneHeader>

      <div className="px-4 py-2.5 border-b border-line shrink-0 space-y-2.5 bg-panel">
        <Segmented
          full
          value={scope}
          onChange={setScope}
          options={[
            { value: "all", label: activeCount > 0 ? `All (${activeCount})` : "All" },
            { value: "mine", label: mineActiveCount > 0 ? `For me (${mineActiveCount})` : "For me" },
          ]}
        />
        {creating && (
          <form onSubmit={(e) => void submitNewTask(e)} className="flex items-center gap-1.5 animate-fade-in">
            <input
              autoFocus
              value={title}
              spellCheck={spellCheck}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setCreating(false)}
              placeholder={`New task in #${conv?.slug ?? "channel"}…`}
              aria-label="New channel task title"
              className="flex-1 h-8 px-2.5 rounded-container border border-accent bg-card text-callout outline-none shadow-[var(--ring)] placeholder:text-fg-4"
            />
            <Button type="submit" size="sm" loading={act.busy} disabled={!title.trim()}>
              Add
            </Button>
          </form>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin p-3 space-y-3">
        {groups.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 />}
            title={scope === "mine" ? "Nothing assigned to you here" : `No tasks in #${conv?.slug ?? "channel"}`}
            body="Create a task here or hover any message in the channel to track it."
          />
        ) : (
          groups.map((g) => {
            const isClosed = collapsed[g.status];
            return (
              <div key={g.status}>
                <button
                  type="button"
                  aria-expanded={!isClosed}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [g.status]: !prev[g.status] }))}
                  className="w-full h-7 px-1.5 rounded-control hover:bg-subtle flex items-center gap-1.5 text-footnote font-semibold text-fg-2 transition-colors"
                >
                  {isClosed ? <ChevronRight className="size-3.5 text-fg-4" /> : <ChevronDown className="size-3.5 text-fg-4" />}
                  <TaskStatusIcon status={g.status} size={13} />
                  <span>{taskStatusLabel(g.status)}</span>
                  <span className="tabular font-normal text-fg-4 ml-0.5">{g.tasks.length}</span>
                </button>
                {!isClosed && (
                  <div className="mt-1 rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
                    {g.tasks.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => onSelectTarget({ kind: "task", taskID: t.id })}
                        className="w-full px-3 py-2 hover:bg-subtle flex items-center gap-2 text-left transition-colors"
                      >
                        <span className="font-mono tabular text-caption text-fg-4 shrink-0">#{t.number}</span>
                        <span className="text-callout font-medium text-fg min-w-0 truncate flex-1">{t.title}</span>
                        {t.assignee_member_id && (
                          <MemberAvatar
                            id={t.assignee_member_id}
                            name={t.assignee_display_name ?? "?"}
                            kind={t.assignee_kind ?? "human"}
                            size="xs"
                          />
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}

function MembersDetail({
  spaceSlug,
  boot,
  convID,
  onClose,
  onSelectTarget,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  convID: string;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const act = useAction();
  const toast = useToast();
  const spellCheck = useSpellCheckAttr();
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState("");
  const conv = boot.conversations.find((c) => c.id === convID);
  const isArchived = !conv || Boolean(conv.archived_at);
  const membersQ = useQuery({
    queryKey: ["conv-members", spaceSlug, convID],
    queryFn: () => api.listConversationMembers(spaceSlug, convID),
  });
  const me = boot.current_member;
  const canManage = !isArchived && (me.access_level !== "member" || (me.permissions ?? []).includes("channel.manage_members"));
  const isPrivate = conv?.kind === "private";
  const members = membersQ.data?.members ?? [];
  const memberIDs = new Set(members.map((m) => m.id));
  const candidates = boot.members.filter((m) => !memberIDs.has(m.id) && m.display_name.toLowerCase().includes(q.trim().toLowerCase()));
  const byID = new Map(boot.members.map((m) => [m.id, m]));
  const accessLabel = (level: Member["access_level"]) =>
    level === "owner" ? "Owner" : level === "admin" ? "Admin" : "Member";
  const agentMembers = members.filter((m) => (byID.get(m.id) ?? m).kind === "agent");
  const humanMembers = members.filter((m) => (byID.get(m.id) ?? m).kind !== "agent");
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["conv-members", spaceSlug, convID] });
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
  };

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          canManage ? (
            <IconButton label="Add members" active={adding} onClick={() => setAdding((v) => !v)}>
              <UserPlus />
            </IconButton>
          ) : undefined
        }
      >
        {isPrivate ? <Lock className="size-4 text-fg-3 shrink-0" /> : <Hash className="size-4 text-fg-3 shrink-0" />}
        <span className="font-semibold text-fg min-w-0 truncate leading-snug" title={conv?.slug}>
          {conv?.slug}
        </span>
        <span className="text-fg-3 shrink-0 whitespace-nowrap leading-none">· Members</span>
        {membersQ.data && (
          <span className="font-mono tabular text-caption text-fg-4 shrink-0 whitespace-nowrap leading-none">
            {members.length}
          </span>
        )}
      </PaneHeader>
      {adding && (
        <div className="p-3 border-b border-line animate-fade-in">
          <input
            autoFocus
            value={q}
            spellCheck={spellCheck}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Find people and agents"
            aria-label="Find members to add"
            className="w-full h-9 px-3 rounded-container border border-line-strong bg-card text-callout outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
          />
          <div className="mt-2 max-h-[240px] overflow-y-auto scroll-thin space-y-0.5">
            {candidates.length === 0 ? (
              <p className="px-2 py-3 text-footnote text-fg-3">{q ? "No one matches." : "Everyone in the space is already here."}</p>
            ) : (
              candidates.map((m) => (
                <button
                  key={m.id}
                  disabled={act.busy}
                  onClick={() =>
                    void act.run(async () => {
                      await api.inviteToChannel(spaceSlug, convID, m.id);
                      toast(`Added ${m.display_name} to #${conv?.slug}`, "success");
                      refresh();
                    })
                  }
                  className="w-full h-10 px-2.5 rounded-container flex items-center gap-2.5 hover:bg-hover text-left disabled:opacity-60"
                >
                  <MemberAvatar id={m.id} name={m.display_name} kind={m.kind} size="sm" state={m.agent?.runtime_state} />
                  <span className="min-w-0 flex-1 truncate text-callout text-fg leading-snug">{m.display_name}</span>
                  <span className="text-caption text-fg-4 shrink-0 whitespace-nowrap leading-none">
                    {m.kind === "agent" ? "Agent" : accessLabel(m.access_level)}
                  </span>
                  <Plus className="size-4 text-fg-3 shrink-0" />
                </button>
              ))
            )}
          </div>
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin p-3 space-y-4">
        {!isPrivate && (
          <p className="px-1 text-footnote text-fg-3 leading-snug">
            Public channel: people in the space can browse and join. Add agents explicitly to include them here.
          </p>
        )}
        {membersQ.isLoading ? (
          <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-12 px-3 flex items-center gap-2.5">
                <span className="skeleton size-7 rounded-control" />
                <span className="skeleton h-3.5 w-28" />
              </div>
            ))}
          </div>
        ) : membersQ.isError && !membersQ.data ? (
          <ErrorState
            compact
            title="Couldn't load members"
            message={membersQ.error instanceof Error ? membersQ.error.message : undefined}
            onRetry={() => void membersQ.refetch()}
          />
        ) : (
          <>
            {agentMembers.length > 0 && (
              <section>
                <div className="px-1 pb-1.5 flex items-center gap-1.5">
                  <span className="text-caption font-medium text-fg-3 leading-none">Agents</span>
                  <span className="font-mono tabular text-caption text-fg-4 leading-none">{agentMembers.length}</span>
                </div>
                <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
                  {agentMembers.map((m) => {
                    const full = byID.get(m.id) ?? m;
                    const agentNotify: NotifyLevel = m.notify_level ?? (conv?.slug === "general" ? "mentions" : "all");
                    const notifyLabel = agentNotify === "all" ? "All" : agentNotify === "mute" ? "Muted" : "Mentions";
                    const notifyIcon =
                      agentNotify === "all" ? (
                        <Bell className="size-3.5 shrink-0" />
                      ) : agentNotify === "mute" ? (
                        <BellOff className="size-3.5 shrink-0" />
                      ) : (
                        <AtSign className="size-3.5 shrink-0" />
                      );
                    return (
                      <div key={m.id} className="group min-h-[50px] px-3 py-2 flex items-center gap-2.5 hover:bg-subtle transition-colors">
                        <button
                          type="button"
                          className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
                          onClick={() => onSelectTarget(memberDetailTarget(full))}
                        >
                          <MemberAvatar id={full.id} name={full.display_name} kind={full.kind} size="sm" state={full.agent?.runtime_state} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-callout font-medium text-fg leading-snug">{full.display_name}</span>
                            <span className="block truncate text-caption text-fg-3 leading-tight">
                              {stateLabel(full.agent?.runtime_state)}
                            </span>
                          </span>
                        </button>
                        <div className="shrink-0 flex items-center">
                          {canManage ? (
                            <Menu
                              width={196}
                              trigger={(open, toggle) => (
                                <button
                                  type="button"
                                  aria-label={`Notification level for ${full.display_name}: ${notifyLabel}`}
                                  onClick={toggle}
                                  className={`h-7 px-2 rounded-control border text-caption font-medium inline-flex items-center gap-1.5 leading-none transition-colors ${
                                    open
                                      ? "border-accent bg-accent-soft text-accent-text"
                                      : agentNotify === "all"
                                        ? "border-line bg-panel text-fg-2 hover:border-line-strong hover:text-fg"
                                        : "border-line bg-subtle/70 text-fg-3 hover:border-line-strong hover:text-fg"
                                  }`}
                                >
                                  {notifyIcon}
                                  <span className="leading-none">{notifyLabel}</span>
                                  <ChevronDown className="size-3 text-fg-4 shrink-0" />
                                </button>
                              )}
                            >
                              {(close) => (
                                <>
                                  {(
                                    [
                                      ["all", "All messages", <Bell key="a" />],
                                      ["mentions", "Mentions only", <AtSign key="m" />],
                                      ["mute", "Muted", <BellOff key="u" />],
                                    ] as const
                                  ).map(([lvl, label, icon]) => (
                                    <MenuItem
                                      key={lvl}
                                      active={agentNotify === lvl}
                                      icon={icon}
                                      onSelect={() => {
                                        close();
                                        if (lvl === agentNotify) return;
                                        void act.run(async () => {
                                          await api.setMemberNotifyLevel(spaceSlug, convID, m.id, lvl);
                                          toast(`${full.display_name} set to ${label.toLowerCase()} in #${conv?.slug}`, "success");
                                          refresh();
                                        });
                                      }}
                                    >
                                      {label}
                                    </MenuItem>
                                  ))}
                                  <div className="my-1 border-t border-line" />
                                  <MenuItem
                                    tone="danger"
                                    icon={<X />}
                                    onSelect={() => {
                                      close();
                                      void act.run(async () => {
                                        await api.removeFromChannel(spaceSlug, convID, m.id);
                                        toast(`Removed ${full.display_name}`, "success");
                                        refresh();
                                      });
                                    }}
                                  >
                                    Remove from channel
                                  </MenuItem>
                                </>
                              )}
                            </Menu>
                          ) : (
                            <span className="h-7 px-2 rounded-control border border-line bg-subtle/70 text-caption font-medium text-fg-3 inline-flex items-center gap-1.5 leading-none">
                              {notifyIcon}
                              <span className="leading-none">{notifyLabel}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {humanMembers.length > 0 && (
              <section>
                <div className="px-1 pb-1.5 flex items-center gap-1.5">
                  <span className="text-caption font-medium text-fg-3 leading-none">People</span>
                  <span className="font-mono tabular text-caption text-fg-4 leading-none">{humanMembers.length}</span>
                </div>
                <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
                  {humanMembers.map((m) => {
                    const full = byID.get(m.id) ?? m;
                    const self = m.id === me.id;
                    const canRemove = canManage || self;
                    return (
                      <div key={m.id} className="group min-h-[46px] px-3 py-2 flex items-center gap-2.5 hover:bg-subtle transition-colors">
                        <button
                          type="button"
                          className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
                          onClick={() => onSelectTarget(memberDetailTarget(full))}
                        >
                          <MemberAvatar id={full.id} name={full.display_name} kind={full.kind} size="sm" />
                          <span className="truncate text-callout font-medium text-fg leading-snug">{full.display_name}</span>
                          {self && <Badge className="leading-none">You</Badge>}
                        </button>
                        <div className="relative shrink-0 h-7 flex items-center justify-end min-w-[60px]">
                          <span
                            className={`text-caption text-fg-4 leading-none ${
                              canRemove ? "group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity" : ""
                            }`}
                          >
                            {accessLabel(full.access_level)}
                          </span>
                          {canRemove && (
                            <button
                              type="button"
                              onClick={() =>
                                void act.run(async () => {
                                  await api.removeFromChannel(spaceSlug, convID, m.id);
                                  toast(self ? `You left #${conv?.slug}` : `Removed ${full.display_name}`, "success");
                                  refresh();
                                  if (self && isPrivate) onClose();
                                })
                              }
                              className="absolute right-0 opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto h-7 px-2 rounded-control text-footnote text-fg-3 hover:text-danger hover:bg-danger-soft inline-flex items-center leading-none transition-opacity"
                            >
                              {self ? "Leave" : "Remove"}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </>
  );
}

function TaskDetail({
  spaceSlug,
  boot,
  taskID,
  focus,
  backToThread,
  onClose,
  onSelectTarget,
  onOpenConversation,
  onReviewAgentProposal,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  taskID: string;
  focus?: MessageFocus;
  backToThread: boolean;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
  onOpenConversation?: (convID: string, focusMessageID?: string) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
}) {
  const qc = useQueryClient();
  const act = useAction();
  const spellCheck = useSpellCheckAttr();
  const [editing, setEditing] = useState(false);
  const [detailsCollapsed, setDetailsCollapsed] = useTaskDetailsCollapsed();
  const mobile = useIsMobile();
  const [editTitle, setEditTitle] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [pickerMsgID, setPickerMsgID] = useState<string | null>(null);
  const taskQ = useQuery({ queryKey: ["task", spaceSlug, taskID], queryFn: () => api.getTask(spaceSlug, taskID).then((r) => r.task) });
  const task = taskQ.data ?? boot.tasks.find((t) => t.id === taskID);
  const msgsQ = useQuery({
    queryKey: ["messages", spaceSlug, task?.conversation_id],
    queryFn: () => api.listMessages(spaceSlug, task!.conversation_id!, true),
    enabled: Boolean(task?.conversation_id),
    refetchOnMount: "always",
  });
  const reactions = useReactionToggle(spaceSlug, task?.conversation_id, undefined, boot.current_member.id);
  const tail = msgsQ.data?.messages;
  const taskConvID = task?.conversation_id;
  const taskInInbox = Boolean(taskConvID && boot.inbox.some((i) => i.conversation_id === taskConvID));
  useEffect(() => {
    if (!taskConvID || !taskInInbox || !msgsQ.isFetchedAfterMount || msgsQ.isFetching) return;
    qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) =>
      prev ? { ...prev, inbox: prev.inbox.filter((i) => i.conversation_id !== taskConvID) } : prev,
    );
    void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["me"] });
  }, [taskConvID, taskInInbox, msgsQ.isFetchedAfterMount, msgsQ.isFetching, qc, spaceSlug]);
  const liveReplies = tail?.filter((m) => m.action_kind !== "task_event");
  const lastTaskMsg = liveReplies?.at(-1);
  const stream = useStickToBottom({
    streamKey: task?.conversation_id ?? taskID,
    count: liveReplies?.length ?? 0,
    lastSeq: lastTaskMsg?.seq,
    lastId: lastTaskMsg?.id,
  });
  const history = useOlderMessages({
    spaceSlug, convID: taskConvID, latest: tail, latestHasMore: msgsQ.data?.has_more,
    scrollRef: stream.ref, onAdjustScroll: stream.syncScrollTop,
  });
  const taskHistory = history.messages?.filter((m) => m.action_kind === "task_event");
  const taskMsgs = history.messages?.filter((m) => m.action_kind !== "task_event");
  const position = useMessagePosition({
    scrollRef: stream.ref, messages: history.messages, focus, ensureSeqLoaded: history.ensureSeqLoaded,
    sync: stream.syncScrollTop, failed: msgsQ.isError,
  });
  const members = useMentionMembers(spaceSlug, boot, task?.conversation_id ?? task?.channel_id);

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["task", spaceSlug, taskID] });
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
    if (task?.conversation_id) void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, task.conversation_id] });
  }

  if (!task) {
    if (taskQ.isError) {
      return (
        <>
          <PaneHeader onClose={onClose}>
            <span className="font-semibold text-fg">Task</span>
          </PaneHeader>
          <ErrorState
            compact
            title="Couldn't load task"
            message={taskQ.error instanceof Error ? taskQ.error.message : undefined}
            onRetry={() => void taskQ.refetch()}
          />
        </>
      );
    }
    return <DetailSkeleton />;
  }
  const open = task.status !== "done" && task.status !== "closed";
  const meID = boot.current_member.id;
  const canClaim = open && (!task.assignee_member_id || (task.assignee_member_id === meID && task.status === "todo"));
  const canUnclaim = open && task.assignee_member_id === meID && task.status !== "todo";

  const assigneeMember = task.assignee_member_id ? boot.members.find((m) => m.id === task.assignee_member_id) : undefined;
  const assigneePool = members.slice();
  if (task.assignee_member_id && !assigneePool.some((m) => m.id === task.assignee_member_id)) {
    if (assigneeMember) assigneePool.push(assigneeMember);
  }
  const statusOptions: SelectOption<TaskStatus>[] = STATUSES.map((s) => ({
    value: s,
    label: taskStatusLabel(s),
    icon: (
      <span className="size-5 flex items-center justify-center">
        <TaskStatusIcon status={s} size={16} />
      </span>
    ),
  }));
  const assigneeOptions: SelectOption<string>[] = [
    { value: "", label: "Unassigned" },
    ...assigneePool.map((m) => ({
      value: m.id,
      label: m.display_name,
      description: m.kind === "agent" ? m.agent?.role_text || undefined : undefined,
      icon: <MemberAvatar id={m.id} name={m.display_name} kind={m.kind} size="xs" state={m.agent?.runtime_state} />,
    })),
  ];

  function startEdit() {
    if (!task) return;
    setEditTitle(task.title);
    setEditDesc(task.description ?? "");
    setEditing(true);
  }

  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (!task || !editTitle.trim()) return;
    const ok = await act.run(() =>
      api.amendTask(spaceSlug, task.id, {
        title: editTitle.trim(),
        description: editDesc,
        expected_revision: task.revision,
      }),
    );
    if (ok) {
      setEditing(false);
      refresh();
    }
  }

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          !editing ? (
            <IconButton label="Edit" onClick={startEdit}>
              <Pencil />
            </IconButton>
          ) : undefined
        }
      >
        {backToThread && !mobile && <IconButton label="Back to thread" onClick={onClose}><ArrowLeft /></IconButton>}
        <CheckCircle2 className="size-4 text-fg-3 shrink-0" />
        <span className="tabular font-semibold text-fg shrink-0">#{task.number}</span>
        <span aria-hidden className="text-fg-4">/</span>
        {task.channel_slug && task.channel_id && onOpenConversation ? (
          <button
            type="button"
            onClick={() => onOpenConversation(task.channel_id)}
            title={`Open #${task.channel_slug}`}
            className="text-fg-2 hover:text-fg hover:underline underline-offset-2 min-w-0 truncate"
          >
            #{task.channel_slug}
          </button>
        ) : (
          <span className="text-fg-2 min-w-0 truncate" title={task.channel_slug ? `#${task.channel_slug}` : "Direct message"}>
            {task.channel_slug ? `#${task.channel_slug}` : "Direct message"}
          </span>
        )}
      </PaneHeader>

      {detailsCollapsed && !editing ? (
        <section className="px-5 py-2.5 border-b border-line shrink-0">
          <button
            type="button"
            aria-expanded={false}
            aria-label="Expand task details"
            onClick={() => setDetailsCollapsed(false)}
            className="w-full text-left group flex items-start justify-between gap-2.5 rounded-container -mx-1.5 px-1.5 py-1 hover:bg-subtle transition-colors"
          >
            <div className="min-w-0 flex-1">
              <div className="text-subhead font-semibold text-fg truncate leading-snug">{task.title}</div>
              <div className="mt-1 flex items-center gap-2 text-footnote text-fg-3 min-w-0 flex-wrap">
                <span className="inline-flex items-center gap-1.5 text-fg-2 font-medium shrink-0">
                  <span className="task-mark" data-status={task.status}>{taskStatusLabel(task.status)}</span>
                </span>
                <span className="text-fg-4">·</span>
                {task.assignee_member_id ? (
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <MemberAvatar
                      id={task.assignee_member_id}
                      name={task.assignee_display_name ?? "?"}
                      kind={task.assignee_kind ?? "human"}
                      size="xs"
                      state={assigneeMember?.agent?.runtime_state}
                    />
                    <span className="truncate text-fg-2">{task.assignee_display_name}</span>
                  </span>
                ) : (
                  <span className="text-fg-4">Unassigned</span>
                )}
                <span className="text-fg-4">·</span>
                <span className="tabular text-fg-4 shrink-0">rev {task.revision}</span>
              </div>
            </div>
            <span className="h-6 px-1.5 rounded-control text-footnote text-fg-3 group-hover:text-fg inline-flex items-center gap-1 shrink-0 mt-0.5">
              <ChevronDown className="size-3.5" />
              <span>Details</span>
            </span>
          </button>
        </section>
      ) : (
        <section className="px-5 pt-4 pb-3 space-y-2 shrink-0 max-h-[52%] overflow-y-auto scroll-thin">
          {editing ? (
            <form onSubmit={(e) => void saveEdit(e)} className="space-y-2.5 animate-fade-in">
              <input
                autoFocus
                value={editTitle}
                spellCheck={spellCheck}
                onChange={(e) => setEditTitle(e.target.value)}
                aria-label="Task title"
                placeholder="Task title"
                className="w-full h-9 px-3 rounded-container border border-line-strong bg-card text-subhead font-semibold text-fg outline-none focus:border-accent focus:shadow-[var(--ring)]"
              />
              <textarea
                rows={3}
                value={editDesc}
                spellCheck={spellCheck}
                onChange={(e) => setEditDesc(e.target.value)}
                aria-label="Task description"
                placeholder="Add details…"
                className="w-full px-3 py-2 rounded-container border border-line-strong bg-card text-callout text-fg leading-relaxed outline-none resize-none focus:border-accent focus:shadow-[var(--ring)]"
              />
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" loading={act.busy} disabled={!editTitle.trim()}>
                  Save
                </Button>
              </div>
            </form>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2">
                <h2 className="font-display text-title font-bold text-fg leading-snug min-w-0 flex-1 [overflow-wrap:anywhere] text-balance">{task.title}</h2>
                <button
                  type="button"
                  aria-expanded={true}
                  aria-label="Collapse task details"
                  title="Collapse task details"
                  onClick={() => setDetailsCollapsed(true)}
                  className="size-7 justify-center -mr-1.5 rounded-control text-footnote text-fg-3 hover:text-fg hover:bg-hover inline-flex items-center gap-1 shrink-0 transition-colors"
                >
                  <ChevronUp className="size-3.5" />
                </button>
              </div>
              {task.description && (
                <p className="text-callout text-fg-2 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {task.description}
                </p>
              )}
            </>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-footnote">
            <div className="flex items-center gap-2">
              <span className="text-fg-3">Status</span>
              <Select
                size="sm"
                ariaLabel="Task status"
                inlineValue={<span className="task-mark" data-status={task.status}>{taskStatusLabel(task.status)}</span>}
                value={task.status}
                options={statusOptions}
                onChange={(next) => {
                  const prevTask = qc.getQueryData<Task>(["task", spaceSlug, taskID]);
                  const prevBoot = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
                  if (prevTask) qc.setQueryData<Task>(["task", spaceSlug, taskID], { ...prevTask, status: next });
                  if (prevBoot) {
                    qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
                      ...prevBoot,
                      tasks: prevBoot.tasks.map((item) => (item.id === task.id ? { ...item, status: next } : item)),
                    });
                  }
                  void act.run(async () => {
                    try {
                      await api.updateTaskStatus(spaceSlug, task.id, next);
                    } catch (err) {
                      if (prevTask) qc.setQueryData(["task", spaceSlug, taskID], prevTask);
                      if (prevBoot) qc.setQueryData(["bootstrap", spaceSlug], prevBoot);
                      throw err;
                    }
                    refresh();
                  });
                }}
                menuWidth={196}
                className="w-fit min-w-[132px] max-w-full"
              />
            </div>
            <div className="flex flex-wrap items-center gap-x-2 min-w-0">
              <span className="text-fg-3">Assignee</span>
              <div className="flex flex-wrap items-center gap-x-1 min-w-0">
                <Select
                  size="sm"
                  searchable
                  searchPlaceholder="Search channel members…"
                  ariaLabel="Task assignee"
                  inlineValue={
                    <span className="flex items-center gap-1.5 min-w-0 font-medium">
                      {assigneeMember && <MemberAvatar id={assigneeMember.id} kind={assigneeMember.kind} name={assigneeMember.display_name} size="xs" />}
                      <span className="truncate">{task.assignee_display_name || "Unassigned"}</span>
                    </span>
                  }
                  value={task.assignee_member_id ?? ""}
                  options={assigneeOptions}
                  disabled={!open}
                  onChange={(next) => {
                    const nextMember = assigneePool.find((m) => m.id === next);
                    const prevTask = qc.getQueryData<Task>(["task", spaceSlug, taskID]);
                    const prevBoot = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
                    const patch = {
                      assignee_member_id: next || undefined,
                      assignee_display_name: nextMember?.display_name,
                      assignee_kind: nextMember?.kind,
                    };
                    if (prevTask) qc.setQueryData<Task>(["task", spaceSlug, taskID], { ...prevTask, ...patch });
                    if (prevBoot) {
                      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
                        ...prevBoot,
                        tasks: prevBoot.tasks.map((item) => (item.id === task.id ? { ...item, ...patch } : item)),
                      });
                    }
                    void act.run(async () => {
                      try {
                        await api.assignTask(spaceSlug, task.id, next);
                      } catch (err) {
                        if (prevTask) qc.setQueryData(["task", spaceSlug, taskID], prevTask);
                        if (prevBoot) qc.setQueryData(["bootstrap", spaceSlug], prevBoot);
                        throw err;
                      }
                      refresh();
                    });
                  }}
                  menuWidth={240}
                  className="w-fit min-w-[132px] max-w-[min(210px,100%)]"
                />
                {canClaim && (
                  <Button size="sm" variant="ghost" className="text-accent-text" loading={act.busy} onClick={() => void act.run(() => api.claimTask(spaceSlug, task.id)).then(refresh)}>
                    Claim
                  </Button>
                )}
                {canUnclaim && (
                  <Button size="sm" variant="ghost" loading={act.busy} onClick={() => void act.run(() => api.unclaimTask(spaceSlug, task.id)).then(refresh)}>
                    Unclaim
                  </Button>
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1 text-caption text-fg-3">
            {task.source_message_id && onOpenConversation && (
              <button type="button" onClick={() => onOpenConversation(task.channel_id, task.source_message_id)}
                className="inline-flex items-center gap-1.5 hover:underline hover:text-fg underline-offset-2">
                <MessageSquare className="size-3.5" />Source message
              </button>
            )}
            <time className="ml-auto" dateTime={task.updated_at} title={formatTimestamp(task.updated_at)}>Updated {formatShortTime(task.updated_at)}</time>
            <span aria-hidden>·</span>
            <span className="font-mono">rev {task.revision}</span>
          </div>
          {!!taskHistory?.length && (
            <details className="group/history text-footnote text-fg-3">
              <summary className="flex w-fit items-center gap-1.5 cursor-pointer hover:text-fg [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-3.5 group-open/history:rotate-90" />History
                <span className="font-mono text-caption">{taskHistory.length}</span>
              </summary>
              <div className="mt-2 space-y-1.5">
                {taskHistory.map((m) => (
                  <div key={m.id} className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="font-medium text-fg-2">{m.author_display_name}</span> {describeAction(m.action_kind, m.payload_json) ?? m.body_markdown}
                    </span>
                    <time title={formatTimestamp(m.created_at)} className="text-caption shrink-0">{formatClock(m.created_at)}</time>
                  </div>
                ))}
              </div>
            </details>
          )}
        </section>
      )}

      <div className="mx-5 py-2 flex items-center gap-2 text-footnote shrink-0">
        <span className="font-semibold text-fg-2">Discussion</span>
        <span className="tabular text-fg-4">{taskMsgs?.length ?? task.message_count}</span>
        <span className="h-px bg-line flex-1" />
      </div>

      <div className="relative flex-1 min-h-0">
        <div ref={stream.ref} onScroll={stream.onScroll} className="h-full overflow-y-auto scroll-thin px-5 pt-2 pb-4 space-y-4">
          <LoadEarlierButton hasMore={history.hasMore} loading={history.loading} onClick={() => void history.loadEarlier()} />
          {task.conversation_id && msgsQ.isLoading ? (
            <MessageListSkeleton rows={3} compact />
          ) : task.conversation_id && msgsQ.isError && !msgsQ.data ? (
            <ErrorState
              compact
              title="Couldn't load discussion"
              message={msgsQ.error instanceof Error ? msgsQ.error.message : undefined}
              onRetry={() => void msgsQ.refetch()}
            />
          ) : !task.conversation_id || !taskMsgs?.length ? (
            <p className="pt-1 text-footnote text-fg-3">No replies yet. Add a note or mention someone below.</p>
          ) : (
            taskMsgs.map((m) => (
              <div key={m.id} data-task-msg-id={m.id} data-stream-id={m.id} data-stream-seq={m.seq}
                className={position.highlighted === m.id ? "rounded-container bg-accent-soft" : undefined}>
                <CompactMessage
                  m={m}
                  spaceSlug={spaceSlug}
                  boot={boot}
                  onSelectTarget={onSelectTarget}
                  onReviewAgentProposal={onReviewAgentProposal}
                  pickerOpen={pickerMsgID === m.id}
                  onPickerOpenChange={(open) => setPickerMsgID(open ? m.id : null)}
                  onToggleReaction={(id, emoji, reacted) => void reactions.toggle(id, emoji, reacted)}
                  onJumpToRef={(ref) => {
                    if (ref.conversation_id && ref.conversation_id !== task.conversation_id) {
                      onOpenConversation?.(ref.conversation_id, ref.id);
                      return;
                    }
                    position.jump(ref.id, ref.seq);
                  }}
                />
              </div>
            ))
          )}
        </div>
        <NewMessagesPill count={stream.newCount} farFromEnd={stream.farFromEnd} onClick={stream.jumpToEnd} />
      </div>

      <ReplyBox
        key={`task:${task.id}`}
        spaceSlug={spaceSlug}
        draftKey={`task:${task.id}`}
        placeholder={`Reply in #${task.number}…`}
        members={members}
        selfID={boot.current_member.id}
        autoFocus
        onEscapeEmpty={onClose}
        onSend={async (body, ids, id) => {
          let convID = task.conversation_id;
          if (!convID) convID = (await api.ensureTaskConv(spaceSlug, task.id)).task.conversation_id;
          if (!convID) throw new Error("Task discussion unavailable");
          const res = await api.sendMessage(spaceSlug, convID, body, undefined, ids, undefined, id);
          if (res.message) mergeMessageIntoCache(qc, spaceSlug, convID, res.message);
          stream.jumpToEnd();
          refresh();
        }}
      />
    </>
  );
}

function ThreadDetail({
  spaceSlug,
  boot,
  threadConvID,
  focus,
  rootMessageID,
  pendingRoot,
  parentSlug,
  fromChannelID,
  onBack,
  onClose,
  onSelectTarget,
  onOpenConversation,
  onReviewAgentProposal,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  threadConvID: string;
  focus?: MessageFocus;
  rootMessageID: string;
  pendingRoot?: Message;
  parentSlug: string;
  fromChannelID?: string;
  onBack?: () => void;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
  onOpenConversation?: (convID: string, focusMessageID?: string) => void;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
}) {
  const mobile = useIsMobile();
  const qc = useQueryClient();
  const act = useAction();
  const [pickerMsgID, setPickerMsgID] = useState<string | null>(null);
  const msgsQ = useQuery({
    queryKey: ["messages", spaceSlug, threadConvID],
    queryFn: () => api.listMessages(spaceSlug, threadConvID, true),
    refetchOnMount: "always",
    enabled: Boolean(threadConvID),
  });
  const reactions = useReactionToggle(spaceSlug, threadConvID, undefined, boot.current_member.id);
  const following = msgsQ.data?.following;
  const done = msgsQ.data?.done;
  const tail = msgsQ.data?.messages;
  const stream = useStickToBottom({
    streamKey: threadConvID,
    count: tail?.length ?? 0,
    lastSeq: tail?.at(-1)?.seq,
    lastId: tail?.at(-1)?.id,
  });
  const history = useOlderMessages({
    spaceSlug, convID: threadConvID, latest: tail, latestHasMore: msgsQ.data?.has_more,
    scrollRef: stream.ref, onAdjustScroll: stream.syncScrollTop,
  });
  const threadMsgs = history.messages;
  // The root lives in the parent conversation.
  const rootMsg = msgsQ.data?.root ?? (threadConvID ? undefined : pendingRoot);
  const rootReactions = useReactionToggle(
    spaceSlug,
    rootMsg?.conversation_id,
    (messageID, next) =>
      qc.setQueryData<{ root?: Message }>(["messages", spaceSlug, threadConvID], (old) =>
        old?.root?.id === messageID ? { ...old, root: { ...old.root, reactions: next } } : old,
      ),
    boot.current_member.id,
  );
  const shownMsgs = useMemo(() => (rootMsg ? [rootMsg, ...(threadMsgs ?? [])] : (threadMsgs ?? [])), [rootMsg, threadMsgs]);
  const threadInInbox = boot.inbox.some((i) => i.conversation_id === threadConvID);
  useEffect(() => {
    if (!threadInInbox || !msgsQ.isFetchedAfterMount || msgsQ.isFetching) return;
    qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) =>
      prev ? { ...prev, inbox: prev.inbox.filter((i) => i.conversation_id !== threadConvID) } : prev,
    );
    void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["me"] });
  }, [threadConvID, threadInInbox, msgsQ.isFetchedAfterMount, msgsQ.isFetching, qc, spaceSlug]);
  useEffect(() => {
    if (!msgsQ.isFetchedAfterMount || msgsQ.isFetching) return;
    if (fromChannelID) {
      void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug, fromChannelID] });
    } else {
      void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug] });
    }
  }, [threadConvID, fromChannelID, msgsQ.isFetchedAfterMount, msgsQ.isFetching, qc, spaceSlug]);
  const agentReadMap = useMemo(
    () => buildAgentReadMap(threadMsgs, msgsQ.data?.agent_reads, boot.members),
    [threadMsgs, msgsQ.data?.agent_reads, boot.members],
  );
  const { jump, highlighted: highlightedMsgID } = useMessagePosition({
    scrollRef: stream.ref, messages: threadMsgs, focus, ensureSeqLoaded: history.ensureSeqLoaded,
    remember: threadConvID ? `${boot.current_member.id}:${threadConvID}` : undefined,
    sync: stream.syncScrollTop, failed: msgsQ.isError,
  });
  const members = useMentionMembers(spaceSlug, boot, threadConvID || pendingRoot?.conversation_id);
  // Keep the same editor when the first reply promotes a pending root to a thread.
  const draftKey = threadConvID ? `thread:${threadConvID}` : `thread-new:${rootMessageID}`;
  const originalRef = useRef<HTMLDivElement>(null);
  const [originalHidden, setOriginalHidden] = useState(false);
  useEffect(() => {
    setOriginalHidden(false);
    const original = originalRef.current;
    if (!original || !stream.ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      setOriginalHidden(!entry.isIntersecting && entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0));
    }, { root: stream.ref.current });
    observer.observe(original);
    return () => observer.disconnect();
  }, [rootMsg?.id, stream.ref]);

  const jumpToThreadMessage = (id: string) => jump(id);

  function jumpToRef(ref: MessageRef) {
    if (ref.conversation_id && ref.conversation_id !== threadConvID) {
      onOpenConversation?.(ref.conversation_id, ref.id);
      return;
    }
    jump(ref.id, ref.seq);
  }

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          following === undefined ? null : (
            <>
              <IconButton
                label={done ? "Restore to active threads" : "Mark thread done"}
                active={Boolean(done)}
                disabled={act.busy}
                onClick={() => {
                  const nextDone = !done;
                  const key = ["messages", spaceSlug, threadConvID];
                  const prev = qc.getQueryData<{ messages: Message[]; read_seq: number; following: boolean; done?: boolean; has_more?: boolean }>(key);
                  if (prev) qc.setQueryData(key, { ...prev, done: nextDone, following: nextDone ? prev.following : true });
                  void act.run(async () => {
                    try {
                      if (nextDone) await api.markDone(spaceSlug, threadConvID);
                      else await api.unmarkDone(spaceSlug, threadConvID);
                    } catch (err) {
                      if (prev) qc.setQueryData(key, prev);
                      throw err;
                    }
                    await qc.invalidateQueries({ queryKey: key });
                    if (fromChannelID) {
                      void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug, fromChannelID] });
                    } else {
                      void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug] });
                    }
                    void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
                    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                  });
                }}
              >
                <Check className={done ? "text-online" : ""} />
              </IconButton>
              <IconButton
                label={following ? "Following" : "Follow"}
                active={following}
                disabled={act.busy}
                onClick={() => {
                  const nextFollowing = !following;
                  const key = ["messages", spaceSlug, threadConvID];
                  const prev = qc.getQueryData<{ messages: Message[]; read_seq: number; following: boolean; done?: boolean; has_more?: boolean }>(key);
                  if (prev) qc.setQueryData(key, { ...prev, following: nextFollowing });
                  void act.run(async () => {
                    try {
                      await api.setFollowing(spaceSlug, threadConvID, nextFollowing);
                    } catch (err) {
                      if (prev) qc.setQueryData(key, prev);
                      throw err;
                    }
                    await qc.invalidateQueries({ queryKey: key });
                    if (fromChannelID) {
                      void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug, fromChannelID] });
                    } else {
                      void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug] });
                    }
                    void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
                  });
                }}
              >
                {following ? <Bell className="text-accent-text" /> : <BellOff />}
              </IconButton>
            </>
          )
        }
      >
        {onBack && (
          <IconButton label="Back to threads" onClick={onBack}>
            {mobile ? <MessageSquare /> : <ArrowLeft />}
          </IconButton>
        )}
        {originalHidden && rootMsg ? (
          <button type="button" aria-label="Jump to original message" onClick={() => jumpToThreadMessage(rootMsg.id)}
            className="flex items-center gap-2 min-w-0 flex-1 h-10 px-1 -ml-1 text-left rounded-control hover:bg-hover">
            <MemberAvatar id={rootMsg.author_member_id} name={rootMsg.author_display_name || "?"} kind={rootMsg.author_kind ?? "human"} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold text-footnote">{stripMarkdownPreview(rootMsg.body_markdown) || "Original message"}</span>
              <span className="block truncate text-caption text-fg-3">{rootMsg.author_display_name}{parentSlug && ` · #${parentSlug}`}</span>
            </span>
            <ChevronUp className="size-4 shrink-0 text-fg-3" />
          </button>
        ) : (
          <>
            {(!mobile || !onBack) && <MessageSquare className="size-4 text-fg-3 shrink-0" />}
            <span className="font-semibold text-fg shrink-0">Thread</span>
            {parentSlug && (
              <button type="button" disabled={!onOpenConversation || !rootMsg}
                className="text-fg-3 truncate min-w-0 enabled:hover:underline underline-offset-2" title={`#${parentSlug}`}
                onClick={() => rootMsg && onOpenConversation?.(rootMsg.conversation_id, rootMsg.id)}>#{parentSlug}</button>
            )}
          </>
        )}
      </PaneHeader>
      <div className="relative flex-1 min-h-0">
        <div ref={stream.ref} onScroll={stream.onScroll} className="h-full overflow-y-auto scroll-thin pl-5 pr-7 py-4">
          <LoadEarlierButton hasMore={history.hasMore} loading={history.loading} onClick={() => void history.loadEarlier()} />
          {msgsQ.isLoading ? (
            <MessageListSkeleton rows={4} compact />
          ) : msgsQ.isError && !msgsQ.data ? (
            <ErrorState
              compact
              title="Couldn't load thread"
              message={msgsQ.error instanceof Error ? msgsQ.error.message : undefined}
              onRetry={() => void msgsQ.refetch()}
            />
          ) : (
            shownMsgs.map((m, i) => {
              const grouped = shownMsgs[i - 1] !== rootMsg && continuesMessageGroup(shownMsgs[i - 1], m);
              return (
                <div
                  key={m.id}
                  ref={m === rootMsg ? originalRef : undefined}
                  data-thread-msg-id={m.id}
                  data-stream-id={m.id}
                  data-stream-seq={m === rootMsg ? undefined : m.seq}
                  className={`rounded-container transition-colors duration-200 ${i === 0 ? "" : grouped ? "mt-1.5" : "mt-4"} ${
                    highlightedMsgID === m.id
                      ? "bg-accent-soft -mx-2 px-2"
                      : ""
                  }`}
                >
                  <CompactMessage
                    m={m}
                    grouped={grouped}
                    spaceSlug={spaceSlug}
                    boot={boot}
                    onSelectTarget={onSelectTarget}
                    onReviewAgentProposal={onReviewAgentProposal}
                    pickerOpen={pickerMsgID === m.id}
                    onPickerOpenChange={(open) => setPickerMsgID(open ? m.id : null)}
                    onToggleReaction={(id, emoji, reacted) =>
                      void (m === rootMsg ? rootReactions : reactions).toggle(id, emoji, reacted)
                    }
                    onJumpToRef={jumpToRef}
                  />
                  {m !== rootMsg && (
                    <AgentReadReceipts
                      agents={agentReadMap.get(m.id)}
                      boot={boot}
                      onSelectAgent={(memberID) => onSelectTarget({ kind: "agent", memberID })}
                    />
                  )}
                  {i === 0 && m === rootMsg && (threadMsgs?.length ?? 0) > 0 && (
                    <div className="mt-4 flex items-center gap-2.5 text-footnote font-semibold text-fg-3">
                      <span className="tabular">
                        {threadMsgs?.length} {threadMsgs?.length === 1 ? "reply" : "replies"}
                      </span>
                      <span className="flex-1 h-px bg-line" />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        <ThreadOutlineRail messages={shownMsgs} selfID={boot.current_member.id} onJump={jumpToThreadMessage} />
        <NewMessagesPill count={stream.newCount} farFromEnd={stream.farFromEnd} onClick={stream.jumpToEnd} />
      </div>
      <ReplyBox
        key={rootMessageID || threadConvID}
        spaceSlug={spaceSlug}
        draftKey={draftKey}
        placeholder="Reply in thread…"
        members={members}
        selfID={boot.current_member.id}
        autoFocus
        onEscapeEmpty={onClose}
        onSend={async (body, ids, id) => {
          if (!threadConvID) {
            if (!pendingRoot) throw new Error("Original message unavailable");
            // Replying to the root creates the thread; then show it like any other thread.
            const res = await api.sendMessage(spaceSlug, pendingRoot.conversation_id, body, pendingRoot.id, ids, undefined, id);
            void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, pendingRoot.conversation_id] });
            void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
            const nextKey = `thread:${res.message.conversation_id}`;
            const unsent = readDraft(draftKey);
            if (unsent && !readDraft(nextKey)) {
              writeDraft(nextKey, unsent);
              writeDraft(draftKey, { text: "", replyTo: null });
            }
            onSelectTarget({ kind: "thread", threadConvID: res.message.conversation_id, rootMessageID: pendingRoot.id, parentSlug, fromChannelID });
            return;
          }
          const res = await api.sendMessage(spaceSlug, threadConvID, body, undefined, ids, undefined, id);
          if (res.message) mergeMessageIntoCache(qc, spaceSlug, threadConvID, res.message);
          stream.jumpToEnd();
          void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, threadConvID] });
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
        }}
      />
    </>
  );
}

function DriverEditor({ spaceSlug, member, boot, onDone }: { spaceSlug: string; member: Member; boot: BootstrapData; onDone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const spellCheck = useSpellCheckAttr();
  const { templates } = useAgentTemplates();
  const computer = boot.computers.find((c) => c.id === member.agent?.computer_id);
  const otherAgents = boot.members.filter((m) => m.kind === "agent" && m.agent && m.id !== member.id);
  const [draft, setDraft] = useState<DriverDraft>(() => draftFromAgent(member, computer));
  const [activeTemplateID, setActiveTemplateID] = useState("");
  const [sourceAgentID, setSourceAgentID] = useState("");
  const [apiKeyNotice, setApiKeyNotice] = useState("");
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [tplName, setTplName] = useState("");
  const [errors, setErrors] = useState<ReturnType<typeof validateDriver>>({});
  const { busy, run } = useAction();
  const activeTemplate = templates.find((t) => t.id === activeTemplateID) ?? null;
  const sourceAgent = otherAgents.find((m) => m.id === sourceAgentID) ?? null;

  function applyTemplate(tpl: AgentTemplate) {
    setActiveTemplateID(tpl.id);
    setSourceAgentID("");
    setApiKeyNotice("");
    setErrors({});
    // Blank template fields keep existing values; templates never carry API keys.
    setDraft((cur) => mergeDraft(cur, draftFromTemplate(tpl, computer)));
  }

  function applyAgentDriver(agentID: string) {
    setSourceAgentID(agentID);
    setActiveTemplateID("");
    setErrors({});
    const src = otherAgents.find((m) => m.id === agentID);
    if (!src) {
      setApiKeyNotice("");
      return;
    }
    setDraft((cur) => ({ ...draftFromAgent(src, computer), apiKey: cur.apiKey }));
    setApiKeyNotice(src.agent?.driver_kind === "builtin" && src.agent.driver_config?.api_key_set ? src.display_name : "");
  }

  function resetDraft() {
    setActiveTemplateID("");
    setSourceAgentID("");
    setApiKeyNotice("");
    setErrors({});
    setDraft(draftFromAgent(member, computer));
  }

  function handleSaveDriverTemplate() {
    const clean = tplName.trim();
    if (!clean) return;
    if (draft.kind === "acp") {
      const parsed = splitCommandArgs(draft.command);
      if (parsed.error) {
        setErrors({ command: parsed.error });
        return;
      }
    }
    const saved = saveAgentTemplate(
      templateFromDriver(clean, draft.kind, driverInput(draft), member.agent?.computer_id),
    );
    setActiveTemplateID(saved.id);
    setSourceAgentID("");
    setSavingTemplate(false);
    setTplName("");
    toast(`Saved driver template “${saved.name}”`, "success");
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const errs = validateDriver(draft);
        setErrors(errs);
        if (Object.keys(errs).length > 0) return;
        void run(async () => {
          await api.updateAgentDriver(spaceSlug, member.id, draft.kind, driverInput(draft));
          await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          toast(`${member.display_name} restarted with the new driver`, "success");
          onDone();
        });
      }}
      className="space-y-4 animate-fade-in"
    >
      {(otherAgents.length > 0 || templates.length > 0) && (
        <div className="space-y-2.5 pb-3 border-b border-line">
          <div className="flex items-center justify-between gap-2">
            <span className="text-footnote font-medium text-fg-3">
              {otherAgents.length > 0 && templates.length > 0
                ? "Copy or apply"
                : otherAgents.length > 0
                  ? "Copy from agent"
                  : "Apply template"}
            </span>
            {(activeTemplate || sourceAgent) && (
              <button
                type="button"
                onClick={resetDraft}
                className="text-caption text-fg-3 hover:text-fg transition-colors"
              >
                Reset
              </button>
            )}
          </div>
          {otherAgents.length > 0 && (
            <Select
              size="sm"
              ariaLabel="Copy driver from agent"
              searchable={otherAgents.length > 5}
              searchPlaceholder="Filter agents…"
              placeholder="Copy driver from another agent…"
              value={sourceAgentID}
              onChange={applyAgentDriver}
              options={otherAgents.map((m) => ({
                value: m.id,
                label: m.display_name,
                icon: (
                  <MemberAvatar
                    id={m.id}
                    name={m.display_name}
                    kind="agent"
                    size="xs"
                    avatarSeed={m.agent?.avatar_seed}
                    state={m.agent?.runtime_state}
                  />
                ),
                trailing: <span className="font-mono">{agentDriverSummary(m)}</span>,
              }))}
            />
          )}
          {templates.length > 0 && (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Driver templates">
              {templates.map((tpl) => {
                const active = activeTemplateID === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => applyTemplate(tpl)}
                    title={tpl.role_text || templateDriverSummary(tpl)}
                    className={`h-7 max-w-full min-w-0 px-2.5 rounded-control border text-footnote inline-flex items-center gap-1.5 transition-colors ${
                      active
                        ? "border-accent text-accent-text bg-accent-soft"
                        : "border-line text-fg-2 bg-subtle/50 hover:border-line-strong hover:text-fg"
                    }`}
                  >
                    <span className="truncate max-w-[140px] shrink-0 font-medium">{tpl.name}</span>
                    <span className="min-w-0 truncate font-mono text-label opacity-65">{templateDriverSummary(tpl)}</span>
                  </button>
                );
              })}
            </div>
          )}
          <p className="text-caption text-fg-3 leading-snug">
            {sourceAgent
              ? `Copied driver from ${sourceAgent.display_name}. Role, skills, MCP, and API keys stay untouched.`
              : activeTemplate
                ? `Applied “${activeTemplate.name}”. Blank fields and API keys stay untouched — review before saving.`
                : "Only updates driver fields; role, skills, MCP, and API keys are kept."}
          </p>
        </div>
      )}
      {apiKeyNotice && (
        <div className="px-3 py-2 rounded-container border border-line bg-subtle/60 text-footnote text-fg-2 leading-snug animate-fade-in">
          API key from <span className="font-medium text-fg">{apiKeyNotice}</span> is not copied for security — leave empty to keep this agent&apos;s key or enter a new one below.
        </div>
      )}
      <DriverFields
        draft={draft}
        onChange={setDraft}
        computer={computer}
        errors={errors}
        apiKeySet={member.agent?.driver_kind === "builtin" && member.agent.driver_config?.api_key_set}
      />
      {savingTemplate ? (
        <div className="rounded-container border border-line bg-subtle/40 p-2.5 space-y-2 animate-fade-in">
          <div className="text-caption font-medium text-fg-2">Save driver as cross-space template (no role or API key)</div>
          <div className="flex items-center gap-1.5">
            <input
              autoFocus
              value={tplName}
              spellCheck={spellCheck}
              onChange={(e) => setTplName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSaveDriverTemplate();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setSavingTemplate(false);
                }
              }}
              placeholder="e.g. Agy Neon Medium"
              aria-label="Driver template name"
              maxLength={48}
              className="flex-1 h-8 px-2.5 rounded-container border border-line-strong bg-card text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
            />
            <Button type="button" size="sm" variant="ghost" onClick={() => setSavingTemplate(false)}>
              Cancel
            </Button>
            <Button type="button" size="sm" variant="secondary" disabled={!tplName.trim()} onClick={handleSaveDriverTemplate}>
              Save
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        {!savingTemplate ? (
          <button
            type="button"
            onClick={() => {
              setTplName(
                templateDriverSummary({ driver_kind: draft.kind, driver_config: driverInput(draft) }) || `${member.display_name} driver`,
              );
              setSavingTemplate(true);
            }}
            className="inline-flex items-center gap-1.5 text-caption font-medium text-fg-3 hover:text-fg transition-colors"
          >
            <Bookmark className="size-3.5" />
            <span>Save driver as template</span>
          </button>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" size="sm" loading={busy}>
            Save and restart
          </Button>
        </div>
      </div>
    </form>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="px-5 py-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-callout font-semibold text-fg">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

const STEP_TIME_FMT = new Intl.DateTimeFormat(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
const STEP_DATE_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const STEP_DATE_YEAR_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

function formatStepTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return STEP_TIME_FMT.format(d);
}

function stepLocalDayKey(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatStepDateLabel(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (d.getFullYear() === today.getFullYear()) {
    return STEP_DATE_FMT.format(d);
  }
  return STEP_DATE_YEAR_FMT.format(d);
}

function formatRecentActivityTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const clock = formatClock(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return clock;
  const dateLabel = formatStepDateLabel(iso);
  return dateLabel ? `${dateLabel} ${clock}` : clock;
}

interface ActivityDayGroup {
  key: string;
  label: string;
  includeWorking: boolean;
  steps: AgentActivityStep[];
}

function compactStepPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^(?:\.\.\/)+/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length <= 3) return cleaned;
  return `…/${parts.slice(-3).join("/")}`;
}

function formatStepToolTitle(step: AgentActivityStep): string {
  const raw = step.tool.trim();
  const lower = raw.toLowerCase();
  if (/^(bash|shell|exec|execute|run_command|terminal)$/.test(lower)) return "Running shell";
  if (/^(read|read_file|view|cat)$/.test(lower)) return "Reading file";
  if (/^(edit|edit_file|write|write_file|patch)$/.test(lower)) return "Editing file";
  if (/^(search_web|web_search|fetch)$/.test(lower)) return "Searching web";
  const fileMatch = raw.match(/^(File|Read|Edit|Write)\s+(.+)$/i);
  if (fileMatch) {
    const verb = fileMatch[1][0].toUpperCase() + fileMatch[1].slice(1).toLowerCase();
    return `${verb} · ${compactStepPath(fileMatch[2])}`;
  }
  return raw || "Tool call";
}

function formatStepDetail(step: AgentActivityStep): string {
  const parts: string[] = [];
  if (step.input) parts.push(step.input);
  if (step.output) parts.push(step.output);
  if (step.error) parts.push(step.error);
  return parts.join("\n");
}

function ActivityTimelineRow({ step, isLast }: { step: AgentActivityStep; isLast: boolean }) {
  const detail = formatStepDetail(step);
  const title = formatStepToolTitle(step);
  const isLongDetail = detail.length > 140 || detail.includes("\n");
  const isLongTitle = title.length > 72 || title.includes("\n");
  const expandable = isLongDetail || isLongTitle;
  const [expanded, setExpanded] = useState(step.status === "running");
  const pixelStyle =
    step.status === "running"
      ? { background: "var(--dot-busy)" }
      : step.status === "error"
        ? { background: "var(--dot-error)" }
        : { background: "var(--dot-online)" };
  const duration =
    step.status !== "running" && step.duration_ms && step.duration_ms > 0
      ? step.duration_ms < 1000
        ? `${step.duration_ms}ms`
        : `${(step.duration_ms / 1000).toFixed(1)}s`
      : null;
  const timeLabel = formatStepTime(step.started_at);
  const titleTooltip = step.tool.trim() && step.tool.trim() !== title ? step.tool.trim() : undefined;

  return (
    <li
      className={`relative grid grid-cols-[10px_minmax(0,1fr)_auto] gap-x-3 py-[7px] before:absolute before:top-0 before:bottom-0 before:left-[5px] before:border-l before:border-line first:before:top-[15px] ${
        isLast ? "before:bottom-auto before:h-[15px]" : ""
      } only:before:hidden`}
    >
      <span
        aria-hidden
        style={pixelStyle}
        className="relative z-10 size-2 rounded-[2px] mt-[5px] ml-[1px] shadow-[inset_0_0_0_1px_rgba(23,21,21,0.18),0_0_0_3px_var(--card)]"
      />
      <div className="min-w-0 overflow-hidden">
        {expandable ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            title={titleTooltip}
            className="w-full flex items-start gap-1 text-left font-mono text-[12px] leading-[18px] text-fg-2 hover:text-fg transition-colors"
          >
            <span
              className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
                isLongTitle && !expanded ? "line-clamp-2" : ""
              } ${step.status === "running" ? "text-fg font-medium" : ""}`}
            >
              {title}
            </span>
            <span className="shrink-0 text-fg-4 text-[10px] leading-[18px]">{expanded ? "▾" : "▸"}</span>
          </button>
        ) : (
          <div
            title={titleTooltip}
            className={`font-mono text-[12px] leading-[18px] text-fg-2 [overflow-wrap:anywhere] ${
              step.status === "running" ? "text-fg font-medium" : ""
            }`}
          >
            {title}
          </div>
        )}
        {detail && (
          <p
            className={`mt-0.5 font-mono text-[11px] leading-[1.55] text-fg-3 whitespace-pre-wrap [overflow-wrap:anywhere] ${
              isLongDetail && !expanded ? "line-clamp-2" : ""
            }`}
          >
            {detail}
          </p>
        )}
      </div>
      <div
        className="shrink-0 self-start flex items-center gap-1.5 font-mono text-[11px] leading-[18px] text-fg-4 whitespace-nowrap tabular"
        title={formatTimestamp(step.started_at) || undefined}
      >
        {step.status === "error" && <span className="text-danger">failed</span>}
        {step.status === "error" && (duration || timeLabel) && (
          <span aria-hidden className="text-fg-4/40">·</span>
        )}
        {duration && <span className="text-fg-4/80">{duration}</span>}
        {duration && timeLabel && (
          <span aria-hidden className="text-fg-4/40">·</span>
        )}
        {timeLabel && <span>{timeLabel}</span>}
      </div>
    </li>
  );
}

function AgentActivityTimeline({
  spaceSlug,
  boot,
  memberID,
  working,
  focusLabel,
  activity,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  memberID: string;
  working: boolean;
  focusLabel?: string;
  activity?: AgentActivity;
}) {
  const qc = useQueryClient();
  const [cacheVersion, setCacheVersion] = useState(0);
  const prevWorkingRef = useRef(working);
  const liveSteps = activity?.steps ?? [];

  const historyQ = useQuery({
    queryKey: ["agent-activity", spaceSlug, memberID],
    queryFn: () => api.listAgentActivity(spaceSlug, memberID, 100),
    staleTime: 15_000,
    retry: false,
  });

  useEffect(() => {
    if (prevWorkingRef.current && !working) {
      qc.invalidateQueries({ queryKey: ["agent-activity", spaceSlug, memberID] });
    }
    prevWorkingRef.current = working;
  }, [working, qc, spaceSlug, memberID]);

  useEffect(() => {
    if (liveSteps.length > 0 || !working) {
      recordAgentActivityCache(spaceSlug, memberID, {
        steps: liveSteps,
        focusLabel,
        working,
      });
    }
  }, [spaceSlug, memberID, working, focusLabel, liveSteps]);

  const cached = useMemo(
    () => readAgentActivityCache(spaceSlug, memberID),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spaceSlug, memberID, working, liveSteps, cacheVersion],
  );

  const serverSteps = historyQ.data?.steps ?? [];
  const serverFocusLabel = useMemo(() => {
    const cid = historyQ.data?.focus_conversation_id;
    if (!cid) return undefined;
    const conv = boot.conversations.find((c) => c.id === cid);
    if (!conv) return undefined;
    if (conv.kind === "public" || conv.kind === "private") return `#${conv.slug || conv.id}`;
    if (conv.kind === "dm") return "DM";
    if (conv.kind === "task") return "Task";
    if (conv.kind === "thread") return "Thread";
    return conv.slug || conv.topic || undefined;
  }, [historyQ.data?.focus_conversation_id, boot.conversations]);

  const steps = useMemo(() => {
    const base = serverSteps.length > 0 ? serverSteps : (cached?.steps ?? []);
    const merged = liveSteps.length > 0 ? mergeAgentActivitySteps(base, liveSteps) : base;
    return merged.slice().reverse();
  }, [serverSteps, cached?.steps, liveSteps]);

  const { showDateHeaders, dayGroups } = useMemo(() => {
    const todayKey = stepLocalDayKey(new Date().toISOString());
    const distinctDays = new Set<string>();
    if (working && todayKey) distinctDays.add(todayKey);
    for (const s of steps) {
      const k = stepLocalDayKey(s.started_at);
      if (k) distinctDays.add(k);
    }
    const needHeaders = distinctDays.size > 1 || Array.from(distinctDays).some((k) => k !== todayKey);
    if (!needHeaders) {
      return {
        showDateHeaders: false,
        dayGroups: [{ key: "all", label: "", includeWorking: working, steps }] as ActivityDayGroup[],
      };
    }

    const groups: ActivityDayGroup[] = [];
    for (const s of steps) {
      const key = stepLocalDayKey(s.started_at);
      const prev = groups[groups.length - 1];
      if (prev && (!key || prev.key === key)) {
        prev.steps.push(s);
      } else {
        groups.push({
          key: key || "undated",
          label: formatStepDateLabel(s.started_at),
          includeWorking: false,
          steps: [s],
        });
      }
    }
    if (working) {
      if (groups.length > 0 && groups[0].key === todayKey) {
        groups[0].includeWorking = true;
      } else {
        groups.unshift({
          key: todayKey || "today",
          label: "Today",
          includeWorking: true,
          steps: [],
        });
      }
    }
    return { showDateHeaders: true, dayGroups: groups };
  }, [steps, working]);

  const showingHistory = !working && liveSteps.length === 0 && steps.length > 0;
  const effectiveFocus = focusLabel || serverFocusLabel || cached?.focusLabel;
  const updatedAtISO = historyQ.data?.updated_at || (cached ? new Date(cached.updatedAt).toISOString() : undefined);
  const recentTimeLabel = formatRecentActivityTime(updatedAtISO);
  const hasAny = working || steps.length > 0;

  const renderWorkingRow = (hasStepsInGroup: boolean) => (
    <li
      className={`relative grid grid-cols-[10px_minmax(0,1fr)_auto] gap-x-3 py-[7px] before:absolute before:top-[15px] before:bottom-0 before:left-[5px] before:border-l before:border-line ${
        !hasStepsInGroup ? "before:hidden" : ""
      }`}
    >
      <span
        aria-hidden
        style={{ background: "var(--dot-busy)" }}
        className="relative z-10 size-2 rounded-[2px] mt-[5px] ml-[1px] shadow-[inset_0_0_0_1px_rgba(23,21,21,0.18),0_0_0_3px_var(--card)]"
      />
      <div className="min-w-0">
        <div className="font-mono text-[12px] leading-[18px] text-fg-2">Working</div>
        {effectiveFocus && (
          <p className="mt-0.5 font-mono text-[11px] leading-[1.55] text-fg-3 truncate">
            Focused on {effectiveFocus}
          </p>
        )}
      </div>
      <span className="font-mono text-[11px] leading-[18px] text-fg-4 whitespace-nowrap">live</span>
    </li>
  );

  return (
    <div className="flex-1 min-h-0 overflow-y-auto scroll-thin bg-card">
      {!hasAny ? (
        <div className="px-5 py-8 text-center">
          <div className="text-callout text-fg-3">No active turn right now.</div>
          <div className="mt-1 text-caption text-fg-4">Live tool calls and shell activity appear here while the agent is working.</div>
        </div>
      ) : (
        <>
          {showingHistory && (
            <div className="px-5 py-2 border-b border-line flex items-center justify-between gap-2 text-caption text-fg-4">
              <span className="truncate font-mono">
                Recent{effectiveFocus ? ` · ${effectiveFocus}` : ""}{recentTimeLabel ? ` · ${recentTimeLabel}` : ""}
              </span>
              <button
                type="button"
                onClick={async () => {
                  clearAgentActivityCache(spaceSlug, memberID);
                  setCacheVersion((v) => v + 1);
                  try {
                    await api.clearAgentActivity(spaceSlug, memberID);
                  } catch {
                    // Best-effort clear; local cache is already cleared.
                  }
                  qc.setQueryData(["agent-activity", spaceSlug, memberID], { steps: [] });
                }}
                className="text-fg-3 hover:text-fg transition-colors shrink-0"
              >
                Clear
              </button>
            </div>
          )}
          {showDateHeaders ? (
            <div className="px-5 py-3 space-y-3">
              {dayGroups.map((group) => (
                <div key={group.key}>
                  {group.label && (
                    <div className="flex items-center gap-2 mb-1 select-none">
                      <span className="font-mono text-[11px] text-fg-4 whitespace-nowrap">{group.label}</span>
                      <span className="flex-1 h-px bg-line/70" />
                    </div>
                  )}
                  <ol className="list-none m-0">
                    {group.includeWorking && renderWorkingRow(group.steps.length > 0)}
                    {group.steps.map((step, i) => (
                      <ActivityTimelineRow
                        key={step.id || `${step.tool}-${step.started_at ?? ""}-${i}`}
                        step={step}
                        isLast={i === group.steps.length - 1}
                      />
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          ) : (
            <ol className="list-none m-0 px-5 py-3">
              {working && renderWorkingRow(steps.length > 0)}
              {steps.map((step, i) => (
                <ActivityTimelineRow
                  key={step.id || `${step.tool}-${step.started_at ?? ""}-${i}`}
                  step={step}
                  isLast={i === steps.length - 1}
                />
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}

function AgentDetail({
  spaceSlug,
  boot,
  memberID,
  initialTab,
  initialFilePath,
  openNonce,
  onClose,
  onSelectTarget,
  onOpenConversation,
  onOpenDM,
  onCopyAgent,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  memberID: string;
  initialTab?: "overview" | "activity" | "workspace" | "memory" | "extensions";
  initialFilePath?: string;
  openNonce?: number;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
  onOpenConversation?: (convID: string, focusMessageID?: string) => void;
  onOpenDM?: (memberID: string) => void;
  onCopyAgent?: (agent: Member) => void;
}) {
  const qc = useQueryClient();
  const act = useAction();
  const toast = useToast();
  const spellCheck = useSpellCheckAttr();
  const [pending, setPending] = useState<"restart" | "reset_session" | "reset_memory" | "stop_turn" | "retire" | null>(null);
  const [stoppingTurn, setStoppingTurn] = useState(false);
  const [editing, setEditing] = useState(false);
  const [applyingDriver, setApplyingDriver] = useState(false);
  const [showAllRole, setShowAllRole] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [roleDraft, setRoleDraft] = useState("");
  const [avatarDraft, setAvatarDraft] = useState<{ memberID: string; seed: string } | null>(null);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"restart" | "reset_session" | "reset_memory" | "retire" | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [tplName, setTplName] = useState("");
  const targetFileTab = initialTab === "memory" ? "memory" : "workspace";
  const [tab, setTab] = useState<"overview" | "activity" | "workspace" | "memory" | "extensions">(initialFilePath ? targetFileTab : (initialTab ?? "overview"));

  useEffect(() => {
    if (initialFilePath) setTab(targetFileTab);
    else if (initialTab) setTab(initialTab);
  }, [initialTab, initialFilePath, openNonce, targetFileTab]);
  const member = boot.members.find((m) => m.id === memberID);
  const retired = !member ? boot.retired_members?.find((m) => m.id === memberID) : undefined;
  if (!member?.agent) {
    if (!retired) return <DetailSkeleton />;
    return (
      <>
        <PaneHeader onClose={onClose}>
          <span className="font-semibold text-fg">Agent</span>
        </PaneHeader>
        <div className="agent-profile min-w-0 flex-1 overflow-y-auto scroll-thin divide-y divide-line">
          <div className="px-5 py-4 flex items-start gap-4">
            <MemberAvatar
              id={retired.id}
              name={retired.display_name}
              kind={retired.kind}
              size="xl"
              avatarSeed={retired.avatar_seed}
              retired
            />
            <div className="min-w-0 flex-1">
              <div className="font-display text-headline font-semibold text-fg-2 truncate">{retired.display_name}</div>
              <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                <Badge tone="neutral">Retired</Badge>
              </div>
            </div>
          </div>
          <Section title="Profile">
            <div className="grid grid-cols-[98px_minmax(0,1fr)] gap-x-3 [overflow-wrap:anywhere]">
              <KV label="Status">
                <span className="text-fg-3">Retired</span>
              </KV>
              {retired.retired_at && (
                <KV label="Retired">
                  <span className="tabular text-fg-2" title={formatTimestamp(retired.retired_at)}>
                    {formatDay(retired.retired_at)}
                  </span>
                </KV>
              )}
            </div>
            {retired.role_text && (
              <p className="mt-3 text-footnote text-fg-2 leading-relaxed whitespace-pre-wrap">{retired.role_text}</p>
            )}
          </Section>
        </div>
      </>
    );
  }
  const ag = member.agent;
  const comp = boot.computers.find((c) => c.id === ag.computer_id);
  const otherAgents = boot.members.filter((m) => m.kind === "agent" && m.agent && m.id !== member.id);
  const canGovern = boot.current_member.access_level !== "member";
  const perms = new Set(member.permissions ?? []);
  const focus = agentFocus(boot, member);
  const st = ag.runtime_state;
  const cfg = ag.driver_config;
  const usage = useAgentUsage(spaceSlug, member.id, st === "working");

  useEffect(() => {
    if (member?.agent?.runtime_state !== "working") {
      setStoppingTurn(false);
    }
  }, [member?.agent?.runtime_state]);

  async function control(action: "restart" | "reset_session" | "reset_memory" | "stop_turn") {
    setPending(action);
    if (action === "stop_turn") setStoppingTurn(true);
    const ok = await act.run(() => api.controlAgent(spaceSlug, member!.id, action));
    setPending(null);
    if (ok) {
      setConfirmAction(null);
      if (action === "stop_turn") {
        window.setTimeout(() => setStoppingTurn(false), 15_000);
      } else if (action === "restart") {
        toast(`Restarted ${member!.display_name}`, "success");
      } else if (action === "reset_session") {
        toast(`Reset session for ${member!.display_name}`, "success");
      } else if (action === "reset_memory") {
        toast(`Cleared memory and reset session for ${member!.display_name}`, "success");
      }
    } else if (action === "stop_turn") {
      setStoppingTurn(false);
    }
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
  }

  async function retire() {
    setPending("retire");
    const ok = await act.run(() => api.retireAgent(spaceSlug, member!.id));
    setPending(null);
    if (ok) {
      setConfirmAction(null);
      toast(`Retired ${member!.display_name}`, "success");
      await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onClose();
    }
  }

  function submitTemplate(e: FormEvent) {
    e.preventDefault();
    const clean = tplName.trim();
    if (!clean) return;
    const saved = saveAgentTemplate(templateFromAgent(member!, clean));
    setSavingTemplate(false);
    setTplName("");
    toast(`Saved template “${saved.name}”`, "success");
  }

  function shuffleAvatarDraft() {
    if (savingAvatar) return;
    const current = (avatarDraft?.memberID === member!.id ? avatarDraft.seed : undefined) ?? ag.avatar_seed;
    const next = pickRandomAvatarPreset(current);
    setAvatarDraft({ memberID: member!.id, seed: next });
  }

  function useNameAvatarDraft() {
    if (savingAvatar) return;
    setAvatarDraft({ memberID: member!.id, seed: member!.display_name });
  }

  async function saveAvatarDraft() {
    if (savingAvatar || !avatarDraft || avatarDraft.memberID !== member!.id) return;
    setSavingAvatar(true);
    try {
      await api.updateAgentProfile(spaceSlug, member!.id, { avatar_seed: avatarDraft.seed });
      await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      setAvatarDraft(null);
      toast(`Updated avatar for ${member!.display_name}`, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to update avatar", "error");
    } finally {
      setSavingAvatar(false);
    }
  }


  const stateText = st === "paused" ? resumeLabel(ag.resume_at) : stateLabel(st);
  const activeAvatarDraft = avatarDraft?.memberID === member.id ? avatarDraft.seed : null;
  const displayedAvatarSeed = activeAvatarDraft ?? ag.avatar_seed;
  const avatarDirty = activeAvatarDraft !== null && activeAvatarDraft !== (ag.avatar_seed ?? "");

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          <>
            {onOpenDM && (
              <IconButton label="Message" onClick={() => onOpenDM(member.id)}>
                <MessageSquare />
              </IconButton>
            )}
            {canGovern && (
              <Menu
                width={196}
                trigger={(open, toggle) => (
                  <IconButton label="Agent actions" active={open} onClick={toggle}>
                    <MoreHorizontal />
                  </IconButton>
                )}
              >
                {(close) => (
                  <>
                    {onCopyAgent && (
                      <MenuItem
                        icon={<Copy />}
                        onSelect={() => {
                          close();
                          onCopyAgent(member);
                        }}
                      >
                        Copy to new agent
                      </MenuItem>
                    )}
                    <MenuItem
                      icon={<Bookmark />}
                      onSelect={() => {
                        close();
                        setTplName(member.display_name);
                        setSavingTemplate(true);
                      }}
                    >
                      Save as template
                    </MenuItem>
                    <div className="my-1 border-t border-line" />
                    <MenuItem
                      icon={<Eraser className="text-warm" />}
                      onSelect={() => {
                        close();
                        setTab("overview");
                        setConfirmAction("reset_memory");
                      }}
                    >
                      Fresh start
                    </MenuItem>
                    <MenuItem
                      icon={<Trash2 />}
                      tone="danger"
                      onSelect={() => {
                        close();
                        setTab("overview");
                        setConfirmAction("retire");
                      }}
                    >
                      Retire agent
                    </MenuItem>
                  </>
                )}
              </Menu>
            )}
          </>
        }
      >
        <span className="font-semibold text-fg shrink-0">Agent</span>
        <span className="text-fg-4 shrink-0">·</span>
        <span className="text-fg-2 min-w-0 truncate" title={member.display_name}>
          {member.display_name}
        </span>
      </PaneHeader>
      <div className="agent-tabs h-10 px-3 border-b border-line flex items-stretch shrink-0 bg-panel overflow-x-auto scroll-thin">
        <button
          type="button"
          aria-pressed={tab === "overview"}
          onClick={() => setTab("overview")}
          className={`relative px-1.5 text-footnote whitespace-nowrap shrink-0 inline-flex items-center transition-colors ${
            tab === "overview" ? "text-fg font-semibold" : "text-fg-3 font-medium hover:text-fg"
          }`}
        >
          Overview
          {tab === "overview" && <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] bg-accent" />}
        </button>
        <button
          type="button"
          aria-pressed={tab === "activity"}
          onClick={() => setTab("activity")}
          className={`relative px-1.5 text-footnote whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-colors ${
            tab === "activity" ? "text-fg font-semibold" : "text-fg-3 font-medium hover:text-fg"
          }`}
        >
          Activity
          {st === "working" && <span aria-hidden className="size-1.5 rounded-full bg-busy shrink-0" />}
          {tab === "activity" && <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] bg-accent" />}
        </button>
        {ag.driver_kind === "acp" && cfg?.provider && (
          <button
            type="button"
            aria-pressed={tab === "extensions"}
            onClick={() => setTab("extensions")}
            className={`relative px-1.5 text-footnote whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-colors ${
              tab === "extensions" ? "text-fg font-semibold" : "text-fg-3 font-medium hover:text-fg"
            }`}
          >
            <Puzzle className="size-3.5 shrink-0" />
            Skills &amp; MCP
            {(cfg.skill_dirs?.length ?? 0) + (cfg.mcp_servers?.filter((s) => s.enabled !== false).length ?? 0) > 0 && (
              <span className="font-mono text-caption text-fg-3 tabular">
                {(cfg.skill_dirs?.length ?? 0) + (cfg.mcp_servers?.filter((s) => s.enabled !== false).length ?? 0)}
              </span>
            )}
            {tab === "extensions" && <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] bg-accent" />}
          </button>
        )}
        <button
          type="button"
          aria-pressed={tab === "workspace"}
          onClick={() => setTab("workspace")}
          className={`relative px-1.5 text-footnote whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-colors ${
            tab === "workspace" ? "text-fg font-semibold" : "text-fg-3 font-medium hover:text-fg"
          }`}
        >
          <FolderOpen className="size-3.5 shrink-0" />
          Workspace
          {tab === "workspace" && <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] bg-accent" />}
        </button>
        <button
          type="button"
          aria-pressed={tab === "memory"}
          onClick={() => setTab("memory")}
          className={`relative px-1.5 text-footnote whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-colors ${
            tab === "memory" ? "text-fg font-semibold" : "text-fg-3 font-medium hover:text-fg"
          }`}
        >
          <Brain className="size-3.5 shrink-0" />
          Memory
          {tab === "memory" && <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] bg-accent" />}
        </button>
      </div>
      {savingTemplate && (
        <form onSubmit={submitTemplate} className="px-4 py-2.5 border-b border-line bg-subtle/40 flex items-center gap-1.5 shrink-0 animate-fade-in">
          <input
            autoFocus
            value={tplName}
            spellCheck={spellCheck}
            onChange={(e) => setTplName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setSavingTemplate(false)}
            placeholder="Template name…"
            aria-label="Template name"
            maxLength={48}
            className="flex-1 h-8 px-2.5 rounded-container border border-accent bg-card text-callout text-fg outline-none shadow-[var(--ring)] placeholder:text-fg-4"
          />
          <Button type="button" size="sm" variant="ghost" onClick={() => setSavingTemplate(false)}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!tplName.trim()}>
            Save
          </Button>
        </form>
      )}
      {tab === "activity" ? (
        <AgentActivityTimeline
          spaceSlug={spaceSlug}
          boot={boot}
          memberID={member.id}
          working={st === "working"}
          focusLabel={focus?.label}
          activity={ag.activity}
        />
      ) : tab === "workspace" || tab === "memory" ? (
        <AgentWorkspace
          key={`${member.id}:${tab}`}
          scope={tab}
          spaceSlug={spaceSlug}
          member={member}
          computer={comp}
          boot={boot}
          initialFilePath={tab === targetFileTab ? initialFilePath : undefined}
          openNonce={tab === targetFileTab ? openNonce : undefined}
        />
      ) : tab === "extensions" && ag.driver_kind === "acp" && cfg?.provider ? (
        <AgentExtensionsTab
          key={`${member.id}:extensions`}
          spaceSlug={spaceSlug}
          member={member}
          computer={comp}
          existingAgents={otherAgents}
          canGovern={canGovern}
          onSaved={async () => {
            await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          }}
        />
      ) : (
        <div className="agent-profile min-w-0 flex-1 overflow-y-auto scroll-thin divide-y divide-line">
        <div className="px-5 py-4 flex items-start gap-4">
          <div className="relative inline-flex shrink-0">
            <MemberAvatar
              id={member.id}
              name={member.display_name}
              kind="agent"
              size="xl"
              state={st}
              ring="var(--panel)"
              avatarSeed={displayedAvatarSeed}
            />
            {canGovern && editingProfile && (
              <button
                type="button"
                title="Shuffle avatar"
                aria-label="Shuffle avatar"
                disabled={savingAvatar}
                onClick={shuffleAvatarDraft}
                className="absolute -right-1.5 -top-1.5 size-5 rounded-chip bg-card border-[1.5px] border-[var(--avatar-edge)] text-fg-3 hover:text-fg hover:bg-subtle flex items-center justify-center shadow-xs transition-[transform,background-color,color] active:scale-90 disabled:opacity-50 cursor-pointer"
              >
                <Dices className="size-3" />
              </button>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="min-w-0">
              <div title={member.display_name} className="font-display text-title font-bold text-fg truncate">{member.display_name}</div>
              <button
                type="button"
                title={`Copy @${member.display_name}`}
                onClick={() => void navigator.clipboard?.writeText(`@${member.display_name}`).then(() => toast(`Copied @${member.display_name}`, "success"))}
                className="block max-w-full font-mono text-caption text-fg-3 hover:text-fg transition-colors truncate"
              >
                @{member.display_name}
              </button>
            </div>
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              <span className="text-footnote font-medium text-fg-2 inline-flex items-center gap-1.5">
                <StatusDot state={st} size={7} ring="transparent" />{stateText}
              </span>
              <span aria-hidden className="text-fg-4">·</span>
              <span className="text-footnote text-fg-3">{ag.driver_kind === "acp" ? cfg?.provider || "ACP" : "Model API"}</span>
            </div>
            {canGovern && editingProfile && avatarDirty && (
              <div className="mt-2.5 flex items-center gap-1.5 flex-wrap animate-fade-in">
                <Button size="sm" loading={savingAvatar} onClick={() => void saveAvatarDraft()}>
                  Save avatar
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Sparkles />}
                  title="Generate avatar from agent name"
                  disabled={savingAvatar || activeAvatarDraft === member.display_name}
                  onClick={useNameAvatarDraft}
                >
                  Seed
                </Button>
                <Button size="sm" variant="ghost" disabled={savingAvatar} onClick={() => setAvatarDraft(null)}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
        </div>

        {st === "working" && (
          <div className="px-5 py-3 bg-busy-soft/55 border-l-[3px] border-l-busy flex items-center gap-3 animate-fade-in">
            <span className="size-8 rounded-control bg-busy-soft text-busy flex items-center justify-center shrink-0">
              <RefreshCw className="size-4 animate-spin [animation-duration:2.4s]" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-caption text-fg-3">Working in</div>
              {focus?.convID || focus?.taskID ? (
                <button
                  onClick={() => (focus.taskID ? onSelectTarget({ kind: "task", taskID: focus.taskID }) : onOpenConversation?.(focus.convID!))}
                  className="text-callout font-semibold text-fg hover:underline underline-offset-2 truncate block max-w-full"
                >
                  {focus.label}
                </button>
              ) : (
                <div className="text-callout font-semibold text-fg">{focus?.label ?? "Unknown conversation"}</div>
              )}
              {activityLabel(ag.activity) && (
                <button
                  type="button"
                  onClick={() => setTab("activity")}
                  title={ag.activity?.retry_reason || activityLabel(ag.activity) || undefined}
                  className={`mt-0.5 text-caption font-mono truncate block max-w-full text-left hover:underline underline-offset-2 ${activityIsWarning(ag.activity) ? "text-warm" : "text-fg-3"}`}
                >
                  {activityLabel(ag.activity)}
                </button>
              )}
            </div>
            {canGovern && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Square className="size-3 fill-current" />}
                loading={pending === "stop_turn" || stoppingTurn}
                disabled={stoppingTurn}
                onClick={() => void control("stop_turn")}
              >
                {stoppingTurn ? "Stopping…" : "Stop"}
              </Button>
            )}
          </div>
        )}

        {st === "error" && (
          <div className="px-5 py-3 bg-danger-soft/80 border-l-[3px] border-l-danger flex items-start gap-3 animate-fade-in">
            <AlertTriangle className="size-4 text-danger shrink-0 mt-0.5" />
            <div className="min-w-0 text-footnote">
              <div className="font-semibold text-danger font-mono">{ag.last_error_code || "error"}</div>
              {ag.last_error_detail && <div className="mt-1 text-fg-2 break-words leading-relaxed">{ag.last_error_detail}</div>}
              <div className="mt-1.5 text-fg-3">Fix the driver below or restart the agent.</div>
            </div>
          </div>
        )}

        {st === "paused" && (
          <div className="px-5 py-2.5 border-b border-line text-footnote text-fg-3" title={ag.last_error_detail}>
            Quota used up, resumes on its own.
          </div>
        )}

        <Section
          title="Role"
          action={
            canGovern && !editingProfile ? (
              <Button
                variant="ghost"
                size="sm"
                icon={<Pencil />}
                onClick={() => {
                  setNameDraft(member.display_name);
                  setRoleDraft(ag.role_text);
                  setEditingProfile(true);
                }}
              >
                Edit role
              </Button>
            ) : null
          }
        >
          {editingProfile ? (
            <form
              className="space-y-2.5"
              onSubmit={(e) => {
                e.preventDefault();
                const cleanName = nameInput(nameDraft).trim();
                if (!cleanName) return;
                void act.run(async () => {
                  await api.updateAgentProfile(spaceSlug, member.id, {
                    display_name: cleanName,
                    role_text: roleDraft.trim(),
                    ...(avatarDirty && activeAvatarDraft ? { avatar_seed: activeAvatarDraft } : {}),
                  });
                  setAvatarDraft(null);
                  setEditingProfile(false);
                  toast(`Updated ${cleanName}`, "success");
                  await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                });
              }}
            >
              <div>
                <label className="block text-caption text-fg-3 mb-1" htmlFor="agent-profile-name">
                  Display name
                </label>
                <input
                  id="agent-profile-name"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(nameInput(e.target.value))}
                  maxLength={32}
                  required
                  className="w-full h-8 px-2.5 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none focus:border-accent"
                />
              </div>
              <div>
                <label className="block text-caption text-fg-3 mb-1" htmlFor="agent-profile-role">
                  Role instructions
                </label>
                <textarea
                  id="agent-profile-role"
                  rows={4}
                  value={roleDraft}
                  spellCheck={spellCheck}
                  onChange={(e) => setRoleDraft(e.target.value)}
                  placeholder="What this agent owns and how it works…"
                  className="w-full px-2.5 py-2 rounded-control border border-line-strong bg-card text-footnote text-fg outline-none focus:border-accent resize-y"
                />
              </div>
              <div className="flex justify-end gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAvatarDraft(null);
                    setEditingProfile(false);
                  }}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" loading={act.busy} disabled={!nameDraft.trim()}>
                  Save
                </Button>
              </div>
            </form>
          ) : ag.role_text ? (
            <>
              <p className="text-callout text-fg-2 whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
                {showAllRole ? ag.role_text : ag.role_text.split("\n").slice(0, 4).join("\n").slice(0, 180)}
              </p>
              {(ag.role_text.length > 180 || ag.role_text.split("\n").length > 4) && (
                <button type="button" aria-expanded={showAllRole} onClick={() => setShowAllRole(!showAllRole)}
                  className="mt-1 text-footnote font-medium text-accent-text hover:underline underline-offset-2">
                  {showAllRole ? "Show less" : "Show full role"}
                </button>
              )}
            </>
          ) : (
            <p className="text-footnote text-fg-4 italic">No role defined.</p>
          )}
        </Section>

        <Section title="Runtime">
          <div className="grid grid-cols-[98px_minmax(0,1fr)] gap-x-3 [overflow-wrap:anywhere]">
            <KV label="Computer">
              {comp ? (
                <span className="flex items-center gap-2 min-w-0">
                  <Monitor className="size-4 text-fg-3 shrink-0" />
                  <span className="truncate">{comp.name}</span>
                  <span className={`size-1.5 rounded-full shrink-0 ${comp.connection_status === "online" ? "bg-online" : "bg-fg-4"}`} />
                </span>
              ) : (
                <span className="text-fg-3">Unassigned</span>
              )}
            </KV>
            <KV label="Session">1 active session</KV>
            {usage && (
              <KV label="Tokens">
                <span className="font-mono text-footnote text-fg-2 tabular truncate" title={usage.title}>
                  {usage.line}
                </span>
              </KV>
            )}
          </div>
          {canGovern && (
            <div className="mt-1.5">
              {confirmAction === "restart" ? (
                <div className="rounded-control border border-line-strong bg-subtle/60 px-3 py-2.5 space-y-2 animate-fade-in">
                  <div className="text-footnote text-fg leading-relaxed">
                    Restart <span className="font-semibold">@{member.display_name}</span>? Its driver process will stop and start again; the current session is preserved.
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" icon={<RefreshCw />} loading={pending === "restart"} onClick={() => void control("restart")}>
                      Confirm restart
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmAction(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : confirmAction === "reset_session" ? (
                <div className="rounded-control border border-warm/40 bg-warm-soft/30 px-3 py-2.5 space-y-2 animate-fade-in">
                  <div className="text-footnote text-fg leading-relaxed">
                    Reset <span className="font-semibold">@{member.display_name}</span>&apos;s runtime session? Conversation context starts fresh; <code className="font-mono">MEMORY.md</code> and workspace files stay intact.
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" icon={<RotateCcw />} loading={pending === "reset_session"} onClick={() => void control("reset_session")}>
                      Confirm reset
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmAction(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : confirmAction === "reset_memory" ? (
                <div className="rounded-control border border-warm/40 bg-warm-soft/30 px-3 py-2.5 space-y-2 animate-fade-in">
                  <div className="text-footnote text-fg leading-relaxed">
                    Reset runtime session and wipe <code className="font-mono">MEMORY.md</code> &amp; <code className="font-mono">notes/</code>? Workspace files stay intact.
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="danger" icon={<Eraser />} loading={pending === "reset_memory"} onClick={() => void control("reset_memory")}>
                      Confirm fresh start
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmAction(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : confirmAction === "retire" ? (
                <div className="rounded-control border border-danger/40 bg-danger-soft/35 px-3 py-2.5 space-y-2 animate-fade-in">
                  <div className="text-footnote text-fg leading-relaxed">
                    Retire <span className="font-semibold">@{member.display_name}</span>? Its sidecar will stop, it will leave all channels, and the name becomes reusable.
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="danger" icon={<Trash2 />} loading={pending === "retire"} onClick={() => void retire()}>
                      Confirm retire
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmAction(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="agent-actions flex flex-wrap items-center gap-1 -mx-2">
                  <Button variant="ghost" size="sm" className="text-fg-2" icon={<RefreshCw />} onClick={() => setConfirmAction("restart")}>
                    Restart
                  </Button>
                  <Button variant="ghost" size="sm" className="text-fg-2" icon={<RotateCcw />} onClick={() => setConfirmAction("reset_session")}>
                    Reset session
                  </Button>
                  <Button variant="ghost" size="sm" className="text-fg-2" icon={<Eraser />} onClick={() => setConfirmAction("reset_memory")}>
                    Fresh start
                  </Button>
                  <Button variant="ghost" size="sm" className="text-danger!" icon={<Trash2 />} onClick={() => setConfirmAction("retire")}>
                    Retire
                  </Button>
                </div>
              )}
            </div>
          )}
        </Section>

        <Section
          title="Driver"
          action={
            canGovern && !editing ? (
              <div className="flex items-center gap-1">
                {otherAgents.length > 0 && (
                  <Button variant="ghost" size="sm" icon={<Copy />} onClick={() => setApplyingDriver(true)}>
                    Apply to…
                  </Button>
                )}
                <Button variant="ghost" size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                  Edit
                </Button>
              </div>
            ) : null
          }
        >
          {editing ? (
            <DriverEditor spaceSlug={spaceSlug} member={member} boot={boot} onDone={() => setEditing(false)} />
          ) : (
            <div className="grid grid-cols-[98px_minmax(0,1fr)] gap-x-3 [overflow-wrap:anywhere]">
              <KV label="Type">{ag.driver_kind === "acp" ? "Coding agent (ACP)" : "Model API"}</KV>
              {ag.driver_kind === "acp" ? (
                <>
                  <KV label="Provider">
                    <span className="font-mono text-footnote">{cfg?.provider || "—"}</span>
                  </KV>
                  {cfg?.command && cfg.command.length > 0 && (
                    <KV label="Command">
                      <span className="font-mono text-footnote break-all">{cfg.command.join(" ")}</span>
                    </KV>
                  )}
                  {cfg?.context_window && (
                    <KV label="Context window">
                      <span className="font-mono text-footnote">{cfg.context_window.toLocaleString()} tokens</span>
                    </KV>
                  )}
                  {cfg?.pi_provider && (
                    <KV label="pi provider">
                      <span className="font-mono text-footnote">{cfg.pi_provider}</span>
                    </KV>
                  )}
                  {cfg?.pi_model && (
                    <KV label="pi model">
                      <span className="font-mono text-footnote">{cfg.pi_model}</span>
                    </KV>
                  )}
                  {cfg?.pi_packages && cfg.pi_packages.length > 0 && (
                    <KV label="pi packages">
                      <span className="font-mono text-footnote break-all">{cfg.pi_packages.join(", ")}</span>
                    </KV>
                  )}
                  {cfg?.agy_model && (
                    <KV label="agy model">
                      <span className="font-mono text-footnote">{cfg.agy_model}</span>
                    </KV>
                  )}
                  {cfg?.agy_effort && (
                    <KV label="agy effort">
                      <span className="font-mono text-footnote">{cfg.agy_effort}</span>
                    </KV>
                  )}
                  {cfg?.codex_model && (
                    <KV label="codex model">
                      <span className="font-mono text-footnote">{cfg.codex_model}</span>
                    </KV>
                  )}
                  {cfg?.codex_effort && (
                    <KV label="codex effort">
                      <span className="font-mono text-footnote">{cfg.codex_effort}</span>
                    </KV>
                  )}
                  {cfg?.claude_model && (
                    <KV label="claude model">
                      <span className="font-mono text-footnote">{cfg.claude_model}</span>
                    </KV>
                  )}
                  {cfg?.claude_effort && (
                    <KV label="claude effort">
                      <span className="font-mono text-footnote">{cfg.claude_effort}</span>
                    </KV>
                  )}
                </>
              ) : (
                <>
                  <KV label="Base URL">
                    <span className="font-mono text-footnote truncate">{cfg?.base_url || "—"}</span>
                  </KV>
                  <KV label="Model">
                    <span className="font-mono text-footnote">{cfg?.model || "—"}</span>
                  </KV>
                  <KV label="API key">{cfg?.api_key_set ? <Badge tone="work">Saved</Badge> : <span className="text-fg-3">Not set</span>}</KV>
                </>
              )}
            </div>
          )}
        </Section>

        <Section title="Permissions">
          <div className="divide-y divide-line">
            {PERMISSIONS.map((p) => {
              const on = perms.has(p.code);
              return (
                <label key={p.code} className={`py-2.5 flex items-center gap-3 ${canGovern ? "cursor-pointer hover:bg-subtle/60" : ""}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block text-callout font-medium text-fg">{p.label}</span>
                    <span className="block text-caption text-fg-3 mt-0.5">{p.hint}</span>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    className="sr-only peer"
                    disabled={!canGovern}
                    checked={on}
                    onChange={() => {
                      const nextOn = !on;
                      const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
                      if (prev) {
                        qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
                          ...prev,
                          members: prev.members.map((item) => {
                            if (item.id !== member.id) return item;
                            const cur = new Set(item.permissions ?? []);
                            if (nextOn) cur.add(p.code);
                            else cur.delete(p.code);
                            return { ...item, permissions: Array.from(cur) };
                          }),
                        });
                      }
                      void act.run(async () => {
                        try {
                          await api.setPermission(spaceSlug, member.id, p.code, nextOn);
                        } catch (err) {
                          if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
                          throw err;
                        }
                        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                      });
                    }}
                  />
                  <span
                    aria-hidden
                    className={`w-9 h-5 rounded-full p-0.5 transition-colors shrink-0 peer-focus-visible:shadow-[var(--ring)] ${on ? "bg-accent" : "bg-line-strong"} ${canGovern ? "" : "opacity-50"}`}
                  >
                    <span className={`block size-4 rounded-full bg-white shadow-sm transition-transform ${on ? "translate-x-4" : ""}`} />
                  </span>
                </label>
              );
            })}
          </div>
        </Section>
        </div>
      )}
      <ApplyDriverDialog
        open={applyingDriver}
        onClose={() => setApplyingDriver(false)}
        spaceSlug={spaceSlug}
        source={{ kind: "agent", member }}
        agents={boot.members}
      />
    </>
  );
}

function HumanDetail({
  boot,
  memberID,
  onClose,
  onSelectTarget,
  onOpenDM,
}: {
  boot: BootstrapData;
  memberID: string;
  onClose: () => void;
  onSelectTarget: (t: DetailTarget) => void;
  onOpenDM?: (memberID: string) => void;
}) {
  const member = boot.members.find((m) => m.id === memberID);
  const retired = !member ? boot.retired_members?.find((m) => m.id === memberID) : undefined;
  if (!member) {
    if (!retired) return <DetailSkeleton />;
    return (
      <>
        <PaneHeader onClose={onClose}>
          <span className="font-semibold text-fg">Person</span>
        </PaneHeader>
        <div className="flex-1 overflow-y-auto scroll-thin divide-y divide-line">
          <div className="px-5 py-5 flex items-center gap-3.5">
            <MemberAvatar id={retired.id} name={retired.display_name} kind="human" size="xl" retired />
            <div className="min-w-0 flex-1">
              <div className="font-display text-headline font-semibold text-fg-2 truncate">{retired.display_name}</div>
              <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                <Badge tone="neutral">Retired</Badge>
              </div>
            </div>
          </div>
          {retired.retired_at && (
            <Section title="Profile">
              <div className="grid grid-cols-[96px_1fr] gap-x-3">
                <KV label="Retired">
                  <span className="tabular text-fg-2" title={formatTimestamp(retired.retired_at)}>
                    {formatDay(retired.retired_at)}
                  </span>
                </KV>
              </div>
            </Section>
          )}
        </div>
      </>
    );
  }
  const isSelf = member.id === boot.current_member.id;
  const computers = boot.computers.filter((c) => c.owner_member_id === member.id);
  const openTasks = boot.tasks.filter((t) => t.assignee_member_id === member.id && t.status !== "done" && t.status !== "closed");

  return (
    <>
      <PaneHeader
        onClose={onClose}
        actions={
          !isSelf && onOpenDM ? (
            <IconButton label="Message" onClick={() => onOpenDM(member.id)}>
              <MessageSquare />
            </IconButton>
          ) : undefined
        }
      >
        <span className="font-semibold text-fg">Person</span>
      </PaneHeader>
      <div className="flex-1 overflow-y-auto scroll-thin divide-y divide-line">
        <div className="px-5 py-5 flex items-center gap-3.5">
          <MemberAvatar id={member.id} name={member.display_name} kind="human" size="xl" />
          <div className="min-w-0 flex-1">
            <div className="font-display text-headline font-semibold text-fg truncate">{member.display_name}</div>
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              <Badge className="capitalize">{member.access_level}</Badge>
              {isSelf && <Badge tone="accent">You</Badge>}
            </div>
          </div>
        </div>

        <Section title="Profile">
          <div className="grid grid-cols-[96px_1fr] gap-x-3">
            <KV label="Handle">
              <span className="font-mono text-footnote">@{member.display_name}</span>
            </KV>
            <KV label="Access">
              <span className="capitalize">{member.access_level}</span>
            </KV>
            {member.created_at && (
              <KV label="Joined">
                <span className="tabular text-fg-2">{formatDay(member.created_at)}</span>
              </KV>
            )}
          </div>
        </Section>

        {computers.length > 0 && (
          <Section title="Computers">
            <div className="space-y-1.5">
              {computers.map((c) => (
                <div key={c.id} className="h-9 px-2.5 rounded-container bg-subtle/60 flex items-center gap-2 text-callout">
                  <Monitor className="size-4 text-fg-3 shrink-0" />
                  <span className="min-w-0 truncate flex-1 text-fg">{c.name}</span>
                  <span className={`size-1.5 rounded-full shrink-0 ${c.connection_status === "online" ? "bg-online" : "bg-fg-4"}`} />
                </div>
              ))}
            </div>
          </Section>
        )}

        {openTasks.length > 0 && (
          <Section title="Assigned tasks">
            <div className="rounded-container border border-line bg-card divide-y divide-line overflow-hidden">
              {openTasks.map((tk) => (
                <button
                  key={tk.id}
                  onClick={() => onSelectTarget({ kind: "task", taskID: tk.id })}
                  className="w-full h-10 px-3 hover:bg-subtle flex items-center gap-2.5 text-left transition-colors"
                >
                  <TaskStatusIcon status={tk.status} />
                  <span className="font-mono text-footnote text-fg-3 shrink-0">#{tk.number}</span>
                  <span className="text-callout font-medium text-fg min-w-0 truncate flex-1">{tk.title}</span>
                </button>
              ))}
            </div>
          </Section>
        )}
      </div>
    </>
  );
}
