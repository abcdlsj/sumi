import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { DesktopServerTrigger } from "./DesktopServer";
import {
  Archive,
  ArchiveRestore,
  AtSign,
  Bookmark,
  Bot,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Hash,
  Inbox,
  Info,
  Layers,
  Lock,
  LogOut,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import { accentForeground, accentSwatch, SPACE_ACCENTS, type SpaceAccent } from "../accent";
import { templateDriverSummary, useAgentTemplates, type AgentTemplate } from "../agentTemplates";
import { activityLabel, api, formatClock, formatDay, formatShortTime, formatTimestamp, type BootstrapData, type Computer, type Conversation, type InboxItem, type Member, type RuntimeState, type Task, type TaskStatus } from "../api";
import { isMacPlatform, useFontFamily, useFontSize, useLongMessagesPref, useSendKey, useSpellCheck, useSpellCheckAttr, type FontFamilyPref, type FontSizePref } from "../preferences";
import { getDesktopBridge, openDesktopURL, type DesktopUpdateStatus } from "../shell";
import type { ThemePref } from "../theme";
import { AgentTemplateDialog } from "./AgentForm";
import { ApplyDriverDialog } from "./AgentPresets";
import type { DetailTarget } from "./DetailPane";
import { agentStatusText, MemberAvatar, StatusDot } from "./Avatar";
import { RaftImportModal } from "./RaftImportModal";
import { ThisComputerBanner } from "./Setup";
import { InboxSkeleton, RowListSkeleton } from "./Skeletons";
import { Badge, Button, EmptyState, ErrorState, Field, HeaderTabs, IconButton, Modal, Segmented, Select, TaskStatusIcon, taskStatusLabel, TextArea, useAction, useToast, type SelectOption } from "./ui";

export type InboxFilter = "needs_me" | "unread" | "all";
export type TaskFilter = "active" | "mine" | "done" | "closed";
export type AdminTab = "agents" | "computers" | "people" | "settings";

const REASON: Record<string, { label: string; icon: ReactNode }> = {
  dm: { label: "Direct message", icon: <MessageSquare /> },
  mention: { label: "Mentioned you", icon: <AtSign /> },
  task: { label: "Task", icon: <CircleDot /> },
  artifact: { label: "Artifact", icon: <FileText /> },
  thread: { label: "Thread reply", icon: <MessageSquare /> },
  following: { label: "Following", icon: <MessageSquare /> },
  channel: { label: "Channel", icon: <Hash /> },
  channel_all: { label: "Channel", icon: <Hash /> },
};

export function ViewHeader({ title, icon, children, actions }: { title: string; icon?: ReactNode; children?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="border-b border-line shrink-0 bg-panel titlebar-drag grid grid-cols-[minmax(0,1fr)_auto] @[768px]/view:flex @[768px]/view:items-center @[768px]/view:h-[52px] @[768px]/view:px-6 @[768px]/view:gap-4">
      <h1 className="h-12 @[768px]/view:h-auto pl-4 @[768px]/view:pl-0 pr-2 @[768px]/view:pr-0 flex items-center gap-2 text-subhead font-semibold text-fg min-w-0 [&>svg]:size-4 [&>svg]:text-fg-3 [&>svg]:shrink-0 @[768px]/view:order-1">
        {icon}
        <span className="truncate" title={title}>{title}</span>
      </h1>
      {actions && (
        <div className="h-12 @[768px]/view:h-auto pr-4 @[768px]/view:pr-0 flex items-center justify-end gap-2 shrink-0 @[768px]/view:order-4">{actions}</div>
      )}
      {children && (
        <div className="col-span-2 @[768px]/view:col-span-1 h-10 @[768px]/view:h-full px-1.5 @[768px]/view:px-0 border-t border-line/60 @[768px]/view:border-t-0 flex items-center @[768px]/view:gap-4 @[768px]/view:min-w-0 overflow-x-auto no-scrollbar @[768px]/view:order-2 @max-[360px]/view:[&_[role=tab]]:px-1">
          <span className="hidden @[768px]/view:inline-block w-px h-4 bg-line shrink-0" />
          {children}
        </div>
      )}
      <span className="hidden @[768px]/view:block @[768px]/view:flex-1 @[768px]/view:order-3" />
    </header>
  );
}

export function InboxView({
  spaceSlug,
  filter,
  onFilter,
  onOpenConversation,
  onOpenDetail,
}: {
  spaceSlug: string;
  filter: InboxFilter;
  onFilter: (f: InboxFilter) => void;
  onOpenConversation: (convID: string) => void;
  onOpenDetail: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { run } = useAction();
  const clearAllAct = useAction();
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const inboxQ = useQuery({
    queryKey: ["inbox", spaceSlug, filter],
    queryFn: () => api.listInbox(spaceSlug, filter).then((r) => r.items),
    placeholderData: keepPreviousData,
  });

  // Keep the sidebar Inbox badge in sync with fresh server needs_me results.
  useEffect(() => {
    if (filter !== "needs_me" || !inboxQ.isSuccess || inboxQ.isPlaceholderData) return;
    const fresh = inboxQ.data;
    qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) => {
      if (!prev) return prev;
      if (
        prev.inbox.length === fresh.length &&
        prev.inbox.every((it, idx) => it.conversation_id === fresh[idx]?.conversation_id && it.unread_count === fresh[idx]?.unread_count)
      ) {
        return prev;
      }
      return { ...prev, inbox: fresh };
    });
  }, [filter, inboxQ.isSuccess, inboxQ.isPlaceholderData, inboxQ.data, qc, spaceSlug]);

  function dismiss(it: InboxItem, fn: () => Promise<unknown>) {
    setLeaving((s) => new Set(s).add(it.conversation_id));
    void run(fn).then((ok) => {
      if (!ok)
        setLeaving((s) => {
          const n = new Set(s);
          n.delete(it.conversation_id);
          return n;
        });
      void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["me"] });
    });
  }

  function open(it: InboxItem) {
    void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, it.conversation_id] });
    if (it.kind === "task" && it.task_id) onOpenDetail({ kind: "task", taskID: it.task_id });
    else if (it.kind === "artifact" && it.artifact_id) onOpenDetail({ kind: "artifact", artifactID: it.artifact_id });
    else if (it.kind === "thread") onOpenDetail({ kind: "thread", threadConvID: it.conversation_id, rootMessageID: "", parentSlug: it.parent_slug ?? "" });
    else onOpenConversation(it.conversation_id);
  }

  const items = inboxQ.data ?? [];

  async function markAllDone() {
    if (items.length === 0) return;
    const targets = items.map((it) => it.conversation_id);
    setLeaving((prev) => new Set([...prev, ...targets]));
    const ok = await clearAllAct.run(async () => {
      await Promise.all(targets.map((id) => api.markDone(spaceSlug, id)));
    });
    if (!ok) {
      setLeaving((prev) => {
        const next = new Set(prev);
        for (const id of targets) next.delete(id);
        return next;
      });
    } else {
      toast(`Marked ${targets.length} items as done`, "success");
    }
    void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
    void qc.invalidateQueries({ queryKey: ["me"] });
  }

  return (
    <section className="@container/view flex flex-col h-full min-h-0 bg-panel">
      <ViewHeader
        title="Inbox"
        icon={<Inbox />}
        actions={
          filter !== "all" && items.length > 0 ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<CheckCheck />}
              loading={clearAllAct.busy}
              onClick={() => void markAllDone()}
            >
              Mark all done
            </Button>
          ) : undefined
        }
      >
        <HeaderTabs
          value={filter}
          onChange={onFilter}
          options={[
            { value: "needs_me", label: "Needs me" },
            { value: "unread", label: "Unread" },
            { value: "all", label: "All" },
          ]}
        />
      </ViewHeader>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {inboxQ.isLoading ? (
          <InboxSkeleton />
        ) : inboxQ.isError && !inboxQ.data ? (
          <ErrorState
            title="Couldn't load inbox"
            message={inboxQ.error instanceof Error ? inboxQ.error.message : "Check your connection and try again."}
            onRetry={() => void inboxQ.refetch()}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 />}
            title="You're all caught up"
            body={filter === "needs_me" ? "DMs, @mentions, followed threads and Tasks assigned to you land here." : "Nothing unread right now."}
          />
        ) : (
          <div className={`divide-y divide-line border-b border-line transition-opacity duration-100 ${inboxQ.isPlaceholderData ? "opacity-65" : ""}`}>
            {items.map((it) => {
              const gone = leaving.has(it.conversation_id);
              const reason = REASON[it.reason] ?? { label: it.reason, icon: <Hash /> };
              return (
                <div
                  key={it.conversation_id}
                  className={`group px-6 py-3 flex items-center gap-3 hover:bg-subtle/60 transition-[opacity,transform,background-color] duration-150 ${
                    gone ? "opacity-0 translate-x-3 pointer-events-none" : ""
                  } ${it.needs_attention ? "border-l-[3px] border-l-accent pl-[21px]" : ""}`}
                >
                  <span
                    className={`size-8 rounded-control flex items-center justify-center shrink-0 [&>svg]:size-4 ${
                      it.needs_attention ? "bg-warm-soft text-warm" : "bg-subtle text-fg-3"
                    }`}
                  >
                    {reason.icon}
                  </span>
                  <button className="min-w-0 flex-1 text-left" onClick={() => open(it)}>
                    <div className="flex items-center gap-2 text-footnote min-w-0">
                      <span className={`font-semibold shrink-0 whitespace-nowrap ${it.needs_attention ? "text-warm" : "text-fg-2"}`}>{reason.label}</span>
                      <span className="text-fg-4 shrink-0">·</span>
                      <span className="text-fg-2 font-medium min-w-0 truncate" title={it.title}>{it.title}</span>
                      {it.unread_count > 1 && <Badge>{it.unread_count} new</Badge>}
                    </div>
                    <p className="mt-0.5 text-callout text-fg truncate">
                      {it.latest_author_name && <span className="font-semibold">{it.latest_author_name}: </span>}
                      <span className="text-fg-2 font-body">{it.latest_preview}</span>
                    </p>
                  </button>
                  <span className="tabular text-caption text-fg-3 shrink-0 min-w-[48px] text-right" title={formatTimestamp(it.latest_at)}>
                    {formatShortTime(it.latest_at)}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {(it.kind === "thread" || it.kind === "task" || it.kind === "artifact") && it.following && (
                      <Button variant="ghost" size="sm" className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" onClick={() => dismiss(it, () => api.setFollowing(spaceSlug, it.conversation_id, false))}>
                        Unfollow
                      </Button>
                    )}
                    {(it.kind === "public" || it.kind === "private") && it.notify_level !== "mute" && (
                      <Button variant="ghost" size="sm" className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" onClick={() => dismiss(it, () => api.setNotifyLevel(spaceSlug, it.conversation_id, "mute"))}>
                        Mute
                      </Button>
                    )}
                    <Button variant="secondary" size="sm" icon={<CheckCircle2 />} onClick={() => dismiss(it, () => api.markDone(spaceSlug, it.conversation_id))}>
                      Done
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

const STATUS_ORDER: TaskStatus[] = ["in_progress", "in_review", "todo", "done", "closed"];

// Shared wide-pane column template so table header and every TaskRow align pixel-for-pixel.
const TASK_GRID_COLS = "@[768px]/view:grid-cols-[16px_48px_minmax(0,1fr)_148px_156px] @[768px]/view:gap-x-4 @[768px]/view:gap-y-0";

function TaskRow({ t, onOpen }: { t: Task; onOpen: () => void }) {
  const unread = t.unread_count ?? 0;
  return (
    <button
      onClick={onOpen}
      className={`w-full px-4 @[768px]/view:px-6 py-2.5 @[768px]/view:py-2 @[768px]/view:min-h-11 hover:bg-subtle/60 grid grid-cols-[16px_auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5 ${TASK_GRID_COLS} text-left transition-colors`}
    >
      <span className="col-start-1 row-start-1 inline-flex items-center justify-center">
        <TaskStatusIcon status={t.status} />
      </span>
      <span className="col-start-2 row-start-2 @[768px]/view:row-start-1 font-mono tabular text-caption text-fg-3 shrink-0">
        #{t.number}
      </span>
      <span className="col-start-2 col-span-3 row-start-1 @[768px]/view:col-start-3 @[768px]/view:col-span-1 min-w-0 flex items-center gap-2">
        <span className={`text-callout min-w-0 grow @[768px]/view:grow-0 truncate ${unread > 0 ? "font-semibold text-fg" : "font-medium text-fg"}`} title={t.title}>{t.title}</span>
        {unread > 0 && (
          <Badge tone="accent" aria-label={`${unread} unread messages`} className="shrink-0">
            {unread} new
          </Badge>
        )}
        {t.message_count > 0 && (
          <span className="inline-flex items-center gap-1 text-caption text-fg-3 shrink-0">
            <MessageSquare className="size-3.5" />
            <span className="tabular">{t.message_count}</span>
          </span>
        )}
      </span>
      <span className="col-start-3 row-start-2 @[768px]/view:col-start-4 @[768px]/view:row-start-1 text-caption @[768px]/view:text-footnote text-fg-3 truncate min-w-0" title={t.channel_slug ? `#${t.channel_slug}` : "DM"}>
        {t.channel_slug ? `#${t.channel_slug}` : "DM"}
      </span>
      <span className="col-start-4 row-start-2 @[768px]/view:col-start-5 @[768px]/view:row-start-1 flex items-center justify-end @[768px]/view:justify-start gap-1.5 @[768px]/view:gap-2 text-caption @[768px]/view:text-footnote text-fg-2 min-w-0 max-w-[min(140px,34cqw)] @[768px]/view:max-w-none">
        {t.assignee_member_id ? (
          <>
            <MemberAvatar id={t.assignee_member_id} name={t.assignee_display_name ?? "?"} kind={t.assignee_kind ?? "human"} size="xs" />
            <span className="truncate" title={t.assignee_display_name}>{t.assignee_display_name}</span>
          </>
        ) : (
          <span className="truncate text-fg-4">Unassigned</span>
        )}
      </span>
    </button>
  );
}

function NewTaskModal({
  spaceSlug,
  boot,
  onClose,
  onCreated,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  onClose: () => void;
  onCreated: (task: Task) => void;
}) {
  const channels = boot.conversations.filter((c) => (c.kind === "public" || c.kind === "private") && !c.archived_at);
  const [channelID, setChannelID] = useState(channels[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assigneeID, setAssigneeID] = useState("");
  const act = useAction();

  const membersQ = useQuery({
    queryKey: ["conv-members", spaceSlug, channelID],
    queryFn: () => api.listConversationMembers(spaceSlug, channelID).then((r) => r.members),
    enabled: Boolean(channelID),
  });
  const channelMembers = membersQ.data ?? boot.members.filter((m) => m.kind === "human");

  const channelOptions: SelectOption<string>[] = channels.map((c) => ({
    value: c.id,
    label: `#${c.slug ?? "channel"}`,
    description: c.topic || undefined,
    icon: (
      <span className="size-5 flex items-center justify-center text-fg-3">
        {c.kind === "private" ? <Lock className="size-3.5" /> : <Hash className="size-3.5" />}
      </span>
    ),
  }));

  const assigneeOptions: SelectOption<string>[] = [
    { value: "", label: "Unassigned" },
    ...channelMembers.map((m) => ({
      value: m.id,
      label: m.display_name,
      description: m.kind === "agent" ? m.agent?.role_text || undefined : undefined,
      icon: <MemberAvatar id={m.id} name={m.display_name} kind={m.kind} size="xs" state={m.agent?.runtime_state} />,
    })),
  ];

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!channelID || !title.trim()) return;
    let created: Task | null = null;
    const ok = await act.run(async () => {
      const res = await api.createTask(spaceSlug, {
        channel_id: channelID,
        title: title.trim(),
        description: description.trim() || undefined,
        assignee_member_id: assigneeID || undefined,
      });
      created = res.task;
    });
    if (ok && created) onCreated(created);
  }

  return (
    <Modal open label="New task" title="New task" description="Track work inside a channel and optionally assign a member." onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="px-6 pb-6 pt-4 space-y-4">
        <Field label="Title" autoFocus placeholder="e.g. Ship workspace file viewer" value={title} onChange={(e) => setTitle(e.target.value)} />
        <Select
          label="Channel"
          searchable
          searchPlaceholder="Filter channels…"
          value={channelID}
          options={channelOptions}
          onChange={(next) => {
            setChannelID(next);
            setAssigneeID("");
          }}
          placeholder="Select a channel"
        />
        <Select
          label="Assignee"
          optional
          searchable
          searchPlaceholder="Search channel members…"
          value={assigneeID}
          options={assigneeOptions}
          onChange={setAssigneeID}
          placeholder="Unassigned"
        />
        <TextArea label="Description" optional rows={3} placeholder="Context, acceptance criteria, or links…" value={description} onChange={(e) => setDescription(e.target.value)} />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={act.busy} disabled={!channelID || !title.trim()}>
            Create task
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function TasksView({
  spaceSlug,
  boot,
  filter,
  onFilter,
  onOpenDetail,
}: {
  spaceSlug: string;
  boot: BootstrapData;
  filter: TaskFilter;
  onFilter: (f: TaskFilter) => void;
  onOpenDetail: (t: DetailTarget) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const markAllReadAct = useAction();
  const spellCheck = useSpellCheckAttr();
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState("");
  const [channelFilter, setChannelFilter] = useState("");
  const statusQuery = filter === "done" ? "done" : filter === "closed" ? "closed" : "active";
  const tasksQ = useQuery({
    queryKey: ["tasks", spaceSlug, filter],
    queryFn: () => api.listTasks(spaceSlug, statusQuery, filter === "mine" ? "mine" : "").then((r) => r.tasks),
    placeholderData: keepPreviousData,
  });
  const allTasks = tasksQ.data ?? [];
  const query = q.trim().toLowerCase();
  const tasks = allTasks.filter((t) => {
    if (channelFilter && t.channel_id !== channelFilter) return false;
    if (!query) return true;
    return (
      t.title.toLowerCase().includes(query) ||
      `#${t.number}`.includes(query) ||
      (t.channel_slug ?? "").toLowerCase().includes(query) ||
      (t.assignee_display_name ?? "").toLowerCase().includes(query)
    );
  });
  const groups = STATUS_ORDER.map((s) => ({ status: s, tasks: tasks.filter((t) => t.status === s) })).filter((g) => g.tasks.length > 0);
  const activeChannels = boot.conversations.filter((c) => (c.kind === "public" || c.kind === "private") && !c.archived_at);
  const hasChannel = activeChannels.length > 0;
  const hasUnreadTasks = boot.inbox.some((it) => it.kind === "task") || allTasks.some((t) => (t.unread_count ?? 0) > 0);

  async function markAllTasksRead() {
    let marked = 0;
    const ok = await markAllReadAct.run(async () => {
      const res = await api.markAllTasksRead(spaceSlug);
      marked = res.marked;
    });
    if (ok) {
      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) =>
        prev ? { ...prev, inbox: prev.inbox.filter((it) => it.kind !== "task") } : prev,
      );
      toast(marked > 0 ? `Marked ${marked} ${marked === 1 ? "task" : "tasks"} as read` : "All tasks are already read", "success");
      void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      void qc.invalidateQueries({ queryKey: ["me"] });
    }
  }

  const channelFilterOptions: SelectOption<string>[] = [
    { value: "", label: "All channels" },
    ...activeChannels.map((c) => ({
      value: c.id,
      label: `#${c.slug ?? "channel"}`,
      icon: c.kind === "private" ? <Lock className="size-3.5 text-fg-3" /> : <Hash className="size-3.5 text-fg-3" />,
    })),
  ];

  return (
    <section className="@container/view flex flex-col h-full min-h-0 bg-panel">
      <ViewHeader
        title="Tasks"
        icon={<CheckCircle2 />}
        actions={
          hasUnreadTasks || hasChannel ? (
            <div className="flex items-center gap-2">
              {hasUnreadTasks && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<CheckCheck />}
                  aria-label="Mark all read"
                  title="Mark all read"
                  loading={markAllReadAct.busy}
                  onClick={() => void markAllTasksRead()}
                >
                  <span className="hidden @[400px]/view:inline">Mark all read</span>
                </Button>
              )}
              {hasChannel && (
                <Button size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
                  New task
                </Button>
              )}
            </div>
          ) : undefined
        }
      >
        <HeaderTabs
          value={filter}
          onChange={onFilter}
          options={[
            { value: "active", label: "Active" },
            { value: "mine", label: "Assigned to me" },
            { value: "done", label: "Done" },
            { value: "closed", label: "Closed" },
          ]}
        />
      </ViewHeader>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {allTasks.length > 0 && (
          <div className="px-4 @[768px]/view:px-6 py-2.5 border-b border-line bg-panel flex flex-col @[440px]/view:flex-row @[440px]/view:items-center gap-2 @[440px]/view:gap-2.5">
            <div className="relative min-w-0 @[440px]/view:flex-1 @[440px]/view:max-w-[320px]">
              <Search className="size-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={q}
                spellCheck={spellCheck}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Title, #ID, assignee…"
                aria-label="Filter tasks"
                className="w-full h-8 pl-8 pr-7 rounded-control border border-line-strong bg-card text-footnote outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
              />
              {q && (
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={() => setQ("")}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 size-5 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
            {activeChannels.length > 1 && (
              <Select
                size="sm"
                ariaLabel="Filter by channel"
                value={channelFilter}
                options={channelFilterOptions}
                onChange={setChannelFilter}
                className="w-full @[440px]/view:w-[140px] @[520px]/view:w-[180px]"
              />
            )}
          </div>
        )}
        {tasksQ.isLoading ? (
          <RowListSkeleton />
        ) : tasksQ.isError && !tasksQ.data ? (
          <ErrorState
            title="Couldn't load tasks"
            message={tasksQ.error instanceof Error ? tasksQ.error.message : "Check your connection and try again."}
            onRetry={() => void tasksQ.refetch()}
          />
        ) : groups.length === 0 ? (
          allTasks.length > 0 ? (
            <div className="px-6 py-14 text-center">
              <p className="text-callout text-fg-2 font-medium">No tasks match the current filter</p>
              <div className="mt-3">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setQ("");
                    setChannelFilter("");
                  }}
                >
                  Reset filters
                </Button>
              </div>
            </div>
          ) : (
            <EmptyState
              icon={<CheckCircle2 />}
              title={
                filter === "done"
                  ? "No finished tasks yet"
                  : filter === "closed"
                    ? "No closed tasks"
                    : filter === "mine"
                      ? "Nothing assigned to you"
                      : "No active tasks"
              }
              body="Create a task directly here, or hover any message in a channel to turn it into tracked work."
              action={
                hasChannel ? (
                  <Button size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
                    New task
                  </Button>
                ) : undefined
              }
            />
          )
        ) : (
          <div>
            <div className={`hidden @[768px]/view:grid ${TASK_GRID_COLS} h-8 px-6 bg-subtle/60 border-b border-line items-center text-label font-semibold uppercase tracking-[0.05em] text-fg-3 select-none`}>
              <span aria-hidden />
              <span>ID</span>
              <span>Task</span>
              <span>Channel</span>
              <span>Assignee</span>
            </div>
            {groups.map((g) => (
              <div key={g.status}>
                <div className="h-8 px-4 @[768px]/view:px-6 bg-subtle/85 border-b border-line flex items-center gap-2 text-caption font-semibold text-fg-2">
                  <TaskStatusIcon status={g.status} size={14} />
                  <span>{taskStatusLabel(g.status)}</span>
                  <span className="ml-auto font-mono font-normal text-caption text-fg-4 tabular">{g.tasks.length}</span>
                </div>
                <div className="divide-y divide-line border-b border-line">
                  {g.tasks.map((t) => (
                    <TaskRow key={t.id} t={t} onOpen={() => onOpenDetail({ kind: "task", taskID: t.id })} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {creating && (
        <NewTaskModal
          spaceSlug={spaceSlug}
          boot={boot}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
            void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
            onOpenDetail({ kind: "task", taskID: created.id });
          }}
        />
      )}
    </section>
  );
}

const STATE_WORD: Record<RuntimeState, string> = { idle: "Idle", working: "Working", error: "Error", offline: "Offline", paused: "Paused" };
const STATE_TEXT: Record<RuntimeState, string> = { idle: "text-online", working: "text-busy", error: "text-danger", offline: "text-fg-3", paused: "text-fg-3" };

type AgentStateFilter = "all" | RuntimeState;

function agentDriverPrimary(m: Member): string {
  const ag = m.agent;
  if (!ag) return "—";
  if (ag.driver_kind === "acp") return `ACP · ${ag.driver_config?.provider ?? "?"}`;
  return "Model API";
}

function agentDriverSecondary(m: Member): string {
  const cfg = m.agent?.driver_config;
  if (!cfg) return "";
  if (m.agent?.driver_kind === "builtin") return cfg.model ?? "";
  if (cfg.provider === "pi") {
    return [cfg.pi_provider, cfg.pi_model].filter(Boolean).join(" / ");
  }
  if (cfg.provider === "agy") {
    return [cfg.agy_model, cfg.agy_effort].filter(Boolean).join(" · ");
  }
  if (cfg.provider === "codex") {
    return [cfg.codex_model, cfg.codex_effort].filter(Boolean).join(" · ");
  }
  if (cfg.provider === "claude") {
    return [cfg.claude_model, cfg.claude_effort].filter(Boolean).join(" · ");
  }
  return "";
}

/** Slack/Mattermost-style agent directory table with docked filters, status breakdown, and inline DM/copy actions. */
function AgentList({
  boot,
  selectedID,
  onInspect,
  onOpenDM,
  onCopyAgent,
}: {
  boot: BootstrapData;
  selectedID?: string;
  onInspect: (id: string) => void;
  onOpenDM?: (memberID: string) => void;
  onCopyAgent?: (agent: Member) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [q, setQ] = useState("");
  const spellCheck = useSpellCheckAttr();
  const [stateFilter, setStateFilter] = useState<AgentStateFilter>("all");
  const [group, setGroup] = useState<"none" | "computer">("none");
  const [retryingFailed, setRetryingFailed] = useState(false);
  const allAgents = boot.members.filter((m) => m.kind === "agent");
  const errorAgents = allAgents.filter((m) => m.agent?.runtime_state === "error");
  const counts = {
    all: allAgents.length,
    working: allAgents.filter((m) => m.agent?.runtime_state === "working").length,
    idle: allAgents.filter((m) => m.agent?.runtime_state === "idle").length,
    offline: allAgents.filter((m) => (m.agent?.runtime_state ?? "offline") === "offline").length,
    error: errorAgents.length,
    paused: allAgents.filter((m) => m.agent?.runtime_state === "paused").length,
  };

  async function handleRetryFailed() {
    if (retryingFailed || errorAgents.length === 0) return;
    setRetryingFailed(true);
    try {
      const results = await Promise.allSettled(
        errorAgents.map((m) => api.controlAgent(boot.space.slug, m.id, "restart")),
      );
      const okCount = results.filter((r) => r.status === "fulfilled").length;
      const failCount = results.length - okCount;
      void qc.invalidateQueries({ queryKey: ["bootstrap", boot.space.slug] });
      if (failCount === 0) {
        toast(`Restarted ${okCount} failed ${okCount === 1 ? "agent" : "agents"}`, "success");
      } else if (okCount > 0) {
        toast(`Restarted ${okCount} agents; ${failCount} failed`, "error");
      } else {
        toast("Failed to restart agents", "error");
      }
    } finally {
      setRetryingFailed(false);
    }
  }
  const query = q.trim().toLowerCase();
  const agents = allAgents.filter((m) => {
    const st = m.agent?.runtime_state ?? "offline";
    if (stateFilter !== "all" && st !== stateFilter) return false;
    if (!query) return true;
    const comp = boot.computers.find((c) => c.id === m.agent?.computer_id);
    return (
      m.display_name.toLowerCase().includes(query) ||
      (m.agent?.role_text ?? "").toLowerCase().includes(query) ||
      agentDriverPrimary(m).toLowerCase().includes(query) ||
      agentDriverSecondary(m).toLowerCase().includes(query) ||
      (comp?.name ?? "").toLowerCase().includes(query)
    );
  });

  const groups =
    group === "none"
      ? [{ key: "all", label: "", subtitle: "", online: undefined as boolean | undefined, items: agents }]
      : boot.computers
          .map((c) => ({
            key: c.id,
            label: c.name,
            subtitle: c.hostname,
            online: c.connection_status === "online",
            items: agents.filter((a) => a.agent?.computer_id === c.id),
          }))
          .filter((g) => g.items.length > 0);

  const filterPills: { value: AgentStateFilter; label: string; count: number; dot?: RuntimeState }[] = [
    { value: "all", label: "All", count: counts.all },
    { value: "working", label: "Working", count: counts.working, dot: "working" },
    { value: "idle", label: "Idle", count: counts.idle, dot: "idle" },
    { value: "offline", label: "Offline", count: counts.offline, dot: "offline" },
    ...(counts.paused > 0 || stateFilter === "paused" ? [{ value: "paused" as const, label: "Paused", count: counts.paused, dot: "paused" as const }] : []),
    ...(counts.error > 0 || stateFilter === "error" ? [{ value: "error" as const, label: "Error", count: counts.error, dot: "error" as const }] : []),
  ];

  return (
    <div className="@container flex flex-col">
      <div className="px-6 py-2.5 border-b border-line bg-panel flex items-center gap-2.5 flex-wrap">
        <div className="relative flex-1 min-w-[200px] max-w-[300px]">
          <Search className="size-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={q}
            spellCheck={spellCheck}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search agents by name, role, or model…"
            aria-label="Search agents"
            className="w-full h-8 pl-8 pr-7 rounded-control border border-line-strong bg-card text-footnote outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
          />
          {q && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQ("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 size-5 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <div role="tablist" aria-label="Filter agents by status" className="flex items-center gap-1 flex-wrap">
          {filterPills.map((p) => {
            const active = stateFilter === p.value;
            return (
              <button
                key={p.value}
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={`${p.label} ${p.count}`}
                onClick={() => setStateFilter(p.value)}
                className={`h-7 px-2.5 rounded-chip border text-footnote inline-flex items-center gap-1.5 transition-colors ${
                  active
                    ? "border-line-strong bg-subtle text-fg font-semibold"
                    : "border-transparent text-fg-3 hover:bg-subtle/70 hover:text-fg"
                }`}
              >
                {p.dot && <StatusDot state={p.dot} size={6} ring="transparent" />}
                <span>{p.label}</span>
                <span className={`tabular font-mono text-caption ${active ? "text-fg-2" : "text-fg-4"}`}>{p.count}</span>
              </button>
            );
          })}
        </div>
        <span className="flex-1" />
        {errorAgents.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw />}
            loading={retryingFailed}
            onClick={() => void handleRetryFailed()}
          >
            Retry failed ({errorAgents.length})
          </Button>
        )}
        <Segmented
          value={group}
          onChange={setGroup}
          options={[
            { value: "none", label: "List" },
            { value: "computer", label: <><Monitor />By computer</> },
          ]}
        />
      </div>

      {agents.length === 0 ? (
        <div className="px-6 py-14 text-center">
          <p className="text-callout text-fg-2 font-medium">No agents match this filter</p>
          <p className="mt-1 text-footnote text-fg-3">
            {q ? `No matches for “${q}”.` : `No agents are currently ${STATE_WORD[stateFilter === "all" ? "idle" : stateFilter].toLowerCase()}.`}
          </p>
          {(q || stateFilter !== "all") && (
            <div className="mt-3">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setQ("");
                  setStateFilter("all");
                }}
              >
                Reset filters
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div>
          <div className="hidden @[640px]:flex h-8 px-6 bg-subtle/60 border-b border-line items-center gap-3 text-label font-semibold uppercase tracking-[0.05em] text-fg-3 select-none">
            <span className="flex-1 min-w-0">Agent</span>
            <span className="w-[100px] shrink-0">Status</span>
            <span className="w-[144px] shrink-0">Driver</span>
            <span className="w-[144px] shrink-0">Computer</span>
            <span className="w-[84px] shrink-0 text-right">Actions</span>
          </div>
          {groups.map((g) => (
            <div key={g.key}>
              {g.label && (
                <div className="h-8 px-6 bg-subtle/85 border-b border-line flex items-center gap-2 text-caption font-semibold text-fg-2 min-w-0">
                  <span className={`size-2 rounded-full shrink-0 ${g.online ? "bg-online" : "bg-fg-4"}`} />
                  <span className="shrink-0 whitespace-nowrap">{g.label}</span>
                  {g.subtitle && <span className="font-mono font-normal text-caption text-fg-4 min-w-0 truncate" title={g.subtitle}>{g.subtitle}</span>}
                  <span className="ml-auto font-mono font-normal text-caption text-fg-4 tabular shrink-0">{g.items.length}</span>
                </div>
              )}
              <div className="divide-y divide-line border-b border-line">
                {g.items.map((m) => {
                  const ag = m.agent;
                  const st = ag?.runtime_state ?? "offline";
                  const comp = boot.computers.find((c) => c.id === ag?.computer_id);
                  const driverPrimary = agentDriverPrimary(m);
                  const driverSecondary = agentDriverSecondary(m);
                  const selected = m.id === selectedID;
                  return (
                    <div
                      key={m.id}
                      className={`relative group w-full flex items-center transition-colors ${
                        selected ? "bg-accent-soft/55" : "hover:bg-subtle/60"
                      }`}
                    >
                      {selected && <span aria-hidden className="absolute left-0 inset-y-0 w-[3px] bg-accent" />}
                      <button
                        type="button"
                        onClick={() => onInspect(m.id)}
                        aria-current={selected || undefined}
                        className="min-w-0 flex-1 pl-4 pr-4 @[640px]:pl-6 @[640px]:pr-2 py-3.5 @[640px]:py-3 flex items-center gap-3.5 @[640px]:gap-3 text-left"
                      >
                        <MemberAvatar
                          id={m.id}
                          name={m.display_name}
                          kind="agent"
                          size="md"
                          state={st}
                          ring={selected ? "var(--accent-soft)" : "var(--panel)"}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2 min-w-0">
                            <span className="text-callout font-semibold text-fg min-w-0 truncate" title={m.display_name}>{m.display_name}</span>
                            {st === "working" || st === "error" || st === "paused" ? (
                              <span
                                className={`hidden @[640px]:inline min-w-0 flex-1 text-footnote truncate ${STATE_TEXT[st]}`}
                                title={[agentStatusText(boot, m), st === "working" ? activityLabel(ag?.activity) : ag?.last_error_detail].filter(Boolean).join(" · ")}
                              >
                                {agentStatusText(boot, m)}
                                {st === "working" && activityLabel(ag?.activity) && (
                                  <span className="font-mono text-caption opacity-80"> · {activityLabel(ag?.activity)}</span>
                                )}
                              </span>
                            ) : null}
                          </span>
                          {(st === "working" || st === "error" || st === "paused") && (
                            <span
                              className={`@[640px]:hidden block text-footnote truncate mt-0.5 ${STATE_TEXT[st]}`}
                            >
                              {agentStatusText(boot, m)}
                            </span>
                          )}
                          <span className="block text-footnote text-fg-3 truncate mt-0.5" title={ag?.role_text}>
                            {ag?.role_text || "No role defined."}
                          </span>
                          <span className="@[640px]:hidden mt-1 block font-mono text-caption text-fg-4 truncate">
                            {[STATE_WORD[st], driverSecondary || driverPrimary, comp?.name].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                        <span className={`hidden @[640px]:flex items-center gap-1.5 w-[100px] text-footnote font-medium shrink-0 ${STATE_TEXT[st]}`}>
                          <StatusDot state={st} size={7} ring="transparent" />
                          {STATE_WORD[st]}
                        </span>
                        <span className="hidden @[640px]:block w-[144px] shrink-0 min-w-0">
                          <span className="block font-mono text-footnote text-fg-2 truncate" title={driverPrimary}>
                            {driverPrimary}
                          </span>
                          {driverSecondary && (
                            <span className="block font-mono text-caption text-fg-4 truncate" title={driverSecondary}>
                              {driverSecondary}
                            </span>
                          )}
                        </span>
                        <span className="hidden @[640px]:flex items-center gap-1.5 w-[144px] text-footnote text-fg-2 shrink-0 min-w-0" title={comp?.hostname}>
                          <span className={`size-1.5 rounded-full shrink-0 ${comp?.connection_status === "online" ? "bg-online" : "bg-fg-4"}`} />
                          <span className="truncate">{comp?.name ?? "No computer"}</span>
                        </span>
                      </button>
                      <div className="hidden @[640px]:flex pr-5 w-[84px] items-center justify-end gap-0.5 shrink-0">
                        {onOpenDM && (
                          <IconButton
                            label={`Message ${m.display_name}`}
                            onClick={() => onOpenDM(m.id)}
                            className={`transition-opacity ${selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`}
                          >
                            <MessageSquare />
                          </IconButton>
                        )}
                        {onCopyAgent && (
                          <IconButton
                            label={`Copy ${m.display_name} to new agent`}
                            onClick={() => onCopyAgent(m)}
                            className={`transition-opacity ${selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`}
                          >
                            <Copy />
                          </IconButton>
                        )}
                        <ChevronRight className="size-4 text-fg-4 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 pointer-events-none" />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AccentPicker({ spaceSlug, value, disabled }: { spaceSlug: string; value: SpaceAccent; disabled: boolean }) {
  const qc = useQueryClient();
  const { busy, run } = useAction();
  return (
    <div role="radiogroup" aria-label="Space accent" className="flex items-center gap-2 flex-wrap">
      {SPACE_ACCENTS.map((a) => {
        const active = a.value === value;
        return (
          <button
            key={a.value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={a.label}
            title={disabled ? "Only owners and admins can change the accent" : a.label}
            disabled={disabled || busy}
            onClick={() =>
              void run(async () => {
                await api.updateSpace(spaceSlug, { accent: a.value });
                await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                await qc.invalidateQueries({ queryKey: ["me"] });
              })
            }
            className={`h-8 px-2.5 rounded-control border inline-flex items-center gap-2 text-footnote transition-colors disabled:opacity-55 disabled:cursor-not-allowed ${
              active
                ? "border-accent bg-accent-soft/60 text-fg font-semibold"
                : "border-line-strong bg-card text-fg-2 hover:bg-subtle hover:text-fg"
            }`}
          >
            <span className="size-3.5 rounded-[4px] shrink-0" style={{ background: a.swatch }} />
            <span>{a.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function ThemeCard({
  value,
  active,
  label,
  caption,
  onSelect,
}: {
  value: ThemePref;
  active: boolean;
  label: string;
  caption: string;
  onSelect: () => void;
}) {
  const preview = (cls: string) => (
    <div className={`${cls} flex-1 min-w-0 h-full flex overflow-hidden`}>
      <div className="w-[29%] h-full border-r flex flex-col gap-1.5 p-1.5" style={{ background: "var(--swatch-nav)", borderColor: "var(--swatch-line)" }}>
        <span className="h-1.5 w-3/4 rounded-[1px]" style={{ background: "var(--swatch-bar)" }} />
        <span className="h-2 w-full rounded-[2px]" style={{ background: "var(--selected)" }} />
        <span className="h-1 w-2/3 rounded-[1px]" style={{ background: "var(--swatch-bar-2)" }} />
      </div>
      <div className="flex-1 h-full p-1.5 flex flex-col gap-1.5" style={{ background: "var(--swatch-canvas)" }}>
        {[0, 1].map((i) => (
          <span key={i} className="flex gap-1.5 items-start">
            <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: i ? "var(--action-fill)" : "var(--swatch-bar)" }} />
            <span className="grid gap-1 flex-1 pt-0.5">
              <span className="h-1 w-1/2 rounded-[1px]" style={{ background: "var(--swatch-bar)" }} />
              <span className="h-1 rounded-[1px]" style={{ background: "var(--swatch-bar-2)" }} />
            </span>
          </span>
        ))}
        <span className="mt-auto h-3 rounded-[3px] border" style={{ borderColor: "var(--swatch-line)" }} />
      </div>
    </div>
  );

  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      aria-label={label}
      onClick={onSelect}
      className={`min-w-0 text-left rounded-container border p-1.5 transition-colors ${
        active
          ? "border-accent shadow-[inset_0_0_0_0.5px_var(--accent)] bg-card"
          : "border-line bg-card hover:border-line-strong"
      }`}
    >
      <div className="h-[66px] rounded-chip border border-line overflow-hidden flex">
        {value === "system" ? (
          <>
            {preview("theme-swatch-light")}
            <span className="w-px bg-line shrink-0" />
            {preview("theme-swatch-dark")}
          </>
        ) : value === "light" ? (
          preview("theme-swatch-light")
        ) : (
          preview("theme-swatch-dark")
        )}
      </div>
      <div className="mt-2 px-0.5 pb-0.5 flex items-center justify-between gap-1">
        <span className="min-w-0">
          <span className={`block text-footnote leading-tight ${active ? "font-medium text-fg" : "text-fg-2"}`}>{label}</span>
          <span className="hidden sm:block text-caption text-fg-3 leading-tight mt-0.5">{caption}</span>
        </span>
        <span
          aria-hidden
          className={`size-4 rounded-full border flex items-center justify-center shrink-0 ${
            active ? "border-accent bg-accent text-accent-fg" : "border-line-strong bg-card"
          }`}
        >
          {active && <Check className="size-2.5 stroke-[3]" />}
        </span>
      </div>
    </button>
  );
}

function SettingsSectionHeading({ title, body }: { title: string; body?: string }) {
  return (
    <div className="mb-3">
      <h2 className="text-title font-bold text-fg tracking-[-0.01em]">{title}</h2>
      {body && <p className="text-footnote text-fg-3 mt-0.5">{body}</p>}
    </div>
  );
}

function ArchivedChannelsSection({
  spaceSlug,
  canGovern,
  onOpenChannel,
}: {
  spaceSlug: string;
  canGovern: boolean;
  onOpenChannel?: (conv: Conversation) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const act = useAction();
  const [busyID, setBusyID] = useState<string | null>(null);
  const [confirmDeleteID, setConfirmDeleteID] = useState<string | null>(null);
  const archivedQ = useQuery({
    queryKey: ["archived-channels", spaceSlug],
    queryFn: () => api.listArchivedChannels(spaceSlug).then((r) => r.conversations),
  });
  const list = archivedQ.data ?? [];

  return (
    <div>
      <SettingsSectionHeading
        title="Archived channels"
        body="Read-only channels. Unarchive a channel to resume messaging and notifications."
      />
      {archivedQ.isLoading ? (
        <div className="rounded-container border border-line bg-subtle/30 px-4 py-5 text-footnote text-fg-3">Loading archived channels…</div>
      ) : list.length === 0 ? (
        <div className="rounded-container border border-line bg-subtle/25 px-4 py-5 flex items-center gap-3 text-footnote text-fg-3">
          <Archive className="size-4 text-fg-4 shrink-0" />
          <span>No archived channels in this space.</span>
        </div>
      ) : (
        <div className="rounded-container border border-line bg-panel divide-y divide-line overflow-hidden">
          {list.map((c) => (
            <div key={c.id} className="px-4 py-3 flex items-center gap-3 hover:bg-subtle/50 transition-colors">
              <span className="size-8 rounded-control bg-subtle border border-line text-fg-3 flex items-center justify-center shrink-0">
                {c.kind === "private" ? <Lock className="size-4" /> : <Hash className="size-4" />}
              </span>
              <button
                type="button"
                onClick={() => onOpenChannel?.(c)}
                className="min-w-0 flex-1 text-left group"
              >
                <div className="text-callout font-semibold text-fg group-hover:underline underline-offset-2 truncate">#{c.slug}</div>
                <div className="text-caption text-fg-3 truncate">
                  {c.kind === "private" ? "Private" : "Public"}
                  {c.archived_at ? ` · Archived ${formatDay(c.archived_at)} ${formatClock(c.archived_at)}` : ""}
                  {c.topic ? ` · ${c.topic}` : ""}
                </div>
              </button>
              <div className="flex items-center gap-1.5 shrink-0">
                {onOpenChannel && (
                  <Button size="sm" variant="ghost" onClick={() => onOpenChannel(c)}>
                    View
                  </Button>
                )}
                {canGovern && (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<ArchiveRestore />}
                      loading={busyID === c.id && act.busy}
                      disabled={act.busy}
                      onClick={() => {
                        setBusyID(c.id);
                        void act
                          .run(async () => {
                            await api.unarchiveChannel(spaceSlug, c.id);
                            toast(`Unarchived #${c.slug}`, "success");
                            await qc.invalidateQueries({ queryKey: ["archived-channels", spaceSlug] });
                            await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                          })
                          .finally(() => setBusyID(null));
                      }}
                    >
                      Unarchive
                    </Button>
                    {c.slug !== "general" &&
                      (confirmDeleteID === c.id ? (
                        <div className="flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="danger"
                            loading={busyID === c.id && act.busy}
                            onClick={() => {
                              setBusyID(c.id);
                              void act
                                .run(async () => {
                                  await api.deleteChannel(spaceSlug, c.id);
                                  setConfirmDeleteID(null);
                                  toast(`Deleted #${c.slug}`, "success");
                                  await qc.invalidateQueries({ queryKey: ["archived-channels", spaceSlug] });
                                  await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                                })
                                .finally(() => setBusyID(null));
                            }}
                          >
                            Confirm
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirmDeleteID(null)}>
                            Cancel
                          </Button>
                        </div>
                      ) : (
                        <IconButton
                          label={`Delete #${c.slug}`}
                          disabled={act.busy}
                          onClick={() => setConfirmDeleteID(c.id)}
                          className="hover:text-danger"
                        >
                          <Trash2 />
                        </IconButton>
                      ))}
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type SettingsSectionID = "general" | "space" | "archived" | "import" | "account" | "about";

const GITHUB_REPO_URL = "https://github.com/abcdlsj/sumi";
const GITHUB_RELEASES_URL = "https://github.com/abcdlsj/sumi/releases";

const SETTINGS_NAV: { id: SettingsSectionID; label: string; icon: ReactNode }[] = [
  { id: "general", label: "General", icon: <SlidersHorizontal /> },
  { id: "space", label: "Space", icon: <Layers /> },
  { id: "archived", label: "Archived channels", icon: <Archive /> },
  { id: "import", label: "Import from", icon: <Download /> },
  { id: "account", label: "Account", icon: <User /> },
  { id: "about", label: "About", icon: <Info /> },
];

function formatVersionLabel(raw?: string): string {
  const clean = (raw ?? "").trim();
  if (!clean) return "";
  return clean.startsWith("v") ? clean : `v${clean}`;
}

function AboutSettingsSection({
  updateStatus,
  onCheckForUpdates,
  onTriggerUpdate,
}: {
  updateStatus?: DesktopUpdateStatus;
  onCheckForUpdates?: () => Promise<DesktopUpdateStatus | null>;
  onTriggerUpdate?: () => void;
}) {
  const toast = useToast();
  const bridge = getDesktopBridge();
  const [checkedUpToDate, setCheckedUpToDate] = useState(false);
  const healthQ = useQuery({
    queryKey: ["health"],
    queryFn: () => api.health(),
    staleTime: 60_000,
    retry: false,
  });

  const desktopVersion = formatVersionLabel(updateStatus?.current);
  const serverVersion = formatVersionLabel(healthQ.data?.app_version);
  const displayVersion = desktopVersion || serverVersion || "dev";
  const latestVersion = formatVersionLabel(updateStatus?.latest);

  const openExternal = (url: string) => {
    if (bridge) {
      void openDesktopURL(bridge, url).catch(() => {
        window.open(url, "_blank", "noopener,noreferrer");
      });
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const state = updateStatus?.state ?? "idle";
  const busy =
    state === "checking" ||
    state === "downloading" ||
    state === "verifying" ||
    state === "installing" ||
    state === "flushing";

  let statusLine = "Automatic updates are available in the macOS desktop app.";
  if (bridge) {
    if (state === "checking") {
      statusLine = "Checking for updates…";
    } else if (state === "downloading") {
      statusLine = `Downloading ${latestVersion || "update"} (${Math.max(0, Math.min(100, Math.round(updateStatus?.progress ?? 0)))}%)…`;
    } else if (state === "verifying" || state === "installing" || state === "flushing") {
      statusLine = state === "flushing" ? "Saving workspace state…" : "Verifying update…";
    } else if (state === "ready_to_restart") {
      statusLine = updateStatus?.local_replaced
        ? "A newer Sumi.app is installed on disk — restart to load it."
        : `${latestVersion || "Update"} is verified and ready to install.`;
    } else if (updateStatus?.available && latestVersion) {
      statusLine = `${latestVersion} is available.`;
    } else if (state === "error" && updateStatus?.error) {
      statusLine = updateStatus.error;
    } else if (checkedUpToDate) {
      statusLine = `You're up to date (${displayVersion}).`;
    } else {
      statusLine = "Checks GitHub Releases automatically with Ed25519 verification.";
    }
  }

  return (
    <div>
      <SettingsSectionHeading title="About" body="Version, updates, and source repository." />
      <div className="rounded-container border border-line bg-card divide-y divide-line">
        <div className="px-4 py-3.5 flex items-center justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-callout font-semibold text-fg">Sumi</span>
              <Badge className="font-mono">{displayVersion}</Badge>
              {desktopVersion && serverVersion && desktopVersion !== serverVersion && (
                <span className="text-caption font-mono text-fg-4">server {serverVersion}</span>
              )}
            </div>
            <div className={`text-footnote mt-0.5 ${state === "error" ? "text-danger" : "text-fg-3"}`}>
              {statusLine}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {bridge && (updateStatus?.available || state === "ready_to_restart") ? (
              <Button
                size="sm"
                variant="primary"
                loading={busy}
                disabled={busy}
                onClick={() => onTriggerUpdate?.()}
              >
                {state === "ready_to_restart"
                  ? updateStatus?.local_replaced
                    ? "Restart to reload"
                    : "Restart to update"
                  : latestVersion
                    ? `Update to ${latestVersion}`
                    : "Update now"}
              </Button>
            ) : bridge && onCheckForUpdates ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<RefreshCw />}
                loading={busy}
                disabled={busy}
                onClick={() => {
                  setCheckedUpToDate(false);
                  void onCheckForUpdates().then((next) => {
                    if (next && !next.available && next.state !== "error") {
                      setCheckedUpToDate(true);
                      toast("Sumi is up to date", "success");
                    }
                  });
                }}
              >
                Check for updates
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                icon={<ExternalLink />}
                onClick={() => openExternal(GITHUB_RELEASES_URL)}
              >
                Releases
              </Button>
            )}
          </div>
        </div>
        <div className="px-4 py-3 flex items-center justify-between gap-4 flex-wrap">
          <div className="text-footnote text-fg-3">Open source under the MIT License</div>
          <div className="flex items-center gap-3 text-footnote">
            <button
              type="button"
              onClick={() => openExternal(GITHUB_REPO_URL)}
              className="inline-flex items-center gap-1.5 text-fg-2 hover:text-fg transition-colors"
            >
              <span>GitHub</span>
              <ExternalLink className="size-3.5 text-fg-4" />
            </button>
            <span className="text-line-strong">·</span>
            <button
              type="button"
              onClick={() => openExternal(GITHUB_RELEASES_URL)}
              className="inline-flex items-center gap-1.5 text-fg-2 hover:text-fg transition-colors"
            >
              <span>Changelog &amp; Releases</span>
              <ExternalLink className="size-3.5 text-fg-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const FONT_FAMILY_LABELS: Record<FontFamilyPref, string> = {
  grotesk: "Grotesk",
  system: "System",
};

const FONT_SIZE_LABELS: Record<FontSizePref, string> = {
  sm: "13px",
  md: "14px",
  lg: "16px",
  xl: "18px",
};

export function AdminPanel({
  boot,
  tab,
  onTab,
  onInspectAgent,
  selectedAgentID,
  onInspectHuman,
  selectedHumanID,
  onOpenDM,
  onNewAgent,
  onCopyAgent,
  onUseTemplate,
  onConnectComputer,
  onOpenArchivedChannel,
  onSpaceDeleted,
  theme,
  onTheme,
  onLogout,
  updateStatus,
  onCheckForUpdates,
  onTriggerUpdate,
}: {
  boot: BootstrapData;
  tab: AdminTab;
  onTab: (t: AdminTab) => void;
  onInspectAgent: (memberID: string) => void;
  selectedAgentID?: string;
  onInspectHuman?: (memberID: string) => void;
  selectedHumanID?: string;
  onOpenDM?: (memberID: string) => void;
  onNewAgent: () => void;
  onCopyAgent?: (agent: Member) => void;
  onUseTemplate?: (template: AgentTemplate) => void;
  onConnectComputer: () => void;
  onOpenArchivedChannel?: (conv: Conversation) => void;
  onSpaceDeleted?: (slug: string) => void;
  theme: ThemePref;
  onTheme: (t: ThemePref) => void;
  onLogout: () => void;
  updateStatus?: DesktopUpdateStatus;
  onCheckForUpdates?: () => Promise<DesktopUpdateStatus | null>;
  onTriggerUpdate?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const spaceAct = useAction();
  const deleteComputerAct = useAction();
  const [deletingComputer, setDeletingComputer] = useState<Computer | null>(null);
  const [editingSpaceName, setEditingSpaceName] = useState(false);
  const [spaceNameDraft, setSpaceNameDraft] = useState(boot.space.name);
  const [confirmDeleteSpace, setConfirmDeleteSpace] = useState(false);
  const [deleteConfirmSlug, setDeleteConfirmSlug] = useState("");
  const humans = boot.members.filter((m) => m.kind === "human");
  const agents = boot.members.filter((m) => m.kind === "agent");
  const onlineComputers = boot.computers.filter((c) => c.connection_status === "online").length;
  const { templates, remove: removeTemplate } = useAgentTemplates();
  const [editingTemplate, setEditingTemplate] = useState<AgentTemplate | null>(null);
  const [applyingTemplate, setApplyingTemplate] = useState<AgentTemplate | null>(null);
  const [peopleQuery, setPeopleQuery] = useState("");
  const [activeSettingsSection, setActiveSettingsSection] = useState<SettingsSectionID>("general");
  const [raftImportOpen, setRaftImportOpen] = useState(false);
  const [sendKey, setSendKey] = useSendKey();
  const [spellCheck, setSpellCheck] = useSpellCheck();
  const [longMessages, setLongMessages] = useLongMessagesPref();
  const [fontFamily, setFontFamily] = useFontFamily();
  const [fontSize, setFontSize] = useFontSize();

  const filteredHumans = humans.filter((m) => {
    const q = peopleQuery.trim().toLowerCase();
    if (!q) return true;
    return m.display_name.toLowerCase().includes(q) || m.access_level.toLowerCase().includes(q);
  });

  const headerActions =
    tab === "agents" ? (
      <Button size="sm" icon={<Plus />} onClick={onNewAgent}>
        New agent
      </Button>
    ) : tab === "computers" ? (
      <Button size="sm" icon={<Plus />} onClick={onConnectComputer}>
        Connect computer
      </Button>
    ) : undefined;

  return (
    <section className="@container/view flex flex-col h-full min-h-0 bg-panel">
      <ViewHeader
        title={boot.space.name}
        icon={
          <span
            aria-hidden
            className="size-5 rounded-chip text-label font-bold inline-flex items-center justify-center shrink-0"
            style={{ background: accentSwatch(boot.space.accent), color: accentForeground(boot.space.accent) }}
          >
            {(boot.space.name[0] ?? "S").toUpperCase()}
          </span>
        }
        actions={headerActions}
      >
        <HeaderTabs
          value={tab}
          onChange={onTab}
          options={[
            {
              value: "agents",
              label: (
                <>
                  <Bot />
                  <span>Agents</span>
                  {agents.length > 0 && <span className="font-mono text-caption text-fg-4 tabular">{agents.length}</span>}
                </>
              ),
            },
            {
              value: "computers",
              label: (
                <>
                  <Monitor />
                  <span>Computers</span>
                  {boot.computers.length > 0 && <span className="font-mono text-caption text-fg-4 tabular">{boot.computers.length}</span>}
                </>
              ),
            },
            {
              value: "people",
              label: (
                <>
                  <Users />
                  <span>People</span>
                  {humans.length > 0 && <span className="font-mono text-caption text-fg-4 tabular">{humans.length}</span>}
                </>
              ),
            },
            { value: "settings", label: "Settings" },
          ]}
        />
      </ViewHeader>

      {tab === "agents" && (
        <div className="flex-1 min-h-0 overflow-y-auto scroll-thin">
          {agents.length === 0 ? (
            <EmptyState
              icon={<Bot />}
              title="No agents yet"
              body="Create a persistent agent with its own role, memory and workspace, then DM it or invite it into channels."
              action={
                <Button icon={<Plus />} onClick={onNewAgent}>
                  Create an agent
                </Button>
              }
            />
          ) : (
            <AgentList
              boot={boot}
              selectedID={selectedAgentID}
              onInspect={onInspectAgent}
              onOpenDM={onOpenDM}
              onCopyAgent={onCopyAgent}
            />
          )}

          {templates.length > 0 && (
            <div className="@container mt-6">
              <div className="px-6 py-2.5 bg-subtle/50 border-y border-line flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Bookmark className="size-3.5 text-fg-3" />
                  <h2 className="text-footnote font-semibold uppercase tracking-[0.05em] text-fg-2">Templates</h2>
                  <span className="font-mono text-caption text-fg-4 tabular">{templates.length}</span>
                </div>
                <span className="text-caption text-fg-3 hidden @[560px]:inline">Saved on this device for creating or updating agents</span>
              </div>
              <div className="divide-y divide-line border-b border-line">
                {templates.map((tpl) => {
                  const comp = tpl.computer_id ? boot.computers.find((c) => c.id === tpl.computer_id) : undefined;
                  return (
                    <div key={tpl.id} className="group px-6 py-2.5 flex items-center gap-3 hover:bg-subtle/60 transition-colors">
                      <span className="size-9 rounded-control bg-subtle border border-line text-fg-3 flex items-center justify-center shrink-0">
                        <Bookmark className="size-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-callout font-semibold text-fg truncate">{tpl.name}</div>
                        <div className="text-footnote text-fg-3 truncate">{tpl.role_text || "No role defined."}</div>
                      </div>
                      <span className="hidden @[640px]:block w-[144px] font-mono text-footnote text-fg-2 truncate shrink-0" title={templateDriverSummary(tpl)}>
                        {templateDriverSummary(tpl)}
                      </span>
                      <span className="hidden @[640px]:flex items-center gap-1.5 w-[144px] text-footnote text-fg-2 shrink-0 min-w-0">
                        {comp ? (
                          <>
                            <span className={`size-1.5 rounded-full shrink-0 ${comp.connection_status === "online" ? "bg-online" : "bg-fg-4"}`} />
                            <span className="truncate">{comp.name}</span>
                          </>
                        ) : (
                          <span className="text-fg-4 truncate">Any computer</span>
                        )}
                      </span>
                      <div className="flex items-center justify-end gap-0.5 shrink-0">
                        {onUseTemplate && (
                          <IconButton label={`New agent from ${tpl.name}`} onClick={() => onUseTemplate(tpl)}>
                            <Plus />
                          </IconButton>
                        )}
                        {agents.length > 0 && (
                          <IconButton label={`Apply driver from ${tpl.name} to agents`} onClick={() => setApplyingTemplate(tpl)}>
                            <Copy />
                          </IconButton>
                        )}
                        <IconButton label={`Edit template ${tpl.name}`} onClick={() => setEditingTemplate(tpl)}>
                          <Pencil />
                        </IconButton>
                        <IconButton label={`Delete template ${tpl.name}`} onClick={() => removeTemplate(tpl.id)} className="hover:text-danger">
                          <Trash2 />
                        </IconButton>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <AgentTemplateDialog
            open={Boolean(editingTemplate)}
            template={editingTemplate}
            computers={boot.computers}
            existingAgents={agents}
            onClose={() => setEditingTemplate(null)}
          />
          <ApplyDriverDialog
            open={Boolean(applyingTemplate)}
            onClose={() => setApplyingTemplate(null)}
            spaceSlug={boot.space.slug}
            source={applyingTemplate ? { kind: "template", template: applyingTemplate } : null}
            agents={agents}
          />
        </div>
      )}

      {tab === "computers" && (
        <div className="flex-1 min-h-0 overflow-y-auto scroll-thin @container">
          <div className="px-6 py-2.5 border-b border-line bg-panel flex items-center justify-between gap-3 flex-wrap text-footnote">
            <span className="text-fg-3">Machines that host this space&apos;s agents and local workspaces.</span>
            {boot.computers.length > 0 && (
              <span className="inline-flex items-center gap-2 text-footnote text-fg-2 tabular shrink-0">
                <span className={`size-2 rounded-full ${onlineComputers > 0 ? "bg-online" : "bg-fg-4"}`} />
                <span className="font-medium">{onlineComputers} online</span>
                <span className="text-fg-4">·</span>
                <span className="text-fg-3">{boot.computers.length} total</span>
              </span>
            )}
          </div>
          <ThisComputerBanner spaceSlug={boot.space.slug} />
          {boot.computers.length === 0 ? (
            <EmptyState
              icon={<Monitor />}
              title="No computers yet"
              body="Open the Sumi desktop app and confirm it, or run one command on any machine."
              action={
                <Button icon={<Plus />} onClick={onConnectComputer}>
                  Connect a computer
                </Button>
              }
            />
          ) : (
            <div>
              <div className="hidden @[700px]:flex h-8 px-6 bg-subtle/60 border-b border-line items-center gap-3 text-label font-semibold uppercase tracking-[0.05em] text-fg-3 select-none">
                <span className="flex-1 min-w-0">Computer</span>
                <span className="w-[180px] shrink-0">Host &amp; OS</span>
                <span className="w-[160px] shrink-0">Coding agents</span>
                <span className="w-[108px] shrink-0">Agents</span>
                <span className="w-[120px] shrink-0 text-right">Status</span>
                <span className="w-16 shrink-0" />
              </div>
              <div className="divide-y divide-line border-b border-line">
                {boot.computers.map((c) => {
                  const hosted = agents.filter((a) => a.agent?.computer_id === c.id);
                  const online = c.connection_status === "online";
                  const isMine = c.owner_member_id === boot.current_member.id;
                  const canManage = isMine || boot.current_member.access_level === "owner" || boot.current_member.access_level === "admin";
                  const ownerLabel = isMine
                    ? "Yours"
                    : `${boot.members.find((m) => m.id === c.owner_member_id)?.display_name ?? "Former member"}'s`;
                  const metricsParts: string[] = [];
                  if (c.daemon_version) metricsParts.push(`v${c.daemon_version.replace(/^v/, "")}`);
                  if (online && c.metrics) {
                    if (typeof c.metrics.load1 === "number" && c.metrics.load1 > 0) {
                      metricsParts.push(`load ${c.metrics.load1.toFixed(1)}`);
                    }
                    if (c.metrics.mem_total_mb) {
                      const totalGB = Math.round(c.metrics.mem_total_mb / 1024);
                      if (c.metrics.mem_used_mb) {
                        const usedGB = Math.round(c.metrics.mem_used_mb / 1024);
                        metricsParts.push(`${usedGB}/${totalGB} GB`);
                      } else {
                        metricsParts.push(`${totalGB} GB RAM`);
                      }
                    }
                    if (typeof c.metrics.disk_free_gb === "number" && c.metrics.disk_free_gb > 0) {
                      metricsParts.push(`${c.metrics.disk_free_gb} GB free`);
                    }
                  }
                  return (
                    <div key={c.id} className="px-6 py-3 flex items-center gap-3 hover:bg-subtle/60 transition-colors">
                      <span className="size-9 rounded-control bg-subtle border border-line text-fg-2 flex items-center justify-center shrink-0">
                        <Monitor className="size-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-callout font-semibold text-fg truncate">{c.name}</div>
                        <div className="text-footnote text-fg-3 truncate">
                          {ownerLabel}
                          <span className="@[700px]:hidden">
                            {" "}
                            · {c.hostname} · {c.os === "macos" ? "macOS" : "Linux"}
                          </span>
                          {metricsParts.length > 0 && (
                            <span className="font-mono text-caption text-fg-4"> · {metricsParts.join(" · ")}</span>
                          )}
                        </div>
                      </div>
                      <div className="hidden @[700px]:block w-[180px] shrink-0 min-w-0">
                        <div className="font-mono text-footnote text-fg-2 truncate" title={c.hostname}>
                          {c.hostname}
                        </div>
                        <div className="text-caption text-fg-4">{c.os === "macos" ? "macOS" : "Linux"}</div>
                      </div>
                      <div className="hidden @[700px]:flex items-center gap-1 flex-wrap w-[160px] shrink-0">
                        {c.acp_providers && c.acp_providers.length > 0 ? (
                          c.acp_providers.map((p) => (
                            <span
                              key={p}
                              className="h-5 px-1.5 rounded-chip bg-subtle border border-line font-mono text-caption text-fg-2 inline-flex items-center"
                            >
                              {p}
                            </span>
                          ))
                        ) : (
                          <span className="text-footnote text-fg-4">—</span>
                        )}
                      </div>
                      <div className="hidden @[700px]:flex items-center gap-1.5 w-[108px] shrink-0">
                        {hosted.length > 0 ? (
                          <>
                            <div className="flex -space-x-1.5">
                              {hosted.slice(0, 4).map((a) => (
                                <button
                                  key={a.id}
                                  type="button"
                                  title={a.display_name}
                                  onClick={() => onInspectAgent(a.id)}
                                  className="rounded-chip ring-2 ring-[var(--panel)] hover:z-10 transition-transform hover:scale-105"
                                >
                                  <MemberAvatar id={a.id} name={a.display_name} kind="agent" size="xs" />
                                </button>
                              ))}
                            </div>
                            <span className="tabular font-mono text-caption text-fg-4">{hosted.length}</span>
                          </>
                        ) : (
                          <span className="text-footnote text-fg-4">None</span>
                        )}
                      </div>
                      <div className="w-[120px] flex justify-end shrink-0">
                        <Badge tone={online ? "online" : "neutral"}>
                          <span className={`size-1.5 rounded-full ${online ? "bg-online" : "bg-fg-4"}`} />
                          {online ? "Online" : c.last_seen_at ? `Seen ${formatDay(c.last_seen_at)} ${formatClock(c.last_seen_at)}` : "Offline"}
                        </Badge>
                      </div>
                      <div className="w-16 flex items-center justify-end gap-0.5 shrink-0">
                        {online && canManage && (
                          <IconButton
                            label={`Upgrade sumi on ${c.name}`}
                            onClick={async () => {
                              try {
                                await api.upgradeComputer(boot.space.slug, c.id);
                                toast(`Sent remote upgrade to ${c.name}`, "success");
                              } catch (err) {
                                toast(err instanceof Error ? err.message : "Upgrade failed", "error");
                              }
                            }}
                          >
                            <RefreshCw />
                          </IconButton>
                        )}
                        {isMine && (
                          <IconButton
                            label={hosted.length > 0 ? `Retire active agents on ${c.name} before deleting` : `Delete ${c.name}`}
                            disabled={hosted.length > 0}
                            onClick={() => setDeletingComputer(c)}
                            className="hover:text-danger"
                          >
                            <Trash2 />
                          </IconButton>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <Modal
            open={Boolean(deletingComputer)}
            onClose={() => {
              if (!deleteComputerAct.busy) setDeletingComputer(null);
            }}
            label="Delete computer"
            title={deletingComputer ? `Delete ${deletingComputer.name}?` : "Delete computer"}
            description={
              deletingComputer
                ? `This removes ${
                    deletingComputer.hostname && deletingComputer.hostname !== deletingComputer.name
                      ? `${deletingComputer.name} (${deletingComputer.hostname})`
                      : deletingComputer.name
                  } and revokes its daemon token.${deletingComputer.connection_status === "online" ? " Its live connection will be closed immediately." : ""} You can pair it again later.`
                : undefined
            }
            width={440}
          >
            <div className="px-4 sm:px-6 pb-5 pt-4 flex items-center justify-end gap-2">
              <Button
                variant="ghost"
                disabled={deleteComputerAct.busy}
                onClick={() => setDeletingComputer(null)}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                icon={<Trash2 />}
                loading={deleteComputerAct.busy}
                onClick={() => {
                  if (!deletingComputer) return;
                  const target = deletingComputer;
                  void deleteComputerAct.run(async () => {
                    await api.deleteComputer(boot.space.slug, target.id);
                    setDeletingComputer(null);
                    toast(`Deleted ${target.name}`, "success");
                    await qc.invalidateQueries({ queryKey: ["bootstrap", boot.space.slug] });
                  });
                }}
              >
                Delete computer
              </Button>
            </div>
          </Modal>
        </div>
      )}

      {tab === "people" && (
        <div className="flex-1 min-h-0 overflow-y-auto scroll-thin @container">
          <div className="px-6 py-2.5 border-b border-line bg-panel flex items-center justify-between gap-3 flex-wrap">
            {humans.length > 1 ? (
              <div className="relative flex-1 min-w-[200px] max-w-[300px]">
                <Search className="size-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={peopleQuery}
                  spellCheck={spellCheck === "off" ? false : undefined}
                  onChange={(e) => setPeopleQuery(e.target.value)}
                  placeholder="Search people…"
                  aria-label="Search people"
                  className="w-full h-8 pl-8 pr-7 rounded-control border border-line-strong bg-card text-footnote outline-none placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)]"
                />
                {peopleQuery && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setPeopleQuery("")}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 size-5 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
            ) : (
              <span className="text-footnote text-fg-3">Humans collaborating in {boot.space.name}.</span>
            )}
            <span className="text-footnote text-fg-3 tabular">
              {humans.length} {humans.length === 1 ? "person" : "people"}
            </span>
          </div>

          <div className="hidden @[560px]:flex h-8 px-6 bg-subtle/60 border-b border-line items-center gap-3 text-label font-semibold uppercase tracking-[0.05em] text-fg-3 select-none">
            <span className="flex-1 min-w-0">Member</span>
            <span className="w-[100px] shrink-0">Access</span>
            <span className="w-[120px] shrink-0">Computers</span>
            <span className="w-[64px] shrink-0" />
          </div>

          {filteredHumans.length === 0 ? (
            <div className="px-6 py-12 text-center text-callout text-fg-3">No people match “{peopleQuery}”.</div>
          ) : (
            <div className="divide-y divide-line border-b border-line">
              {filteredHumans.map((m) => {
                const selected = m.id === selectedHumanID;
                const isSelf = m.id === boot.current_member.id;
                const owned = boot.computers.filter((c) => c.owner_member_id === m.id);
                const ownedOnline = owned.filter((c) => c.connection_status === "online").length;
                return (
                  <div
                    key={m.id}
                    className={`relative group w-full flex items-center transition-colors ${
                      selected ? "bg-accent-soft/55" : "hover:bg-subtle/60"
                    }`}
                  >
                    {selected && <span aria-hidden className="absolute left-0 inset-y-0 w-[3px] bg-accent" />}
                    <button
                      type="button"
                      onClick={() => onInspectHuman?.(m.id)}
                      aria-current={selected || undefined}
                      className="min-w-0 flex-1 pl-6 pr-2 py-2.5 flex items-center gap-3 text-left"
                    >
                      <MemberAvatar id={m.id} name={m.display_name} kind="human" size="md" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="text-callout font-semibold text-fg truncate">{m.display_name}</span>
                          {isSelf && <Badge tone="accent">You</Badge>}
                        </span>
                        <span className="block font-mono text-caption text-fg-4 truncate">@{m.display_name}</span>
                      </span>
                      <span className="hidden @[560px]:flex items-center w-[100px] shrink-0">
                        <Badge className="capitalize">{m.access_level}</Badge>
                      </span>
                      <span className="hidden @[560px]:flex items-center gap-1.5 w-[120px] text-footnote text-fg-3 shrink-0">
                        {owned.length > 0 ? (
                          <>
                            <span className={`size-1.5 rounded-full shrink-0 ${ownedOnline > 0 ? "bg-online" : "bg-fg-4"}`} />
                            <span className="tabular">{owned.length} {owned.length === 1 ? "machine" : "machines"}</span>
                          </>
                        ) : (
                          <span className="text-fg-4">—</span>
                        )}
                      </span>
                    </button>
                    <div className="pr-5 w-[64px] flex items-center justify-end gap-0.5 shrink-0">
                      {!isSelf && onOpenDM && (
                        <IconButton
                          label={`Message ${m.display_name}`}
                          onClick={() => onOpenDM(m.id)}
                          className={`transition-opacity ${selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`}
                        >
                          <MessageSquare />
                        </IconButton>
                      )}
                      <ChevronRight className="size-4 text-fg-4 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 pointer-events-none" />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "settings" && (
        <div className="settings-layout flex-1 min-h-0">
          <div className="settings-columns h-full flex flex-col">
          <nav
            aria-label="Settings sections"
            className="settings-nav flex shrink-0 select-none scroll-thin"
          >
            {SETTINGS_NAV.map((item) => {
              const active = activeSettingsSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setActiveSettingsSection(item.id)}
                  className={`h-8 px-2.5 rounded-control flex items-center gap-2 text-footnote whitespace-nowrap shrink-0 transition-colors ${
                    active ? "bg-subtle text-fg font-semibold" : "text-fg-3 hover:bg-subtle hover:text-fg"
                  }`}
                >
                  <span className={`size-3.5 flex items-center justify-center [&>svg]:size-3.5 ${active ? "text-accent-text" : "text-fg-4"}`}>
                    {item.icon}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div key={activeSettingsSection} className="flex-1 min-w-0 overflow-y-auto scroll-thin">
            <div className="settings-body max-w-[700px] mx-auto px-4 sm:px-7 pt-5 pb-12">
              {activeSettingsSection === "general" && (
              <section>
                <SettingsSectionHeading
                  title="General"
                  body="These preferences apply to this device."
                />

                <div className="divide-y divide-line">
                  <div className="pt-2 pb-4">
                    <h3 className="mb-2 text-subhead text-fg font-semibold">Appearance</h3>
                    <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-2 sm:gap-3">
                      <ThemeCard value="system" active={theme === "system"} label="System" caption="Follow OS" onSelect={() => onTheme("system")} />
                      <ThemeCard value="light" active={theme === "light"} label="Light" caption="Always light" onSelect={() => onTheme("light")} />
                      <ThemeCard value="dark" active={theme === "dark"} label="Dark" caption="Always dark" onSelect={() => onTheme("dark")} />
                    </div>
                  </div>

                  <div className="preference-row">
                    <div className="min-w-0">
                      <div className="text-callout font-medium text-fg">Font family</div>
                      <div className="text-footnote text-fg-3 mt-0.5">
                        Use the app font or your system font.
                      </div>
                    </div>
                    <Segmented
                      ariaLabel="Font family"
                      value={fontFamily}
                      onChange={setFontFamily}
                      options={[
                        { value: "grotesk", label: "Grotesk" },
                        { value: "system", label: "System" },
                      ]}
                    />
                  </div>

                  <div className="pb-4">
                    <div className="preference-row">
                      <div className="min-w-0">
                        <div className="text-callout font-medium text-fg">Text size</div>
                        <div className="text-footnote text-fg-3 mt-0.5">
                          Messages, threads and documents.
                        </div>
                      </div>
                      <Segmented
                        ariaLabel="Text size"
                        value={fontSize}
                        onChange={setFontSize}
                        options={[
                          { value: "sm", label: "Small" },
                          { value: "md", label: "Default" },
                          { value: "lg", label: "Large" },
                          { value: "xl", label: "XL" },
                        ]}
                      />
                    </div>
                    <div aria-label="Message preview" className="mt-0.5 flex items-start gap-3 bg-subtle/70 rounded-container px-3.5 py-3">
                      <MemberAvatar id={boot.current_member.id} name={boot.current_member.display_name} kind={boot.current_member.kind} size="md" />
                      <div className="min-w-0 flex-1">
                        <div className="flex gap-2 items-baseline">
                          <span className="font-bold text-fg truncate">{boot.current_member.display_name}</span>
                          <span className="font-mono text-caption text-fg-3 shrink-0">{FONT_FAMILY_LABELS[fontFamily]} · {FONT_SIZE_LABELS[fontSize]}</span>
                        </div>
                        <p className="md text-[length:var(--msg-font-size)] leading-[var(--msg-line-height)] text-fg">
                          The new <code>README.md</code> is ready for review.
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                <h3 className="mt-3 mb-1 text-subhead text-fg font-semibold">Messages</h3>
                <div className="divide-y divide-line">
                  <div className="preference-row">
                    <div className="min-w-0">
                      <div className="text-callout font-medium text-fg">Long messages</div>
                      <div className="text-footnote text-fg-3 mt-0.5">
                        {longMessages === "expanded"
                          ? "Show the entire message."
                          : "Expand long messages with Show more."}
                      </div>
                    </div>
                    <Segmented
                      ariaLabel="Long messages"
                      value={longMessages}
                      onChange={setLongMessages}
                      options={[
                        { value: "expanded", label: "Expanded" },
                        { value: "collapsed", label: "Collapsed" },
                      ]}
                    />
                  </div>

                  <div className="preference-row">
                    <div className="min-w-0">
                      <div className="text-callout font-medium text-fg">Send message shortcut</div>
                      <div className="text-footnote text-fg-3 mt-0.5">
                        {sendKey === "enter"
                          ? "Press Enter to send, Shift + Enter for a new line."
                          : `Press ${isMacPlatform() ? "⌘ + Enter" : "Ctrl + Enter"} to send, Enter for a new line.`}
                      </div>
                    </div>
                    <Segmented
                      ariaLabel="Send message shortcut"
                      value={sendKey}
                      onChange={setSendKey}
                      options={[
                        { value: "enter", label: "Enter" },
                        { value: "mod_enter", label: isMacPlatform() ? "⌘ + Enter" : "Ctrl + Enter" },
                      ]}
                    />
                  </div>

                  <div className="preference-row">
                    <div className="min-w-0">
                      <div className="text-callout font-medium text-fg">Spell check</div>
                      <div className="text-footnote text-fg-3 mt-0.5">
                        {spellCheck === "on"
                          ? "Underline spelling mistakes as you type."
                          : "No spelling suggestions or underlines."}
                      </div>
                    </div>
                    <Segmented
                      ariaLabel="Spell check"
                      value={spellCheck}
                      onChange={setSpellCheck}
                      options={[
                        { value: "on", label: "On" },
                        { value: "off", label: "Off" },
                      ]}
                    />
                  </div>
                </div>
              </section>
              )}

              {activeSettingsSection === "space" && (
              <section>
                <SettingsSectionHeading
                  title="Space"
                  body="Workspace identity and accent color shared by everyone in this space."
                />
                <div className="divide-y divide-line">
                  <div className="py-3 flex items-center gap-4">
                    <span className="w-20 sm:w-28 shrink-0 text-footnote text-fg-3">Name</span>
                    {editingSpaceName ? (
                      <form
                        className="flex-1 min-w-0 flex items-center gap-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const next = spaceNameDraft.trim();
                          if (!next) return;
                          void spaceAct.run(async () => {
                            await api.updateSpace(boot.space.slug, { name: next });
                            setEditingSpaceName(false);
                            toast("Space renamed", "success");
                            await qc.invalidateQueries({ queryKey: ["bootstrap", boot.space.slug] });
                            await qc.invalidateQueries({ queryKey: ["me"] });
                          });
                        }}
                      >
                        <input
                          autoFocus
                          value={spaceNameDraft}
                          onChange={(e) => setSpaceNameDraft(e.target.value)}
                          onKeyDown={(e) => e.key === "Escape" && setEditingSpaceName(false)}
                          aria-label="Space name"
                          maxLength={64}
                          className="flex-1 h-8 px-2.5 rounded-control border border-accent bg-card text-callout text-fg outline-none shadow-[var(--ring)]"
                        />
                        <Button type="submit" size="sm" loading={spaceAct.busy} disabled={!spaceNameDraft.trim()}>
                          Save
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setEditingSpaceName(false)}>
                          Cancel
                        </Button>
                      </form>
                    ) : (
                      <div className="flex-1 min-w-0 flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-callout font-semibold text-fg min-w-0">
                          <span
                            aria-hidden
                            className="size-5 rounded-chip text-label font-bold inline-flex items-center justify-center shrink-0"
                            style={{ background: accentSwatch(boot.space.accent), color: accentForeground(boot.space.accent) }}
                          >
                            {(boot.space.name[0] ?? "S").toUpperCase()}
                          </span>
                          <span className="truncate">{boot.space.name}</span>
                        </span>
                        {boot.current_member.access_level !== "member" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Pencil />}
                            onClick={() => {
                              setSpaceNameDraft(boot.space.name);
                              setEditingSpaceName(true);
                            }}
                          >
                            Rename
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="py-3 flex items-center gap-4">
                    <span className="w-20 sm:w-28 shrink-0 text-footnote text-fg-3">Address</span>
                    <span className="font-mono text-footnote text-fg">/{boot.space.slug}</span>
                  </div>
                  <div className="py-3 flex items-center gap-4">
                    <span className="w-20 sm:w-28 shrink-0 text-footnote text-fg-3">Your role</span>
                    <Badge className="capitalize">{boot.current_member.access_level}</Badge>
                  </div>
                  <div className="py-3.5 flex items-start gap-4 flex-wrap sm:flex-nowrap">
                    <div className="w-20 sm:w-28 shrink-0 pt-1">
                      <div className="text-footnote text-fg-3">Accent</div>
                      {boot.current_member.access_level === "member" && (
                        <div className="text-caption text-fg-4 mt-0.5">Admins only</div>
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <AccentPicker
                        spaceSlug={boot.space.slug}
                        value={boot.space.accent}
                        disabled={boot.current_member.access_level === "member"}
                      />
                    </div>
                  </div>
                </div>
                {boot.current_member.access_level === "owner" && (
                  <div className="mt-4 rounded-container border border-danger/35 bg-danger-soft/35 px-4 py-3.5">
                    {!confirmDeleteSpace ? (
                      <div className="flex items-center justify-between gap-4 flex-wrap">
                        <div className="min-w-0">
                          <div className="text-callout font-semibold text-fg">Delete this space</div>
                          <div className="text-footnote text-fg-3 mt-0.5">
                            Permanently deletes all channels, messages, tasks, and agents in /{boot.space.slug}.
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="danger"
                          icon={<Trash2 />}
                          onClick={() => {
                            setDeleteConfirmSlug("");
                            setConfirmDeleteSpace(true);
                          }}
                        >
                          Delete space
                        </Button>
                      </div>
                    ) : (
                      <form
                        className="space-y-3"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (deleteConfirmSlug.trim() !== boot.space.slug) return;
                          void spaceAct.run(async () => {
                            await api.deleteSpace(boot.space.slug);
                            setConfirmDeleteSpace(false);
                            toast(`Deleted space /${boot.space.slug}`, "success");
                            onSpaceDeleted?.(boot.space.slug);
                          });
                        }}
                      >
                        <div className="text-footnote text-fg">
                          Type <code className="font-mono font-semibold text-danger">{boot.space.slug}</code> to permanently delete this space and stop all hosted agents in it.
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <input
                            autoFocus
                            value={deleteConfirmSlug}
                            onChange={(e) => setDeleteConfirmSlug(e.target.value)}
                            placeholder={boot.space.slug}
                            aria-label="Confirm space slug"
                            className="h-8 px-2.5 w-52 rounded-control border border-line-strong bg-card font-mono text-footnote text-fg outline-none focus:border-danger"
                          />
                          <Button
                            type="submit"
                            size="sm"
                            variant="danger"
                            icon={<Trash2 />}
                            loading={spaceAct.busy}
                            disabled={deleteConfirmSlug.trim() !== boot.space.slug}
                          >
                            Confirm delete
                          </Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDeleteSpace(false)}>
                            Cancel
                          </Button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
              </section>
              )}

              {activeSettingsSection === "archived" && (
              <section>
                <ArchivedChannelsSection
                  spaceSlug={boot.space.slug}
                  canGovern={boot.current_member.access_level !== "member"}
                  onOpenChannel={onOpenArchivedChannel}
                />
              </section>
              )}

              {activeSettingsSection === "import" && (
              <section>
                <SettingsSectionHeading
                  title="Import from"
                  body="Migrate channels and agents from another workspace into this space."
                />
                {boot.current_member.access_level === "member" ? (
                  <div className="rounded-container border border-line bg-card px-4 py-3 text-footnote text-fg-3">
                    Only space admins and owners can import channels and agents.
                  </div>
                ) : (
                  <div className="rounded-container border border-line bg-card divide-y divide-line">
                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="size-8 rounded-control bg-subtle border border-line text-fg-2 flex items-center justify-center shrink-0">
                          <Download className="size-4" />
                        </span>
                        <div className="min-w-0">
                          <div className="text-callout font-medium text-fg">Raft</div>
                          <div className="text-footnote text-fg-3">
                            Import channels from a Raft export zip and migrate local <code className="font-mono text-caption">~/.raft</code> agent memory &amp; workspaces.
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setRaftImportOpen(true)}
                      >
                        Import…
                      </Button>
                    </div>
                  </div>
                )}
                <RaftImportModal
                  open={raftImportOpen}
                  boot={boot}
                  onClose={() => setRaftImportOpen(false)}
                />
              </section>
              )}

              {activeSettingsSection === "account" && (
              <section>
                <SettingsSectionHeading title="Account" body="Your current session in this space." />
                <div className="rounded-container border border-line bg-card px-4 py-3 flex items-center justify-between gap-4 flex-wrap">
                  <div className="flex items-center gap-3 min-w-0">
                    <MemberAvatar id={boot.current_member.id} name={boot.current_member.display_name} kind="human" size="md" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-callout font-semibold text-fg truncate">{boot.current_member.display_name}</span>
                        <Badge className="capitalize">{boot.current_member.access_level}</Badge>
                      </div>
                      <div className="font-mono text-caption text-fg-4 truncate">@{boot.current_member.display_name}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <DesktopServerTrigger variant="pill" />
                    <Button variant="danger" size="sm" icon={<LogOut />} onClick={onLogout}>
                      Sign out
                    </Button>
                  </div>
                </div>
              </section>
              )}

              {activeSettingsSection === "about" && (
              <section>
                <AboutSettingsSection
                  updateStatus={updateStatus}
                  onCheckForUpdates={onCheckForUpdates}
                  onTriggerUpdate={onTriggerUpdate}
                />
              </section>
              )}
            </div>
          </div>
          </div>
        </div>
      )}
    </section>
  );
}
