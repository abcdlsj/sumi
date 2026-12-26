import type { MessageFocus } from "./useMessagePosition";
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownUp,
  AtSign,
  Bell,
  BellOff,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Hash,
  Home,
  Inbox,
  Keyboard,
  Lock,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  SunMoon,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { activityLabel, api, ownComputers, type AgentCreateProposal, type BootstrapData, type ChannelGroup, type Conversation, type Member, type NotifyLevel, type SearchHit, type Space } from "../api";
import { applyAccent, spaceTileColors } from "../accent";
import { recordAgentActivityCache } from "../activityCache";
import { readAllDrafts, useDraftConvIDs } from "../drafts";
import { isMacPlatform, readLastSpaceView, useChannelSort, useSidebarCollapsed, writeLastSpaceView, type ChannelSortPref, type SavedMainView } from "../preferences";
import { useIsMobile } from "../mobile";
import { useEdgeSwipeBack } from "../mobileGestures";
import { isDesktopShell } from "../shell";
import { nextThemePref, useTheme, type ThemePref } from "../theme";
import { clearStartupHandoff, subscribeStartupHandoff } from "../updateHandoff";
import { type AgentTemplate } from "../agentTemplates";
import type { ArtifactFilter } from "./Artifacts";
const AgentForm = lazy(() => import("./AgentForm").then((m) => ({ default: m.AgentForm })));
const ArtifactDetail = lazy(() => import("./Artifacts").then((m) => ({ default: m.ArtifactDetail })));
const ArtifactsView = lazy(() => import("./Artifacts").then((m) => ({ default: m.ArtifactsView })));
import { agentStatusText, AvatarSeedProvider, MemberAvatar } from "./Avatar";
import { ConversationView } from "./ConversationView";
import { DesktopServerTrigger } from "./DesktopServer";
import { DetailPane, detailFitsView, isCompactDetailTarget, type DetailTarget } from "./DetailPane";
import { MobileHomeView } from "./MobileHome";
import { ConnectComputerModal } from "./Setup";
import { DETAIL_MIN, MAIN_MIN_EXPANDED, THREAD_MIN, ResizeHandle, SIDEBAR_MAX, SIDEBAR_MIN, usePaneWidths } from "./Resize";
import { WorkbenchSkeleton } from "./Skeletons";
import { Button, ErrorBoundary, ErrorState, Menu, MenuItem, Modal, useAction, useToast } from "./ui";
import { UpdatePill, useAutoUpdate } from "./UpdatePill";
import { AdminPanel, InboxView, TasksView, type AdminTab, type InboxFilter, type TaskFilter } from "./Views";
import { ChannelGroupDialog, JumpDialog, NewChannelDialog, NewSpaceDialog, ShortcutsDialog, type JumpItem } from "./WorkbenchDialogs";

type MainView =
  | { kind: "conversation"; convID: string; archivedConv?: Conversation; focus?: MessageFocus }
  | { kind: "inbox" }
  | { kind: "tasks" }
  | { kind: "artifacts" }
  | { kind: "admin"; tab: AdminTab };
type Dialog = null | "channel" | "group" | "space" | "jump" | "shortcuts" | "computer" | "agent";

function readRecentConvs(spaceSlug: string): string[] {
  try {
    const raw = localStorage.getItem(`sumi.recent.${spaceSlug}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 6) : [];
  } catch {
    return [];
  }
}

function readUngroupedCollapsed(spaceSlug: string): boolean {
  try {
    return localStorage.getItem(`sumi.channel_groups.ungrouped_collapsed.${spaceSlug}`) === "1";
  } catch {
    return false;
  }
}

function writeUngroupedCollapsed(spaceSlug: string, collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(`sumi.channel_groups.ungrouped_collapsed.${spaceSlug}`, "1");
    else localStorage.removeItem(`sumi.channel_groups.ungrouped_collapsed.${spaceSlug}`);
  } catch {
    // ignore storage failures
  }
}

function recordRecentConv(spaceSlug: string, convID: string): string[] {
  const prev = readRecentConvs(spaceSlug);
  const next = [convID, ...prev.filter((id) => id !== convID)].slice(0, 6);
  try {
    localStorage.setItem(`sumi.recent.${spaceSlug}`, JSON.stringify(next));
  } catch {
    // ignore storage failures
  }
  return next;
}

function sortChannelsList(list: Conversation[], mode: ChannelSortPref): Conversation[] {
  const copy = list.slice();
  const pinDiff = (a: Conversation, b: Conversation) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
  if (mode === "default") return copy.sort(pinDiff);
  if (mode === "name") {
    return copy.sort((a, b) => pinDiff(a, b) || (a.slug ?? "").localeCompare(b.slug ?? ""));
  }
  return copy.sort((a, b) => {
    const pd = pinDiff(a, b);
    if (pd !== 0) return pd;
    const score = (c: Conversation) => {
      if (c.mention_count > 0) return 3;
      if (c.unread_count > 0 && c.notify_level !== "mute") return 2;
      if (c.notify_level === "mute") return 0;
      return 1;
    };
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : (a.slug ?? "").localeCompare(b.slug ?? "");
  });
}

function firstVisibleChannel(boot: BootstrapData, mode: ChannelSortPref): Conversation | undefined {
  const channels = boot.conversations.filter((c) => (c.kind === "public" || c.kind === "private") && !c.archived_at);
  if (channels.length === 0) return undefined;
  const channelGroups = boot.channel_groups ?? [];
  const channelByID = new Map(channels.map((c) => [c.id, c]));
  const groupedConvIDs = new Set(channelGroups.flatMap((g) => g.conversation_ids));
  const ungrouped = sortChannelsList(
    channels.filter((c) => !groupedConvIDs.has(c.id)),
    mode,
  );
  if (ungrouped.length > 0) return ungrouped[0];
  for (const g of channelGroups) {
    const items = sortChannelsList(
      g.conversation_ids.map((id) => channelByID.get(id)).filter((c): c is Conversation => Boolean(c)),
      mode,
    );
    if (items.length > 0) return items[0];
  }
  return channels[0];
}

const SSE_EVENTS = [
  "message.created",
  "message.updated",
  "message.reaction_changed",
  "conversation.read_updated",
  "task.created",
  "task.updated",
  "artifact.created",
  "artifact.updated",
  "artifact.deleted",
  "artifact.restored",
  "agent.created",
  "agent.updated",
  "agent.retired",
  "agent.state_changed",
  "computer.changed",
  "conversation.created",
  "conversation.updated",
  "conversation.deleted",
  "channel_groups.changed",
  "member.permissions_changed",
  "conversation.members_changed",
  "space.updated",
  "space.deleted",
];

/** Remount (and replay the slide-in) only when the panel shows a different object. */
function detailKey(d: DetailTarget) {
  return d.kind === "task"
    ? `t:${d.taskID}`
    : d.kind === "artifact"
      ? `art:${d.artifactID}`
      : d.kind === "thread"
        ? `th:${d.rootMessageID || d.threadConvID}`
        : d.kind === "agent"
          ? `a:${d.memberID}`
          : d.kind === "human"
            ? `h:${d.memberID}`
            : d.kind === "channel_tasks"
              ? `ct:${d.convID}`
              : d.kind === "channel_artifacts"
                ? `ca:${d.convID}`
                : `m:${d.convID}`;
}

function NavItem({
  active,
  onClick,
  onPointerEnter,
  onPointerDown,
  icon,
  children,
  trailing,
  dim,
  bold,
  title,
}: {
  active: boolean;
  onClick: () => void;
  onPointerEnter?: () => void;
  onPointerDown?: () => void;
  icon: ReactNode;
  children: ReactNode;
  trailing?: ReactNode;
  dim?: boolean;
  bold?: boolean;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      onPointerEnter={onPointerEnter}
      onPointerDown={onPointerDown}
      title={title}
      aria-current={active ? "page" : undefined}
      data-active={active || undefined}
      data-tone={dim ? "muted" : bold ? "unread" : undefined}
      className="side-row"
    >
      <span className="side-row-icon">{icon}</span>
      <span className="side-row-title flex-1">{children}</span>
      {trailing}
    </button>
  );
}

/** The sidebar head names the Space as a button with a chevron, opening Space settings; the rail already shows its tile. */
function SpaceHeaderButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title="Space settings"
      className="titlebar-no-drag min-w-0 max-w-full h-8 pl-2 pr-1.5 -ml-0.5 rounded-control flex items-center gap-1 text-nav-fg-strong hover:bg-nav-hover active:bg-nav-fill-2 transition-colors"
    >
      <span className="truncate text-subhead font-semibold tracking-[-0.01em]">{name}</span>
      <ChevronDown className="size-4 shrink-0 text-nav-fg-3" />
    </button>
  );
}

function Count({ n, tone = "warm" }: { n: number; tone?: "warm" | "muted" }) {
  return (
    <span className={tone === "warm" ? "side-row-count" : "side-row-meta"}>{n > 99 ? "99+" : n}</span>
  );
}

function SectionLabel({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="side-section-head">
      <span className="truncate">{children}</span>
      {action}
    </div>
  );
}

function SectionAdd({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} title={label} aria-label={label} className="size-6 -my-1 rounded-chip text-nav-fg-3 hover:text-nav-fg-strong hover:bg-nav-hover active:bg-nav-press flex items-center justify-center transition-colors">
      <Plus className="size-3.5 stroke-2" />
    </button>
  );
}

function toSavedMainView(v: MainView): SavedMainView | null {
  if (v.kind === "conversation") {
    // Archived channels are not part of bootstrap and are skipped for restore.
    return v.archivedConv ? null : { kind: "conversation", convID: v.convID };
  }
  if (v.kind === "admin") return { kind: "admin", tab: v.tab };
  return { kind: v.kind };
}

export function Workbench({
  spaceSlug,
  spaces = [],
  onSwitchSpace,
  onSpaceCreated,
  onSpaceDeleted,
  initialPeerID,
  onLogout,
}: {
  spaceSlug: string;
  spaces?: Space[];
  onSwitchSpace?: (slug: string) => void;
  onSpaceCreated?: (slug: string) => void;
  onSpaceDeleted?: (slug: string) => void;
  initialPeerID?: string;
  onLogout: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const bootQ = useQuery({
    queryKey: ["bootstrap", spaceSlug],
    queryFn: () => api.bootstrap(spaceSlug),
    refetchOnMount: "always",
  });
  const [theme, setTheme] = useTheme();
  const isMobileViewport = useIsMobile();
  const [mobileTab, setMobileTab] = useState<"home" | "inbox" | "tasks" | "artifacts" | "manage">("home");
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [mobileAdminTab, setMobileAdminTab] = useState<AdminTab>("agents");
  const initialViewRef = useRef<MainView | null>(null);
  if (!initialViewRef.current) {
    initialViewRef.current = (!initialPeerID ? readLastSpaceView(spaceSlug) : null) ?? { kind: "inbox" };
  }
  const [mainView, setMainViewState] = useState<MainView>(initialViewRef.current);
  const [composerFocusNonce, setComposerFocusNonce] = useState(0);
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>("needs_me");
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("active");
  const [artifactFilter, setArtifactFilter] = useState<ArtifactFilter>("all");
  const [expandedArtifactID, setExpandedArtifactID] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [copyAgent, setCopyAgent] = useState<Member | null>(null);
  const [copyTemplate, setCopyTemplate] = useState<AgentTemplate | null>(null);
  const [agentProposal, setAgentProposal] = useState<AgentCreateProposal | null>(null);
  const [editingGroup, setEditingGroup] = useState<ChannelGroup | null>(null);
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState<boolean>(() => readUngroupedCollapsed(spaceSlug));
  const [dragChannelID, setDragChannelID] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [webUpdateAvailable, setWebUpdateAvailable] = useState(false);
  const webHashRef = useRef<string | null>(null);
  const dialogRef = useRef<Dialog>(dialog);
  dialogRef.current = dialog;
  const activeConvIDRef = useRef<string>("");
  activeConvIDRef.current = mainView.kind === "conversation" ? mainView.convID : "";
  const [channelSort, setChannelSort] = useChannelSort();
  const [sidebarCollapsed, setSidebarCollapsed] = useSidebarCollapsed();
  const [detailExpanded, setDetailExpanded] = useState(false);
  const sidebarCollapsedBeforeExpandRef = useRef<boolean | null>(null);
  const [recentConvIDs, setRecentConvIDs] = useState<string[]>(() => readRecentConvs(spaceSlug));
  const [ctxMenu, setCtxMenu] = useState<{ conv: Conversation; x: number; y: number } | null>(null);
  const [agentCtxMenu, setAgentCtxMenu] = useState<{ member: Member; x: number; y: number } | null>(null);
  const dm = useAction();
  const groupAct = useAction();
  const landed = useRef(false);
  const historyRef = useRef<{ stack: MainView[]; index: number }>({ stack: [initialViewRef.current], index: 0 });
  const boot = bootQ.data;
  const panes = usePaneWidths(sidebarCollapsed, detailExpanded);

  useEffect(() => {
    setUngroupedCollapsed(readUngroupedCollapsed(spaceSlug));
  }, [spaceSlug]);

  function toggleUngroupedCollapse() {
    setUngroupedCollapsed((prev) => {
      const next = !prev;
      writeUngroupedCollapsed(spaceSlug, next);
      return next;
    });
  }

  const detailIsCompact = detail ? isCompactDetailTarget(detail) : false;

  useEffect(() => {
    if ((!detail || detailIsCompact) && detailExpanded) {
      setDetailExpanded(false);
      if (sidebarCollapsedBeforeExpandRef.current !== null) {
        setSidebarCollapsed(sidebarCollapsedBeforeExpandRef.current);
        sidebarCollapsedBeforeExpandRef.current = null;
      }
    }
  }, [detail, detailIsCompact, detailExpanded, setSidebarCollapsed]);

  const toggleDetailExpanded = useCallback(() => {
    setDetailExpanded((prev) => {
      const next = !prev;
      if (next) {
        if (!sidebarCollapsed && window.innerWidth < 1600) {
          sidebarCollapsedBeforeExpandRef.current = false;
          setSidebarCollapsed(true);
        } else {
          sidebarCollapsedBeforeExpandRef.current = null;
        }
      } else if (sidebarCollapsedBeforeExpandRef.current !== null) {
        setSidebarCollapsed(sidebarCollapsedBeforeExpandRef.current);
        sidebarCollapsedBeforeExpandRef.current = null;
      }
      return next;
    });
  }, [sidebarCollapsed, setSidebarCollapsed]);
  const draftConvIDs = useDraftConvIDs();
  const handoffAppliedRef = useRef(false);
  const { status: updateStatus, triggerUpdate, checkForUpdates } = useAutoUpdate({
    captureRootState: () => ({
      space_slug: spaceSlug,
      main_view: toSavedMainView(mainView),
      detail,
      drafts: readAllDrafts(),
    }),
    onToast: (msg) => toast(msg, "error"),
  });
  const accent = boot?.space.accent;
  const tiles = useMemo(() => spaceTileColors(spaces, boot?.space), [spaces, boot?.space]);
  useEffect(() => applyAccent(accent), [accent]);
  useEffect(() => setRecentConvIDs(readRecentConvs(spaceSlug)), [spaceSlug]);

  // Apply one-shot desktop update handoff (view + detail panel) once for this space.
  useEffect(() => {
    return subscribeStartupHandoff((h) => {
      if (handoffAppliedRef.current) return;
      if (h.space_slug && h.space_slug !== spaceSlug) return;
      handoffAppliedRef.current = true;
      clearStartupHandoff();
      if (h.main_view) {
        setMainViewState(h.main_view);
      }
      if (h.detail) {
        setDetail(h.detail);
      }
    });
  }, [spaceSlug]);

  const setMainView = useCallback(
    (next: MainView, opts?: { replace?: boolean; persist?: boolean }) => {
      setExpandedArtifactID(null);
      const cur = historyRef.current.stack[historyRef.current.index];
      const prevConvID = cur?.kind === "conversation" ? cur.convID : undefined;
      setDetail((d) => (d && !detailFitsView(d, next, prevConvID) ? null : d));
      setMainViewState(next);
      if (opts?.persist !== false) {
        const saved = toSavedMainView(next);
        if (saved) writeLastSpaceView(spaceSlug, saved);
      }
      if (next.kind === "conversation") {
        setRecentConvIDs(recordRecentConv(spaceSlug, next.convID));
        if (!opts?.replace) {
          setMobileChatOpen(true);
          setComposerFocusNonce((n) => n + 1);
        }
      } else if (next.kind === "inbox") {
        setMobileChatOpen(false);
        setMobileTab("inbox");
      } else if (next.kind === "tasks") {
        setMobileChatOpen(false);
        setMobileTab("tasks");
      } else if (next.kind === "artifacts") {
        setMobileChatOpen(false);
        setMobileTab("artifacts");
      } else if (next.kind === "admin") {
        setMobileChatOpen(false);
        setMobileTab("manage");
        setMobileAdminTab(next.tab);
      }
      const h = historyRef.current;
      if (opts?.replace) {
        h.stack[h.index] = next;
      } else {
        const cur = h.stack[h.index];
        const same =
          cur &&
          cur.kind === next.kind &&
          (cur.kind !== "conversation" || (next.kind === "conversation" && cur.convID === next.convID)) &&
          (cur.kind !== "admin" || (next.kind === "admin" && cur.tab === next.tab));
        if (!same) {
          h.stack = [...h.stack.slice(0, h.index + 1), next.kind === "conversation" ? { ...next, focus: undefined } : next].slice(-30);
          h.index = h.stack.length - 1;
        }
      }
    },
    [spaceSlug],
  );

  const openRelatedDetail = useCallback((next: DetailTarget) => {
    // A first reply may finish after the reader has already left the pending thread.
    const promoted = detail?.kind === "thread" && !detail.threadConvID && next.kind === "thread" &&
      detail.rootMessageID === next.rootMessageID;
    setDetail((prev) => {
      if (promoted && prev !== detail) {
        if (prev?.kind === "task" && prev.returnTo?.rootMessageID === detail.rootMessageID) {
          return { ...prev, returnTo: next };
        }
        return prev;
      }
      if (prev?.kind === "thread" && next.kind === "task") {
        return { ...next, returnTo: { ...prev, focus: undefined } };
      }
      return next;
    });
  }, [detail]);
  const closeDetail = useCallback(() => {
    if (detail?.kind === "task" && detail.returnTo) {
      setDetail(detail.returnTo);
      return;
    }
    setDetail(null);
    if (mainView.kind === "conversation") {
      setComposerFocusNonce((n) => n + 1);
    }
  }, [detail, mainView.kind]);

  const stepHistory = useCallback(
    (delta: -1 | 1) => {
      const h = historyRef.current;
      const nextIdx = h.index + delta;
      if (nextIdx < 0 || nextIdx >= h.stack.length) return;
      h.index = nextIdx;
      const target = h.stack[nextIdx];
      setDetail((prev) => prev && detailFitsView(prev, target) ? prev : null);
      setMainViewState(target);
      const saved = toSavedMainView(target);
      if (saved) writeLastSpaceView(spaceSlug, saved);
    },
    [spaceSlug],
  );

  // Dismiss sidebar context menus on outside click or Escape.
  useEffect(() => {
    if (!ctxMenu && !agentCtxMenu) return;
    const close = () => {
      setCtxMenu(null);
      setAgentCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu, agentCtxMenu]);

  // First landing: open the agent created during onboarding, restore last visited view,
  // or fall back to the first visible channel in sidebar order (or Inbox if no channels exist).
  useEffect(() => {
    if (!boot || landed.current) return;
    landed.current = true;
    if (initialPeerID && boot.members.some((m) => m.id === initialPeerID)) {
      void openOrCreateDM(initialPeerID);
      return;
    }
    const saved = readLastSpaceView(spaceSlug);
    if (saved) {
      if (saved.kind !== "conversation") return;
      if (boot.conversations.some((c) => c.id === saved.convID && !c.archived_at)) return;
    }
    const firstChannel = firstVisibleChannel(boot, channelSort);
    if (firstChannel) {
      setMainView({ kind: "conversation", convID: firstChannel.id }, { replace: true });
    } else if (saved) {
      setMainView({ kind: "inbox" }, { replace: true });
    }
  }, [boot, initialPeerID, spaceSlug, channelSort, setMainView]);

  useEffect(() => {
    let es: EventSource | null = null;
    let dropped = false;
    let stateTimer: number | null = null;
    let msgSyncTimer: number | null = null;
    let msgSyncNeedsBoot = false;
    let reconnectTimer: number | null = null;
    let hiddenAt: number | null = null;
    let lastResumeAt = 0;

    const invalidateAll = () => {
      for (const k of [
        "bootstrap",
        "inbox",
        "tasks",
        "artifacts",
        "artifact",
        "artifact-revisions",
        "messages",
        "task",
        "conv-members",
        "archived-channels",
      ]) {
        void qc.invalidateQueries({ queryKey: [k, spaceSlug] });
      }
      void qc.invalidateQueries({ queryKey: ["me"] });
    };

    const isEditingNow = () => {
      if (dialogRef.current !== null) return true;
      const el = document.activeElement;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        return el.value.trim().length > 0;
      }
      if (el instanceof HTMLElement && el.isContentEditable) {
        return (el.textContent ?? "").trim().length > 0;
      }
      return false;
    };

    const isDevBuild = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);

    const checkWebBundleUpdate = () => {
      if (isDevBuild) return;
      void api
        .health()
        .then((res) => {
          const nextHash = typeof res?.web_hash === "string" ? res.web_hash.trim() : "";
          if (!nextHash) return;
          if (!webHashRef.current) {
            webHashRef.current = nextHash;
            return;
          }
          if (nextHash !== webHashRef.current) {
            if (!isEditingNow()) {
              window.location.reload();
            } else {
              setWebUpdateAvailable(true);
            }
          }
        })
        .catch(() => {});
    };

    if (!isDevBuild && !webHashRef.current) {
      checkWebBundleUpdate();
    }

    const parsePayload = (raw: Event): Record<string, unknown> => {
      try {
        const data = (raw as MessageEvent).data;
        return typeof data === "string" && data ? (JSON.parse(data) as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    };

    const handleEvent = (kind: string) => (raw: Event) => {
      const p = parsePayload(raw);
      const convID = typeof p.conversation_id === "string" ? p.conversation_id : "";
      const taskID = typeof p.task_id === "string" ? p.task_id : "";

      switch (kind) {
        case "agent.state_changed": {
          const memberID = typeof p.member_id === "string" ? p.member_id : "";
          const runtimeState = typeof p.runtime_state === "string" ? p.runtime_state : "";
          if (memberID && runtimeState) {
            let patched = false;
            qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) => {
              if (!prev) return prev;
              if (!prev.members.some((m) => m.id === memberID && m.agent)) return prev;
              patched = true;
              const focusID = typeof p.focus_conversation_id === "string" && p.focus_conversation_id ? p.focus_conversation_id : undefined;
              const errCode = typeof p.error_code === "string" && p.error_code ? p.error_code : undefined;
              const errDetail = typeof p.error_detail === "string" && p.error_detail ? p.error_detail : undefined;
              const resumeAt = typeof p.resume_at === "string" && p.resume_at ? p.resume_at : undefined;
              const runtimeModel = typeof p.runtime_model === "string" && p.runtime_model ? p.runtime_model : undefined;
              const activity = p.activity && typeof p.activity === "object" ? (p.activity as NonNullable<Member["agent"]>["activity"]) : undefined;
              const focusConv = focusID ? prev.conversations.find((c) => c.id === focusID) : undefined;
              const focusLabel = focusConv ? (focusConv.slug ? `#${focusConv.slug}` : focusConv.peer_display_name || undefined) : undefined;
              recordAgentActivityCache(spaceSlug, memberID, {
                steps: activity?.steps,
                focusLabel,
                working: runtimeState === "working",
              });
              return {
                ...prev,
                members: prev.members.map((m) =>
                  m.id === memberID && m.agent
                    ? {
                        ...m,
                        agent: {
                          ...m.agent,
                          runtime_state: runtimeState as NonNullable<Member["agent"]>["runtime_state"],
                          runtime_model: runtimeModel ?? m.agent.runtime_model,
                          focus_conversation_id: focusID,
                          last_error_code: errCode,
                          last_error_detail: errDetail,
                          resume_at: resumeAt,
                          activity,
                        },
                      }
                    : m,
                ),
                conversations: prev.conversations.map((c) =>
                  c.kind === "dm" && c.peer_member_id === memberID
                    ? { ...c, peer_runtime_state: runtimeState as NonNullable<Member["agent"]>["runtime_state"] }
                    : c,
                ),
              };
            });
            if (patched) return;
          }
          // Fallback if the member isn't in bootstrap yet.
          if (stateTimer === null) {
            stateTimer = window.setTimeout(() => {
              stateTimer = null;
              void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
            }, 250);
          }
          return;
        }
        case "conversation.read_updated": {
          const memberID = typeof p.member_id === "string" ? p.member_id : "";
          const readSeq = typeof p.read_seq === "number" ? p.read_seq : 0;
          if (convID && memberID && readSeq > 0) {
            qc.setQueryData<{ messages: unknown[]; read_seq: number; following: boolean; has_more?: boolean; agent_reads?: { member_id: string; read_seq: number }[] }>(
              ["messages", spaceSlug, convID],
              (prev) => {
                if (!prev) return prev;
                const existing = prev.agent_reads ?? [];
                const found = existing.some((r) => r.member_id === memberID);
                const nextReads = found
                  ? existing.map((r) => (r.member_id === memberID ? { ...r, read_seq: Math.max(r.read_seq, readSeq) } : r))
                  : [...existing, { member_id: memberID, read_seq: readSeq }];
                return { ...prev, agent_reads: nextReads };
              },
            );
          }
          return;
        }
        case "message.updated":
        case "message.reaction_changed":
          if (convID) void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, convID] });
          else void qc.invalidateQueries({ queryKey: ["messages", spaceSlug] });
          return;
        case "message.created": {
          const parentConvID = typeof p.parent_conversation_id === "string" ? p.parent_conversation_id : "";
          const artifactID = typeof p.artifact_id === "string" ? p.artifact_id : "";
          const seq = typeof p.seq === "number" ? p.seq : 0;
          const authorID = typeof p.author_member_id === "string" ? p.author_member_id : "";
          const mentionAll = p.mention_all === true;
          const mentionedIDs = Array.isArray(p.mentioned_member_ids)
            ? p.mentioned_member_ids.filter((x): x is string => typeof x === "string")
            : [];

          if (convID) void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, convID] });
          else void qc.invalidateQueries({ queryKey: ["messages", spaceSlug] });
          if (parentConvID && parentConvID !== convID) {
            void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, parentConvID] });
            void qc.invalidateQueries({ queryKey: ["channel-threads", spaceSlug, parentConvID] });
          }

          // Patch known channel/DM unread counts & next_seq in place instead of refetching the full
          // 8-query bootstrap payload on every single message.
          let patchedInPlace = false;
          if (convID && !taskID && !artifactID && !parentConvID) {
            qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], (prev) => {
              if (!prev) return prev;
              const idx = prev.conversations.findIndex((c) => c.id === convID);
              if (idx < 0) return prev;
              patchedInPlace = true;
              const target = prev.conversations[idx];
              const isSelf = authorID !== "" && authorID === prev.current_member.id;
              const viewingActive =
                activeConvIDRef.current === convID &&
                (typeof document === "undefined" || (document.visibilityState !== "hidden" && (typeof document.hasFocus !== "function" || document.hasFocus())));
              const shouldBumpUnread = !isSelf && !viewingActive;
              const isMention = shouldBumpUnread && (mentionAll || mentionedIDs.includes(prev.current_member.id));
              const nextSeq = seq > 0 ? Math.max(target.next_seq, seq + 1) : target.next_seq;
              const nextUnread = shouldBumpUnread ? target.unread_count + 1 : target.unread_count;
              const nextMention = isMention ? target.mention_count + 1 : target.mention_count;
              if (nextSeq === target.next_seq && nextUnread === target.unread_count && nextMention === target.mention_count) {
                return prev;
              }
              const nextConvs = prev.conversations.slice();
              nextConvs[idx] = { ...target, next_seq: nextSeq, unread_count: nextUnread, mention_count: nextMention };
              return { ...prev, conversations: nextConvs };
            });
          }

          if (!patchedInPlace) msgSyncNeedsBoot = true;
          if (msgSyncTimer === null) {
            msgSyncTimer = window.setTimeout(() => {
              const needBoot = msgSyncNeedsBoot;
              msgSyncTimer = null;
              msgSyncNeedsBoot = false;
              if (needBoot) void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
              void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
              void qc.invalidateQueries({ queryKey: ["me"] });
            }, 200);
          }
          return;
        }
        case "task.created":
        case "task.updated":
          void qc.invalidateQueries({ queryKey: ["tasks", spaceSlug] });
          if (taskID) void qc.invalidateQueries({ queryKey: ["task", spaceSlug, taskID] });
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
          return;
        case "artifact.created":
        case "artifact.updated":
        case "artifact.deleted":
        case "artifact.restored": {
          const artID = typeof p.artifact_id === "string" ? p.artifact_id : "";
          void qc.invalidateQueries({ queryKey: ["artifacts", spaceSlug] });
          if (artID) {
            void qc.invalidateQueries({ queryKey: ["artifact", spaceSlug, artID] });
            void qc.invalidateQueries({ queryKey: ["artifact-revisions", spaceSlug, artID] });
          }
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          if (kind === "artifact.deleted" && artID) {
            setDetail((prev) => (prev?.kind === "artifact" && prev.artifactID === artID ? null : prev));
            setExpandedArtifactID((prev) => (prev === artID ? null : prev));
          }
          return;
        }
        case "conversation.members_changed":
          if (convID) void qc.invalidateQueries({ queryKey: ["conv-members", spaceSlug, convID] });
          else void qc.invalidateQueries({ queryKey: ["conv-members", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          return;
        case "conversation.created":
        case "conversation.updated":
        case "conversation.deleted":
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["archived-channels", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
          if (kind === "conversation.deleted" && convID) {
            setMainViewState((prev) => (prev.kind === "conversation" && prev.convID === convID ? { kind: "inbox" } : prev));
            setDetail((prev) => (prev && "convID" in prev && prev.convID === convID ? null : prev));
          }
          return;
        case "agent.retired": {
          const retiredID = typeof p.member_id === "string" ? p.member_id : "";
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          if (retiredID) {
            setDetail((prev) => (prev?.kind === "agent" && prev.memberID === retiredID ? null : prev));
          }
          return;
        }
        case "space.updated":
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
          void qc.invalidateQueries({ queryKey: ["me"] });
          return;
        case "space.deleted":
          onSpaceDeleted?.(spaceSlug);
          return;
        default:
          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      }
    };

    let retryTimer: number | null = null;
    let retryAttempt = 0;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (retryTimer !== null) return;
      const delayMs = Math.min(1000 * 2 ** retryAttempt, 10000);
      retryAttempt = Math.min(retryAttempt + 1, 5);
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (document.visibilityState === "hidden") return;
        connect();
      }, delayMs);
    };

    const connect = () => {
      clearRetryTimer();
      if (es) {
        es.onopen = null;
        es.onerror = null;
        es.close();
      }
      const next = new EventSource(`/api/v1/spaces/${spaceSlug}/events`, { withCredentials: true });
      next.onopen = () => {
        if (es !== next) return;
        clearReconnectTimer();
        clearRetryTimer();
        retryAttempt = 0;
        if (dropped) {
          dropped = false;
          setReconnecting(false);
          invalidateAll();
          checkWebBundleUpdate();
        }
      };
      next.onerror = () => {
        if (es !== next) return;
        dropped = true;
        if (reconnectTimer === null) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            if (dropped) setReconnecting(true);
          }, 1800);
        }
        // WebKit/Safari permanently closes EventSource (readyState === CLOSED) on HTTP 502/503
        // from a recovering Tailnet proxy instead of auto-retrying; rebuild it with backoff.
        const closedState = typeof EventSource !== "undefined" && typeof EventSource.CLOSED === "number" ? EventSource.CLOSED : 2;
        if (next.readyState === closedState) {
          scheduleReconnect();
        }
      };
      for (const ev of SSE_EVENTS) next.addEventListener(ev, handleEvent(ev));
      es = next;
    };

    const resumeNow = () => {
      const now = Date.now();
      if (now - lastResumeAt < 400) return;
      lastResumeAt = now;
      clearReconnectTimer();
      clearRetryTimer();
      retryAttempt = 0;
      dropped = false;
      setReconnecting(false);
      invalidateAll();
      checkWebBundleUpdate();
      connect();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const awayMs = hiddenAt !== null ? Date.now() - hiddenAt : 0;
      hiddenAt = null;
      if (dropped || awayMs >= 1500) {
        resumeNow();
      }
    };

    const onOnline = () => resumeNow();
    const onSumiResume = () => resumeNow();

    connect();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("sumi:resume", onSumiResume);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("sumi:resume", onSumiResume);
      if (stateTimer !== null) window.clearTimeout(stateTimer);
      if (msgSyncTimer !== null) window.clearTimeout(msgSyncTimer);
      clearReconnectTimer();
      clearRetryTimer();
      setReconnecting(false);
      if (es) {
        es.onopen = null;
        es.onerror = null;
        es.close();
        es = null;
      }
    };
  }, [spaceSlug, qc]);

  const unreadConvIDs = useMemo(() => {
    if (!boot) return [];
    const list: Conversation[] = [];
    for (const c of boot.conversations) {
      if (c.archived_at) continue;
      if (c.kind === "public" || c.kind === "private") {
        if (c.mention_count > 0 || (c.unread_count > 0 && c.notify_level !== "mute")) {
          list.push(c);
        }
      } else if (c.kind === "dm" && c.unread_count > 0) {
        list.push(c);
      }
    }
    list.sort((a, b) => {
      const score = (c: Conversation) => (c.mention_count > 0 ? 3 : c.kind === "dm" ? 2 : 1);
      return score(b) - score(a);
    });
    return list.map((c) => c.id);
  }, [boot]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setDialog((d) => (d === "jump" ? null : "jump"));
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        if (mainView.kind === "conversation" && !dialog) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("sumi:open-conv-search"));
          return;
        }
      }
      if (mod && (e.key.toLowerCase() === "b" || e.key === "\\")) {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
        return;
      }
      if (mod && e.key === "/") {
        e.preventDefault();
        setDialog((d) => (d === "shortcuts" ? null : "shortcuts"));
        return;
      }
      if (e.altKey && e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        if (unreadConvIDs.length === 0) return;
        e.preventDefault();
        const curIdx = mainView.kind === "conversation" ? unreadConvIDs.indexOf(mainView.convID) : -1;
        const step = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          curIdx === -1
            ? step === 1
              ? 0
              : unreadConvIDs.length - 1
            : (curIdx + step + unreadConvIDs.length) % unreadConvIDs.length;
        setMainView({ kind: "conversation", convID: unreadConvIDs[nextIdx] });
        return;
      }
      if ((e.metaKey && e.key === "[") || (!isMacPlatform() && e.altKey && e.key === "ArrowLeft")) {
        e.preventDefault();
        if (detail?.kind === "task" && detail.returnTo) closeDetail();
        else stepHistory(-1);
        return;
      }
      if ((e.metaKey && e.key === "]") || (!isMacPlatform() && e.altKey && e.key === "ArrowRight")) {
        e.preventDefault();
        stepHistory(1);
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key) && spaces.length > 1) {
        const targetSpace = spaces[Number(e.key) - 1];
        if (targetSpace && targetSpace.slug !== spaceSlug) {
          e.preventDefault();
          onSwitchSpace?.(targetSpace.slug);
          return;
        }
      }
      if (e.key === "Escape" && !dialog && detail) {
        const tag = (document.activeElement as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || document.querySelector('[role="dialog"],[role="listbox"],[role="menu"]')) return;
        closeDetail();
      }
    };
    const onOpenSearch = (e: Event) => {
      if (e.defaultPrevented) return;
      if (mainView.kind === "conversation" && !dialog) {
        window.dispatchEvent(new CustomEvent("sumi:open-conv-search"));
        return;
      }
      setDialog("jump");
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("sumi:open-search", onOpenSearch);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("sumi:open-search", onOpenSearch);
    };
  }, [dialog, detail, closeDetail, setSidebarCollapsed, stepHistory, spaces, spaceSlug, onSwitchSpace, unreadConvIDs, mainView, setMainView]);

  const activeConvID = mainView.kind === "conversation" ? mainView.convID : "";
  const activeConv = useMemo(
    () =>
      boot?.conversations.find((c) => c.id === activeConvID) ??
      (mainView.kind === "conversation" ? mainView.archivedConv : undefined),
    [boot, activeConvID, mainView],
  );
  // Defer heavy main-pane remounts so sidebar selection highlights paint immediately on click.
  const deferredMainView = useDeferredValue(mainView);
  const deferredConvID = deferredMainView.kind === "conversation" ? deferredMainView.convID : "";
  const deferredActiveConv = useMemo(
    () =>
      boot?.conversations.find((c) => c.id === deferredConvID) ??
      (deferredMainView.kind === "conversation" ? deferredMainView.archivedConv : undefined),
    [boot, deferredConvID, deferredMainView],
  );

  const openOrCreateDM = useCallback(
    async (peerMemberID: string) => {
      const existing = qc
        .getQueryData<BootstrapData>(["bootstrap", spaceSlug])
        ?.conversations.find((c) => c.kind === "dm" && c.peer_member_id === peerMemberID);
      if (existing) {
        setMainView({ kind: "conversation", convID: existing.id });
        return;
      }
      await dm.run(async () => {
        const res = await api.createDM(spaceSlug, peerMemberID);
        await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
        setMainView({ kind: "conversation", convID: res.conversation.id });
      });
    },
    [qc, spaceSlug, setMainView, dm.run],
  );

  const handleOpenDM = useCallback(
    (peerMemberID: string) => {
      void openOrCreateDM(peerMemberID);
    },
    [openOrCreateDM],
  );

  const handleOpenConversation = useCallback(
    (id: string, focusMessageID?: string) => {
      setMainView({ kind: "conversation", convID: id, focus: focusMessageID ? { id: focusMessageID } : undefined });
    },
    [setMainView],
  );

  const prefetchConv = useCallback(
    (convID: string) => {
      void qc.prefetchQuery({
        queryKey: ["messages", spaceSlug, convID],
        queryFn: () => api.listMessages(spaceSlug, convID, false),
        staleTime: 10_000,
      });
    },
    [qc, spaceSlug],
  );

  const hasOwnComputerRef = useRef(false);
  hasOwnComputerRef.current = boot ? ownComputers(boot).length > 0 : false;

  const openNewAgentDialog = useCallback((source?: Member) => {
    setAgentProposal(null);
    setCopyTemplate(null);
    setCopyAgent(source ?? null);
    setDialog(hasOwnComputerRef.current ? "agent" : "computer");
  }, []);

  const openNewAgentFromTemplate = useCallback((tpl: AgentTemplate) => {
    setAgentProposal(null);
    setCopyAgent(null);
    setCopyTemplate(tpl);
    setDialog(hasOwnComputerRef.current ? "agent" : "computer");
  }, []);

  const openAgentProposalDialog = useCallback((proposal: AgentCreateProposal) => {
    setCopyAgent(null);
    setCopyTemplate(null);
    setAgentProposal(proposal);
    setDialog(hasOwnComputerRef.current ? "agent" : "computer");
  }, []);

  const handleArchived = useCallback(
    (archived: Conversation) => {
      setMainView({ kind: "conversation", convID: archived.id, archivedConv: archived });
    },
    [setMainView],
  );

  const handleUnarchived = useCallback(
    (restored: Conversation) => {
      setMainView({ kind: "conversation", convID: restored.id });
    },
    [setMainView],
  );

  const handleDeleted = useCallback(() => {
    setDetail((prev) => (prev && "convID" in prev && prev.convID === activeConvID ? null : prev));
    const curBoot = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
    const general = curBoot?.conversations.find((c) => c.kind === "public" && c.slug === "general" && !c.archived_at);
    setMainView(general ? { kind: "conversation", convID: general.id } : { kind: "inbox" });
  }, [activeConvID, qc, spaceSlug, setMainView]);

  const desktop = isDesktopShell();
  const mobile = isMobileViewport && !desktop;
  const mobileHomeRef = useRef<HTMLDivElement | null>(null);
  const mobileChatRef = useRef<HTMLElement | null>(null);
  const mobileDetailRef = useRef<HTMLDivElement | null>(null);
  const showMobileChat = Boolean(mobileChatOpen && mainView.kind === "conversation" && activeConvID);
  useEdgeSwipeBack(mobileChatRef, {
    enabled: Boolean(boot && mobile && showMobileChat && !detail && !dialog && !expandedArtifactID),
    onBack: () => setMobileChatOpen(false),
    underlayRef: mobileHomeRef,
  });
  useEdgeSwipeBack(mobileDetailRef, {
    enabled: Boolean(boot && mobile && detail && !dialog && !expandedArtifactID),
    onBack: () => {
      if (detail?.kind === "artifact" && detail.fromChannelID) {
        setDetail({ kind: "channel_artifacts", convID: detail.fromChannelID });
      } else {
        closeDetail();
      }
    },
    underlayRef: showMobileChat ? mobileChatRef : mobileHomeRef,
  });

  if (!boot) {
    if (bootQ.isError) {
      return (
        <div className="h-full bg-bg flex items-center justify-center">
          <ErrorState
            title="Couldn't load space"
            message={bootQ.error instanceof Error ? bootQ.error.message : "Check your connection and try again."}
            onRetry={() => void bootQ.refetch()}
          />
        </div>
      );
    }
    return <WorkbenchSkeleton />;
  }

  const channels = boot.conversations.filter((c) => c.kind === "public" || c.kind === "private");
  const channelGroups = boot.channel_groups ?? [];
  const channelByID = new Map(channels.map((c) => [c.id, c]));
  const groupedConvIDs = new Set(channelGroups.flatMap((g) => g.conversation_ids));
  const ungroupedChannels = sortChannelsList(
    channels.filter((c) => !groupedConvIDs.has(c.id)),
    channelSort,
  );
  const dms = boot.conversations.filter((c) => c.kind === "dm");
  const agents = boot.members.filter((m) => m.kind === "agent");
  const errorAgents = agents.filter((a) => a.agent?.runtime_state === "error");
  const people = boot.members.filter((m) => m.kind === "human" && m.id !== boot.current_member.id);
  const onlineComputers = boot.computers.filter((c) => c.connection_status === "online").length;
  const canGovern = boot.current_member.access_level !== "member";
  const myComputers = ownComputers(boot);
  const needsSetup = canGovern && (myComputers.length === 0 || agents.length === 0);
  const needsMe = boot.inbox.filter((i) => i.needs_attention).length;
  const unreadTaskCount = boot.inbox.filter((i) => i.kind === "task").length;
  const themeMeta: Record<ThemePref, { label: string; nextLabel: string }> = {
    system: { label: "System", nextLabel: "Light" },
    light: { label: "Light", nextLabel: "Dark" },
    dark: { label: "Dark", nextLabel: "System" },
  };
  const currentThemeMeta = themeMeta[theme];

  function handleChannelDragStart(e: DragEvent, convID: string) {
    setDragChannelID(convID);
    e.dataTransfer.setData("text/x-sumi-channel", convID);
    e.dataTransfer.effectAllowed = "move";
  }

  function handleChannelDragEnd() {
    setDragChannelID(null);
    setDropTarget(null);
  }

  function handleGroupDragOver(e: DragEvent, targetKey: string) {
    if (!dragChannelID && !e.dataTransfer.types.includes("text/x-sumi-channel")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropTarget !== targetKey) setDropTarget(targetKey);
  }

  function handleGroupDrop(e: DragEvent, targetGroupID: string) {
    e.preventDefault();
    const convID = e.dataTransfer.getData("text/x-sumi-channel") || dragChannelID;
    setDragChannelID(null);
    setDropTarget(null);
    if (!convID) return;
    const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
    if (prev) {
      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
        ...prev,
        channel_groups: (prev.channel_groups ?? []).map((g) => {
          const without = g.conversation_ids.filter((id) => id !== convID);
          return g.id === targetGroupID ? { ...g, conversation_ids: [...without, convID] } : { ...g, conversation_ids: without };
        }),
      });
    }
    void groupAct.run(async () => {
      try {
        await api.setConversationGroup(spaceSlug, convID, targetGroupID);
      } catch (err) {
        if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }

  function toggleGroupCollapse(g: ChannelGroup) {
    const nextCollapsed = !g.collapsed;
    const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
    if (prev) {
      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
        ...prev,
        channel_groups: (prev.channel_groups ?? []).map((item) => (item.id === g.id ? { ...item, collapsed: nextCollapsed } : item)),
      });
    }
    void groupAct.run(async () => {
      try {
        await api.updateChannelGroup(spaceSlug, g.id, { collapsed: nextCollapsed });
      } catch (err) {
        if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }

  function openChannelContextMenu(e: ReactMouseEvent, c: Conversation) {
    e.preventDefault();
    setAgentCtxMenu(null);
    const x = Math.min(e.clientX, (window.innerWidth || 1024) - 224);
    const y = Math.min(e.clientY, (window.innerHeight || 768) - 260);
    setCtxMenu({ conv: c, x: Math.max(8, x), y: Math.max(8, y) });
  }

  function openAgentContextMenu(e: ReactMouseEvent, m: Member) {
    e.preventDefault();
    setCtxMenu(null);
    const x = Math.min(e.clientX, (window.innerWidth || 1024) - 224);
    const y = Math.min(e.clientY, (window.innerHeight || 768) - 300);
    setAgentCtxMenu({ member: m, x: Math.max(8, x), y: Math.max(8, y) });
  }

  function setChannelNotify(c: Conversation, level: NotifyLevel) {
    const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
    if (prev) {
      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
        ...prev,
        conversations: prev.conversations.map((item) => (item.id === c.id ? { ...item, notify_level: level } : item)),
      });
    }
    void groupAct.run(async () => {
      try {
        await api.setNotifyLevel(spaceSlug, c.id, level);
      } catch (err) {
        if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }

  function setChannelPinned(c: Conversation, pinned: boolean) {
    const prev = qc.getQueryData<BootstrapData>(["bootstrap", spaceSlug]);
    if (prev) {
      qc.setQueryData<BootstrapData>(["bootstrap", spaceSlug], {
        ...prev,
        conversations: prev.conversations.map((item) => (item.id === c.id ? { ...item, pinned } : item)),
      });
    }
    void groupAct.run(async () => {
      try {
        await api.setConversationPinned(spaceSlug, c.id, pinned);
      } catch (err) {
        if (prev) qc.setQueryData(["bootstrap", spaceSlug], prev);
        throw err;
      }
      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
    });
  }

  const renderChannelRow = (c: Conversation) => {
    const muted = c.notify_level === "mute";
    const active = dialog !== "jump" && activeConvID === c.id;
    const hasUnread = c.unread_count > 0 && !muted && !active;
    const hasDraft = draftConvIDs.has(c.id) && !active;
    const isPinned = Boolean(c.pinned);
    return (
      <div
        key={c.id}
        draggable
        onDragStart={(e) => handleChannelDragStart(e, c.id)}
        onDragEnd={handleChannelDragEnd}
        onContextMenu={(e) => openChannelContextMenu(e, c)}
        className={dragChannelID === c.id ? "opacity-45" : ""}
      >
        <NavItem
          active={active}
          onClick={() => setMainView({ kind: "conversation", convID: c.id })}
          onPointerEnter={() => prefetchConv(c.id)}
          onPointerDown={() => prefetchConv(c.id)}
          icon={c.kind === "private" ? <Lock /> : <Hash />}
          title={c.topic ? `#${c.slug} — ${c.topic}` : `#${c.slug}`}
          dim={muted}
          bold={hasUnread}
          trailing={
            isPinned || hasDraft || c.mention_count > 0 || hasUnread ? (
              <span className="ml-auto flex items-center gap-1.5 shrink-0">
                {isPinned && (
                  <span title="Pinned" className="inline-flex">
                    <Pin className="size-3 text-nav-fg-3" aria-label="Pinned" />
                  </span>
                )}
                {hasDraft && (
                  <span title="Unsent draft" className="inline-flex">
                    <Pencil className="size-3 text-nav-fg-3" aria-label="Has draft" />
                  </span>
                )}
                {c.mention_count > 0 ? (
                  <Count n={c.mention_count} />
                ) : hasUnread ? (
                  <span className="w-5 flex items-center justify-center" aria-label="Unread">
                    <span className="size-[5px] rounded-full bg-accent" />
                  </span>
                ) : null}
              </span>
            ) : null
          }
        >
          {c.slug}
        </NavItem>
      </div>
    );
  };

  const memberRow = (m: Member) => {
    const conv = dms.find((d) => d.peer_member_id === m.id);
    const active = dialog !== "jump" && Boolean(conv && activeConvID === conv.id);
    const hasDraft = Boolean(conv && draftConvIDs.has(conv.id) && activeConvID !== conv.id);
    const st = m.agent?.runtime_state;
    const statusSub = m.kind === "agent" && (st === "working" || st === "error" || st === "paused") ? agentStatusText(boot, m) : "";
    const liveAct = m.kind === "agent" && st === "working" ? activityLabel(m.agent?.activity) : null;
    const statusTitle =
      st === "error" && m.agent?.last_error_detail
        ? m.agent.last_error_detail
        : liveAct
          ? `${statusSub} · ${liveAct}`
          : statusSub;
    const roleSub = m.kind === "agent" && !statusSub ? (m.agent?.role_text ?? "").replace(/\s+/g, " ").trim() : "";
    return (
      <button
        key={m.id}
        onClick={() => void openOrCreateDM(m.id)}
        onPointerEnter={conv ? () => prefetchConv(conv.id) : undefined}
        onPointerDown={conv ? () => prefetchConv(conv.id) : undefined}
        onContextMenu={m.kind === "agent" ? (e) => openAgentContextMenu(e, m) : undefined}
        aria-current={active ? "page" : undefined}
        data-active={active || undefined}
        data-tone={conv && conv.unread_count > 0 ? "unread" : undefined}
        className="side-row"
      >
        {/* A 19px avatar pulls 3px in so names share the channel text axis. */}
        <span className="flex shrink-0 -mr-[3px]">
          <MemberAvatar id={m.id} name={m.display_name} kind={m.kind} size="xs" state={m.kind === "agent" ? st : undefined} ring={active ? "var(--selected)" : "var(--nav)"} />
        </span>
        <span className="min-w-0 flex-1 flex items-baseline gap-1.5">
          <span className="side-row-title">{m.display_name}</span>
          {statusSub ? (
            <span title={statusTitle} className={`side-row-sub ${st === "error" ? "!text-nav-danger" : st === "paused" ? "" : "!text-nav-busy"}`}>
              {statusSub}
            </span>
          ) : roleSub ? (
            <span className="side-row-sub fade-truncate [text-overflow:clip]" title={roleSub}>
              {roleSub}
            </span>
          ) : null}
        </span>
        {(hasDraft || (conv && conv.unread_count > 0)) && (
          <span className="flex items-center gap-1.5 shrink-0">
            {hasDraft && (
              <span title="Unsent draft" className="inline-flex">
                <Pencil className="size-3 text-nav-fg-3" aria-label="Has draft" />
              </span>
            )}
            {conv && conv.unread_count > 0 && <Count n={conv.unread_count} />}
          </span>
        )}
      </button>
    );
  };

  const railBtn = (
    tab: AdminTab,
    icon: ReactNode,
    label: string,
    opts?: { title?: string; dotTone?: "danger" },
  ) => {
    const active = mainView.kind === "admin" && mainView.tab === tab;
    return (
      <button
        key={tab}
        onClick={() => setMainView({ kind: "admin", tab })}
        title={opts?.title ?? label}
        aria-label={label}
        className={`relative size-9 rounded-control flex items-center justify-center transition-colors [&>svg]:size-[18px] ${
          active ? "bg-nav-active text-nav-fg-strong" : "text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong"
        }`}
      >
        {icon}
        {opts?.dotTone === "danger" && (
          <span className="absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-[var(--nav-rail)] bg-nav-danger" />
        )}
      </button>
    );
  };

  const navWidth = sidebarCollapsed ? 56 : 56 + panes.sidebar;
  const isThread = detail?.kind === "thread";
  const available = panes.vw - navWidth;
  const detailCoversMain = isThread
    ? panes.thread.single
    : !!detail && mainView.kind === "tasks" && available < MAIN_MIN_EXPANDED + DETAIL_MIN;
  const detailWidth = !detail ? 0
    : detailCoversMain ? available
    : isThread ? panes.thread.width
    : detailIsCompact ? panes.compactDetail
    : detailExpanded ? panes.detailExpanded
    : panes.detail;

  return (
    <AvatarSeedProvider members={boot.members} retiredMembers={boot.retired_members}>
    <div
      className={mobile ? "h-full relative flex flex-col bg-panel min-w-0 min-h-0 overflow-hidden" : "h-full grid bg-bg"}
      style={mobile ? undefined : { gridTemplateColumns: `${navWidth}px minmax(0, 1fr) ${detailCoversMain ? 0 : detailWidth}px` }}
    >
      {mobile ? (
        <>
          {/* Keep the root tab shell mounted underneath so edge-swipe back reveals it live at 0ms mount cost. */}
          <div
            ref={mobileHomeRef}
            aria-hidden={Boolean(mobileChatOpen && mainView.kind === "conversation" && activeConv)}
            className={`flex-1 min-w-0 min-h-0 flex flex-col bg-panel pt-safe ${
              mobileChatOpen && mainView.kind === "conversation" && activeConv ? "pointer-events-none" : ""
            }`}
            style={{ transform: "translate3d(0, 0, 0)", contain: "layout style paint" }}
          >
            <main className="flex-1 min-w-0 min-h-0 flex flex-col bg-panel">
                {mobileTab === "home" && (
                  <MobileHomeView
                    boot={boot}
                    spaces={spaces}
                    spaceSlug={spaceSlug}
                    onSwitchSpace={onSwitchSpace}
                    onNewSpace={() => setDialog("space")}
                    theme={theme}
                    themeMeta={currentThemeMeta}
                    onToggleTheme={() => setTheme(nextThemePref(theme))}
                    ungroupedChannels={ungroupedChannels}
                    channelGroups={channelGroups}
                    channelByID={channelByID}
                    channelSort={channelSort}
                    onChannelSort={setChannelSort}
                    sortChannels={sortChannelsList}
                    onToggleGroupCollapse={toggleGroupCollapse}
                    ungroupedCollapsed={ungroupedCollapsed}
                    onToggleUngroupedCollapse={toggleUngroupedCollapse}
                    agents={agents}
                    people={people}
                    dms={dms}
                    draftConvIDs={draftConvIDs}
                    canGovern={canGovern}
                    reconnecting={reconnecting}
                    onOpenConversation={(id) => setMainView({ kind: "conversation", convID: id })}
                    onPrefetchConversation={prefetchConv}
                    onOpenDM={(memberID) => void openOrCreateDM(memberID)}
                    onOpenJump={() => setDialog("jump")}
                    onNewChannel={() => setDialog("channel")}
                    onNewAgent={() => openNewAgentDialog()}
                  />
                )}

                {mobileTab === "inbox" && (
                  <ErrorBoundary resetKey="m:inbox" label="inbox view">
                    <InboxView
                      spaceSlug={spaceSlug}
                      filter={inboxFilter}
                      onFilter={setInboxFilter}
                      onOpenConversation={(id) => setMainView({ kind: "conversation", convID: id })}
                      onOpenDetail={setDetail}
                    />
                  </ErrorBoundary>
                )}

                {mobileTab === "tasks" && (
                  <ErrorBoundary resetKey="m:tasks" label="tasks view">
                    <TasksView spaceSlug={spaceSlug} boot={boot} filter={taskFilter} onFilter={setTaskFilter} onOpenDetail={setDetail} />
                  </ErrorBoundary>
                )}

                {mobileTab === "artifacts" && (
                  <ErrorBoundary resetKey="m:artifacts" label="artifacts view">
                    <Suspense fallback={null}>
                      <ArtifactsView
                        spaceSlug={spaceSlug}
                        boot={boot}
                        filter={artifactFilter}
                        onFilter={setArtifactFilter}
                        selectedArtifactID={detail?.kind === "artifact" ? detail.artifactID : undefined}
                        onOpenDetail={setDetail}
                      />
                    </Suspense>
                  </ErrorBoundary>
                )}

                {mobileTab === "manage" && (
                  <ErrorBoundary resetKey={`m:admin:${mobileAdminTab}`} label="manage view">
                    <AdminPanel
                      boot={boot}
                      tab={mobileAdminTab}
                      onTab={setMobileAdminTab}
                      onInspectAgent={(id) => setDetail({ kind: "agent", memberID: id })}
                      selectedAgentID={detail?.kind === "agent" ? detail.memberID : undefined}
                      onInspectHuman={(id) => setDetail({ kind: "human", memberID: id })}
                      selectedHumanID={detail?.kind === "human" ? detail.memberID : undefined}
                      onOpenDM={(memberID) => void openOrCreateDM(memberID)}
                      onNewAgent={() => openNewAgentDialog()}
                      onCopyAgent={canGovern ? (agent) => openNewAgentDialog(agent) : undefined}
                      onUseTemplate={canGovern ? openNewAgentFromTemplate : undefined}
                      onConnectComputer={() => {
                        setCopyAgent(null);
                        setDialog("computer");
                      }}
                      onOpenArchivedChannel={(conv) => setMainView({ kind: "conversation", convID: conv.id, archivedConv: conv })}
                      onSpaceDeleted={onSpaceDeleted}
                      theme={theme}
                      onTheme={setTheme}
                      onLogout={onLogout}
                      updateStatus={updateStatus}
                      onCheckForUpdates={checkForUpdates}
                      onTriggerUpdate={() => void triggerUpdate()}
                    />
                  </ErrorBoundary>
                )}
              </main>

              <nav
                aria-label="Mobile navigation"
                className="shrink-0 bg-nav border-t border-nav-line pb-safe grid grid-cols-5"
              >
                {(
                  [
                    { id: "home", label: "Home", icon: <Home className="size-5" /> },
                    { id: "inbox", label: "Inbox", icon: <Inbox className="size-5" />, badge: needsMe, dot: needsMe === 0 && boot.inbox.length > 0 },
                    { id: "tasks", label: "Tasks", icon: <CheckCircle2 className="size-5" /> },
                    { id: "artifacts", label: "Artifacts", icon: <FileText className="size-5" /> },
                    { id: "manage", label: "Manage", icon: <SlidersHorizontal className="size-5" />, dangerDot: errorAgents.length > 0 },
                  ] as const
                ).map((item) => {
                  const active = mobileTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setMobileTab(item.id);
                        setMobileChatOpen(false);
                      }}
                      aria-current={active ? "page" : undefined}
                      className={`relative h-[54px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors ${
                        active ? "text-nav-fg-strong" : "text-nav-fg-3"
                      }`}
                    >
                      <span className="relative flex items-center justify-center">
                        {item.icon}
                        {"badge" in item && item.badge > 0 && (
                          <span className="absolute -top-1 -right-2.5 min-w-[16px] h-[16px] px-1 rounded-chip bg-accent text-accent-fg text-[10px] font-bold tabular inline-flex items-center justify-center">
                            {item.badge > 9 ? "9+" : item.badge}
                          </span>
                        )}
                        {"dot" in item && item.dot && (
                          <span className="absolute -top-0.5 -right-1 size-2 rounded-full bg-nav-fg-2" />
                        )}
                        {"dangerDot" in item && item.dangerDot && (
                          <span className="absolute -top-0.5 -right-1 size-2 rounded-full bg-nav-danger" />
                        )}
                      </span>
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </nav>
          </div>

          {mobileChatOpen && mainView.kind === "conversation" && activeConv && (
            <main
              ref={mobileChatRef}
              className="fixed inset-x-0 top-[var(--vvt,0px)] h-[var(--vvh,100dvh)] z-30 flex flex-col bg-panel pt-safe shadow-[-8px_0_24px_rgba(0,0,0,0.08)]"
              style={{ transform: "translate3d(0, 0, 0)", contain: "layout style paint" }}
            >
              <ErrorBoundary resetKey={`c:${mainView.convID}`} label="main view">
                <ConversationView
                  key={activeConv.id}
                  spaceSlug={spaceSlug}
                  boot={boot}
                  conv={activeConv}
                  focus={mainView.focus}
                  activeDetail={detail}
                  covered={Boolean(detail)}
                  onOpenDetail={setDetail}
                  onOpenConversation={handleOpenConversation}
                  onOpenDM={handleOpenDM}
                  onReviewAgentProposal={canGovern ? openAgentProposalDialog : undefined}
                  onArchived={handleArchived}
                  onUnarchived={handleUnarchived}
                  onDeleted={handleDeleted}
                  onMobileBack={() => setMobileChatOpen(false)}
                />
              </ErrorBoundary>
            </main>
          )}

          {detail && (
            <div
              ref={mobileDetailRef}
              className="fixed inset-x-0 top-[var(--vvt,0px)] h-[var(--vvh,100dvh)] z-40 bg-panel flex flex-col pt-safe pb-[max(0px,calc(env(safe-area-inset-bottom,0px)-0.75rem))] has-[textarea:focus]:pb-0 animate-slide-in shadow-[-8px_0_24px_rgba(0,0,0,0.08)]"
              style={{ transform: "translate3d(0, 0, 0)", contain: "layout style paint" }}
            >
              <ErrorBoundary resetKey={detailKey(detail)} label="detail panel">
                <DetailPane
                  key={detailKey(detail)}
                  spaceSlug={spaceSlug}
                  boot={boot}
                  target={detail}
                  onClose={closeDetail}
                  onSelectTarget={openRelatedDetail}
                  onOpenConversation={(id, messageID) => {
                    setDetail(null);
                    handleOpenConversation(id, messageID);
                  }}
                  onOpenDM={(memberID) => {
                    setDetail(null);
                    handleOpenDM(memberID);
                  }}
                  onCopyAgent={canGovern ? openNewAgentDialog : undefined}
                  onReviewAgentProposal={canGovern ? openAgentProposalDialog : undefined}
                />
              </ErrorBoundary>
            </div>
          )}
        </>
      ) : (
        <>
      {/* Navigation shell: in desktop mode a unified 52px header spans rail + sidebar so macOS traffic lights sit on one continuous surface. */}
      <div className={`relative flex flex-col min-w-0 min-h-0 ${desktop && sidebarCollapsed ? "" : "border-r border-[var(--nav-edge)]"} bg-nav select-none`}>
        {!sidebarCollapsed && (
          <ResizeHandle
            label="Resize sidebar"
            edge="right"
            value={panes.sidebar}
            min={SIDEBAR_MIN}
            max={SIDEBAR_MAX}
            onResize={panes.setSidebar}
            onReset={panes.resetSidebar}
          />
        )}
        {desktop && (
          <div
            data-desktop-titlebar
            className={`h-[52px] ${sidebarCollapsed ? "bg-panel border-b border-line" : "pl-[92px] pr-3 gap-2 border-b border-nav-line"} flex items-center shrink-0 titlebar-drag`}
          >
            {!sidebarCollapsed && (
              <>
                <SpaceHeaderButton name={boot.space.name} onClick={() => setMainView({ kind: "admin", tab: "settings" })} />
                <span className="flex-1" />
                <UpdatePill status={updateStatus} onActivate={() => void triggerUpdate()} />
              </>
            )}
          </div>
        )}
        <div
          className={`flex-1 min-h-0 grid ${desktop && sidebarCollapsed ? "border-r border-[var(--nav-edge)]" : ""}`}
          style={{ gridTemplateColumns: sidebarCollapsed ? "56px" : "56px minmax(0, 1fr)" }}
        >
          {/* Rail */}
          <nav aria-label="Spaces" className={`bg-nav-rail flex flex-col items-center justify-between pb-3 ${sidebarCollapsed ? "" : "border-r border-nav-line"}`}>
            <div className="flex flex-col items-center gap-2 pt-3">
              {(spaces.length > 0 ? spaces : [boot.space]).map((sp, idx) => {
                const active = sp.slug === spaceSlug;
                const spaceHint = spaces.length > 1 && idx < 9 ? `${sp.name} (${isMacPlatform() ? "⌘" : "Ctrl+"}${idx + 1})` : sp.name;
                return (
                  <button
                    key={sp.id}
                    onClick={() => (active ? setMainView({ kind: "inbox" }) : onSwitchSpace?.(sp.slug))}
                    title={spaceHint}
                    aria-label={`Space ${sp.name}`}
                    aria-current={active ? "true" : undefined}
                    className="relative size-9 flex items-center justify-center group"
                  >
                    <span
                      className={`absolute -left-2.5 w-[3px] rounded-r-[2px] bg-nav-fg-strong transition-all duration-150 ${active ? "h-5 opacity-100" : "h-2 opacity-0 group-hover:opacity-60"}`}
                    />
                    <span
                      className="space-tile size-9 rounded-control border-[1.5px] text-callout font-semibold flex items-center justify-center active:scale-95"
                      style={tiles.get(sp.id)}
                    >
                      {(sp.name[0] ?? "S").toUpperCase()}
                    </span>
                    {!active && (sp.needs_attention || sp.has_unread) && (
                      <span
                        aria-label={sp.needs_attention ? `${sp.name} has unread notifications` : `${sp.name} has unread messages`}
                        className={`absolute -bottom-0.5 -right-0.5 size-2 rounded-[2px] ring-2 ring-[var(--nav-rail)] ${
                          sp.needs_attention ? "bg-accent" : "bg-nav-fg-2"
                        }`}
                      />
                    )}
                  </button>
                );
              })}
              <button
                onClick={() => setDialog("space")}
                title="New space"
                aria-label="New space"
                className="size-9 rounded-container border border-dashed border-nav-line-strong text-nav-fg-3 hover:text-nav-fg-strong hover:border-nav-fg-3 flex items-center justify-center transition-colors"
              >
                <Plus className="size-4" />
              </button>
              {sidebarCollapsed && (
                <>
                  <span aria-hidden className="w-6 h-px bg-nav-line my-0.5" />
                  <button
                    type="button"
                    onClick={() => setDialog("jump")}
                    title={`Search (${isMacPlatform() ? "⌘K" : "Ctrl+K"})`}
                    aria-label="Search"
                    aria-pressed={dialog === "jump"}
                    className="size-9 rounded-control flex items-center justify-center text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong aria-pressed:bg-nav-active aria-pressed:text-nav-fg-strong transition-colors"
                  >
                    <Search className="size-[18px]" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setMainView({ kind: "inbox" })}
                    title="Inbox"
                    aria-label="Inbox"
                    className={`relative size-9 rounded-control flex items-center justify-center transition-colors ${
                      mainView.kind === "inbox" ? "bg-nav-active text-nav-fg-strong" : "text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong"
                    }`}
                  >
                    <Inbox className="size-[18px]" />
                    {needsMe > 0 ? (
                      <span className="absolute top-1 right-0.5 min-w-[15px] h-[15px] px-1 rounded-chip bg-accent text-accent-fg text-label font-bold tabular inline-flex items-center justify-center ring-2 ring-[var(--nav-rail)]">
                        {needsMe > 9 ? "9+" : needsMe}
                      </span>
                    ) : boot.inbox.length > 0 ? (
                      <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-nav-fg-2 ring-2 ring-[var(--nav-rail)]" />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMainView({ kind: "tasks" })}
                    title="Tasks"
                    aria-label="Tasks"
                    className={`relative size-9 rounded-control flex items-center justify-center transition-colors ${
                      mainView.kind === "tasks" ? "bg-nav-active text-nav-fg-strong" : "text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong"
                    }`}
                  >
                    <CheckCircle2 className="size-[18px]" />
                    {unreadTaskCount > 0 && (
                      <span
                        aria-label={`${unreadTaskCount} unread tasks`}
                        className="absolute top-1.5 right-1.5 size-2 rounded-full bg-nav-fg-2 ring-2 ring-[var(--nav-rail)]"
                      />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMainView({ kind: "artifacts" })}
                    title="Artifacts"
                    aria-label="Artifacts"
                    className={`relative size-9 rounded-control flex items-center justify-center transition-colors ${
                      mainView.kind === "artifacts" ? "bg-nav-active text-nav-fg-strong" : "text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong"
                    }`}
                  >
                    <FileText className="size-[18px]" />
                  </button>
                </>
              )}
            </div>
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                onClick={() => setSidebarCollapsed((v) => !v)}
                title={sidebarCollapsed ? `Expand sidebar (${isMacPlatform() ? "⌘B" : "Ctrl+B"})` : `Collapse sidebar (${isMacPlatform() ? "⌘B" : "Ctrl+B"})`}
                aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                className="size-9 rounded-control flex items-center justify-center text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong transition-colors"
              >
                {sidebarCollapsed ? <PanelLeftOpen className="size-[18px]" /> : <PanelLeftClose className="size-[18px]" />}
              </button>
              <span aria-hidden className="w-6 h-px bg-nav-line my-0.5" />
              {railBtn("agents", <Bot />, "Agents", {
                title: errorAgents.length > 0 ? `Agents · ${errorAgents.length} error` : "Agents",
                dotTone: errorAgents.length > 0 ? "danger" : undefined,
              })}
              {railBtn("computers", <Monitor />, `Computers · ${onlineComputers} online`)}
              {railBtn("people", <Users />, "People")}
              {railBtn("settings", <Settings />, "Settings")}
              {sidebarCollapsed && <UpdatePill status={updateStatus} onActivate={() => void triggerUpdate()} compact />}
              <DesktopServerTrigger variant="rail" />
            </div>
          </nav>

          {/* Sidebar */}
          {!sidebarCollapsed && (
          <aside aria-label="Sidebar" className="bg-nav flex flex-col min-w-0 min-h-0">
            {!desktop && (
              <div className="h-[52px] px-2.5 border-b border-nav-line flex items-center shrink-0">
                <SpaceHeaderButton name={boot.space.name} onClick={() => setMainView({ kind: "admin", tab: "settings" })} />
              </div>
            )}
        <div className="relative flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 px-2 pb-3 overflow-y-auto scroll-nav">
          <div className="side-list">
            <NavItem
              active={dialog === "jump"}
              onClick={() => setDialog("jump")}
              icon={<Search />}
              trailing={<kbd aria-hidden className="side-row-meta font-kbd">{isMacPlatform() ? "⌘K" : "Ctrl+K"}</kbd>}
            >
              Search
            </NavItem>
            <NavItem
              active={dialog !== "jump" && mainView.kind === "inbox"}
              onClick={() => setMainView({ kind: "inbox" })}
              icon={<Inbox />}
              trailing={needsMe > 0 ? <Count n={needsMe} /> : boot.inbox.length > 0 ? <Count n={boot.inbox.length} tone="muted" /> : null}
            >
              Inbox
            </NavItem>
            <NavItem
              active={dialog !== "jump" && mainView.kind === "tasks"}
              onClick={() => setMainView({ kind: "tasks" })}
              icon={<CheckCircle2 />}
              trailing={
                unreadTaskCount > 0 || boot.tasks.length > 0 ? (
                  <span className="inline-flex items-center gap-1.5">
                    {unreadTaskCount > 0 && (
                      <span
                        aria-label={`${unreadTaskCount} unread tasks`}
                        className="size-1.5 rounded-full bg-accent shrink-0"
                      />
                    )}
                    {boot.tasks.length > 0 && <Count n={boot.tasks.length} tone="muted" />}
                  </span>
                ) : null
              }
            >
              Tasks
            </NavItem>
            <NavItem
              active={dialog !== "jump" && (mainView.kind === "artifacts" || Boolean(expandedArtifactID))}
              onClick={() => setMainView({ kind: "artifacts" })}
              icon={<FileText />}
              trailing={(boot.artifacts?.length ?? 0) > 0 ? <Count n={boot.artifacts!.length} tone="muted" /> : null}
            >
              Artifacts
            </NavItem>
          </div>

          <div>
            <SectionLabel
              action={
                <div className="flex items-center gap-0.5">
                  <Menu
                    width={160}
                    trigger={(open, toggle) => (
                      <button
                        type="button"
                        onClick={toggle}
                        aria-expanded={open}
                        title={`Sort channels (${channelSort})`}
                        aria-label="Sort channels"
                        className={`size-6 rounded-chip flex items-center justify-center transition-colors ${
                          open || channelSort !== "default" ? "text-nav-fg-strong bg-nav-hover" : "text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong"
                        }`}
                      >
                        <ArrowDownUp className="size-3.5" />
                      </button>
                    )}
                  >
                    {(close) => (
                      <>
                        {(
                          [
                            ["default", "Default order"],
                            ["unread", "Unread first"],
                            ["name", "A–Z"],
                          ] as const
                        ).map(([mode, label]) => (
                          <MenuItem
                            key={mode}
                            active={channelSort === mode}
                            onSelect={() => {
                              setChannelSort(mode);
                              close();
                            }}
                          >
                            {label}
                          </MenuItem>
                        ))}
                      </>
                    )}
                  </Menu>
                  <button
                    onClick={() => {
                      setEditingGroup(null);
                      setDialog("group");
                    }}
                    title="New channel group"
                    aria-label="New channel group"
                    className="size-6 rounded-chip text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong flex items-center justify-center"
                  >
                    <FolderPlus className="size-3.5" />
                  </button>
                  <SectionAdd label="New channel" onClick={() => setDialog("channel")} />
                </div>
              }
            >
              Channels
            </SectionLabel>
            {channelGroups.length === 0 ? (
              <div className="side-list">{ungroupedChannels.map(renderChannelRow)}</div>
            ) : (
              <div className="side-groups">
                {channelGroups.map((g) => {
                  const items = sortChannelsList(
                    g.conversation_ids.map((id) => channelByID.get(id)).filter((c): c is Conversation => Boolean(c)),
                    channelSort,
                  );
                  const groupMentions = items.reduce((sum, c) => sum + c.mention_count, 0);
                  const groupHasUnread = items.some((c) => c.unread_count > 0 && c.notify_level !== "mute");
                  const isOver = dropTarget === g.id;
                  const collapsedUnread = g.collapsed && (groupMentions > 0 || groupHasUnread);
                  return (
                    <div
                      key={g.id}
                      onDragOver={(e) => handleGroupDragOver(e, g.id)}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget((cur) => (cur === g.id ? null : cur));
                      }}
                      onDrop={(e) => handleGroupDrop(e, g.id)}
                      className={`rounded-control transition-colors ${isOver ? "ring-1 ring-accent bg-nav-active" : ""}`}
                    >
                      <div className="group/grp side-group-head" data-unread={collapsedUnread ? "true" : undefined}>
                        <button
                          type="button"
                          onClick={() => toggleGroupCollapse(g)}
                          aria-expanded={!g.collapsed}
                          className="min-w-0 flex-1 flex items-center gap-2 text-left"
                        >
                          <span className="size-4 shrink-0 flex items-center justify-center text-nav-fg-3">
                            <ChevronRight className={`size-3.5 transition-transform duration-150 ${g.collapsed ? "" : "rotate-90"}`} />
                          </span>
                          <span className="truncate">{g.name}</span>
                        </button>
                        <div className="relative flex items-center shrink-0">
                          <div className="flex items-center gap-1.5 group-hover/grp:opacity-0 group-focus-within/grp:opacity-0 transition-opacity">
                            {g.collapsed && groupMentions > 0 ? (
                              <Count n={groupMentions} />
                            ) : (
                              <>
                                {g.collapsed && groupHasUnread && (
                                  <span className="size-[5px] rounded-full bg-accent shrink-0" aria-label="Has unread channels" />
                                )}
                                <span className="font-mono text-label font-medium text-nav-fg-3 tabular px-1">{items.length}</span>
                              </>
                            )}
                          </div>
                          <div className="absolute right-0 flex items-center gap-0.5 opacity-0 pointer-events-none group-hover/grp:opacity-100 group-hover/grp:pointer-events-auto group-focus-within/grp:opacity-100 group-focus-within/grp:pointer-events-auto transition-opacity">
                            <button
                              type="button"
                              title={`Rename ${g.name}`}
                              aria-label={`Rename ${g.name}`}
                              onClick={() => {
                                setEditingGroup(g);
                                setDialog("group");
                              }}
                              className="size-5 rounded-chip text-nav-fg-3 hover:bg-nav-fill-2 hover:text-nav-fg-strong flex items-center justify-center"
                            >
                              <Pencil className="size-3" />
                            </button>
                            <button
                              type="button"
                              title={`Delete ${g.name}`}
                              aria-label={`Delete ${g.name}`}
                              onClick={() =>
                                void groupAct.run(async () => {
                                  await api.deleteChannelGroup(spaceSlug, g.id);
                                  await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                                })
                              }
                              className="size-5 rounded-chip text-nav-fg-3 hover:bg-nav-fill-2 hover:text-nav-danger flex items-center justify-center"
                            >
                              <Trash2 className="size-3" />
                            </button>
                          </div>
                        </div>
                      </div>
                      {!g.collapsed && (
                        <div className="side-group-list">
                          {items.length > 0 ? (
                            items.map(renderChannelRow)
                          ) : (
                            <div className="px-2 py-1.5 text-caption text-nav-fg-3">Drag channels here</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {(ungroupedChannels.length > 0 || dragChannelID) && (() => {
                  const ungroupedMentions = ungroupedChannels.reduce((sum, c) => sum + c.mention_count, 0);
                  const ungroupedHasUnread = ungroupedChannels.some((c) => c.unread_count > 0 && c.notify_level !== "mute");
                  const isOver = dropTarget === "__ungrouped__";
                  const collapsedUnread = ungroupedCollapsed && (ungroupedMentions > 0 || ungroupedHasUnread);
                  return (
                    <div
                      onDragOver={(e) => handleGroupDragOver(e, "__ungrouped__")}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget((cur) => (cur === "__ungrouped__" ? null : cur));
                      }}
                      onDrop={(e) => handleGroupDrop(e, "")}
                      className={`rounded-control transition-colors ${isOver ? "ring-1 ring-accent bg-nav-active" : ""}`}
                    >
                      {ungroupedChannels.length > 0 ? (
                        <>
                          <div className="side-group-head" data-unread={collapsedUnread ? "true" : undefined}>
                            <button
                              type="button"
                              onClick={toggleUngroupedCollapse}
                              aria-expanded={!ungroupedCollapsed}
                              className="min-w-0 flex-1 flex items-center gap-2 text-left"
                            >
                              <span className="size-4 shrink-0 flex items-center justify-center text-nav-fg-3">
                                <ChevronRight className={`size-3.5 transition-transform duration-150 ${ungroupedCollapsed ? "" : "rotate-90"}`} />
                              </span>
                              <span className="truncate">ungrouped</span>
                            </button>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {ungroupedCollapsed && ungroupedMentions > 0 ? (
                                <Count n={ungroupedMentions} />
                              ) : (
                                <>
                                  {ungroupedCollapsed && ungroupedHasUnread && (
                                    <span className="size-[5px] rounded-full bg-accent shrink-0" aria-label="Has unread channels" />
                                  )}
                                  <span className="font-mono text-label font-medium text-nav-fg-3 tabular px-1">{ungroupedChannels.length}</span>
                                </>
                              )}
                            </div>
                          </div>
                          {!ungroupedCollapsed && (
                            <div className="side-group-list">
                              {ungroupedChannels.map(renderChannelRow)}
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="px-2 py-2 text-caption text-nav-fg-3 text-center rounded-container border border-dashed border-nav-line-strong">
                          Drop here to ungroup
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          <div>
            <SectionLabel action={canGovern ? <SectionAdd label="New agent" onClick={() => openNewAgentDialog()} /> : undefined}>
              Agents
            </SectionLabel>
            <div className="side-list">
              {agents.map(memberRow)}
              {agents.length === 0 && (
                <button
                  onClick={() => openNewAgentDialog()}
                  className="w-full h-9 px-2 rounded-container flex items-center gap-2.5 text-callout text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg"
                >
                  <span className="size-6 rounded-control border border-dashed border-nav-line-strong flex items-center justify-center">
                    <Plus className="size-3.5" />
                  </span>
                  Create your first agent
                </button>
              )}
            </div>
          </div>

          {people.length > 0 && (
            <div>
              <SectionLabel>People</SectionLabel>
              <div className="side-list">{people.map(memberRow)}</div>
            </div>
          )}
        </div>
        </div>

        {needsSetup && (
          <div className="px-3 pb-3 shrink-0">
            <button
              onClick={() => openNewAgentDialog()}
              className="w-full p-3 rounded-container bg-nav-fill hover:bg-nav-fill-2 border border-nav-line-strong border-l-2 border-l-accent text-left transition-colors"
            >
              <div className="flex items-center gap-2 text-callout font-semibold text-nav-fg-strong">
                <Sparkles className="size-4 text-accent" /> Finish setup
              </div>
              <div className="mt-2 space-y-1.5 text-footnote">
                <SetupLine done={myComputers.length > 0}>Connect a computer</SetupLine>
                <SetupLine done={agents.length > 0}>Create an agent</SetupLine>
              </div>
            </button>
          </div>
        )}

        {reconnecting && (
          <div
            role="status"
            className="h-9 px-3 border-t border-nav-line bg-nav-rail/70 flex items-center justify-between gap-2 text-footnote shrink-0 animate-fade-in"
          >
            <span className="inline-flex items-center gap-2 min-w-0 text-nav-fg-2 font-medium">
              <span className="size-1.5 rounded-full bg-nav-busy animate-breathe shrink-0" />
              <span className="min-w-0 truncate">Reconnecting…</span>
            </span>
            {desktop && <DesktopServerTrigger variant="inline" surface="nav" />}
          </div>
        )}

        <div className="h-[52px] px-3 border-t border-nav-line flex items-center gap-2.5 shrink-0">
          <button onClick={() => setMainView({ kind: "admin", tab: "settings" })} className="flex items-center gap-2.5 min-w-0 flex-1 rounded-chip p-1 -m-1 hover:bg-nav-hover">
            <MemberAvatar id={boot.current_member.id} name={boot.current_member.display_name} kind="human" size="sm" />
            <span className="min-w-0 flex-1 text-left text-callout leading-5 text-nav-fg-strong truncate">{boot.current_member.display_name}</span>
          </button>
          <button
            onClick={() => setTheme(nextThemePref(theme))}
            aria-label={`Theme: ${currentThemeMeta.label} (switch to ${currentThemeMeta.nextLabel})`}
            title={`Theme: ${currentThemeMeta.label} · Click for ${currentThemeMeta.nextLabel}`}
            className="size-8 rounded-chip shrink-0 text-nav-fg-3 hover:bg-nav-hover hover:text-nav-fg-strong flex items-center justify-center"
          >
            {theme === "system" ? <SunMoon className="size-4" /> : theme === "light" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>
          </aside>
          )}
        </div>
      </div>

      {/* Main */}
      <main
        inert={detailCoversMain || undefined}
        style={detailCoversMain ? { gridArea: "1 / 2", visibility: "hidden" } : undefined}
        data-collapsed-main-offset={desktop && sidebarCollapsed ? "true" : undefined}
        className="bg-panel flex flex-col min-w-0 min-h-0"
      >
        <div className="h-full min-h-0">
          <ErrorBoundary
            resetKey={deferredMainView.kind === "conversation" ? `c:${deferredMainView.convID}` : deferredMainView.kind === "admin" ? `a:${deferredMainView.tab}` : deferredMainView.kind}
            label="main view"
          >
            {expandedArtifactID ? (
              <Suspense fallback={null}>
                <ArtifactDetail
                  spaceSlug={spaceSlug}
                  artifactID={expandedArtifactID}
                  boot={boot}
                  mode="expanded"
                  backLabel={deferredMainView.kind === "artifacts" ? "Artifacts" : "Back"}
                  onClose={() => setExpandedArtifactID(null)}
                  onCollapse={() => {
                    const id = expandedArtifactID;
                    setExpandedArtifactID(null);
                    setDetail({ kind: "artifact", artifactID: id });
                  }}
                  onSelectTarget={(t) => {
                    setExpandedArtifactID(null);
                    setDetail(t);
                  }}
                  onReviewAgentProposal={canGovern ? openAgentProposalDialog : undefined}
                />
              </Suspense>
            ) : (
              <>
                {deferredMainView.kind === "conversation" && deferredActiveConv && (
              <ConversationView
                key={deferredActiveConv.id}
                spaceSlug={spaceSlug}
                boot={boot}
                conv={deferredActiveConv}
                focus={deferredMainView.focus}
                composerFocusNonce={composerFocusNonce}
                activeDetail={detail}
                covered={detailCoversMain}
                onOpenDetail={setDetail}
                onOpenConversation={handleOpenConversation}
                onOpenDM={handleOpenDM}
                onReviewAgentProposal={canGovern ? openAgentProposalDialog : undefined}
                onArchived={handleArchived}
                onUnarchived={handleUnarchived}
                onDeleted={handleDeleted}
              />
            )}
            {deferredMainView.kind === "inbox" && (
              <InboxView
                spaceSlug={spaceSlug}
                filter={inboxFilter}
                onFilter={setInboxFilter}
                onOpenConversation={(id) => setMainView({ kind: "conversation", convID: id })}
                onOpenDetail={setDetail}
              />
            )}
            {deferredMainView.kind === "tasks" && <TasksView spaceSlug={spaceSlug} boot={boot} filter={taskFilter} onFilter={setTaskFilter} onOpenDetail={setDetail} />}
            {deferredMainView.kind === "artifacts" && (
              <Suspense fallback={null}>
                <ArtifactsView
                  spaceSlug={spaceSlug}
                  boot={boot}
                  filter={artifactFilter}
                  onFilter={setArtifactFilter}
                  selectedArtifactID={detail?.kind === "artifact" ? detail.artifactID : undefined}
                  onOpenDetail={setDetail}
                />
              </Suspense>
            )}
            {deferredMainView.kind === "admin" && (
              <AdminPanel
                boot={boot}
                tab={deferredMainView.tab}
                onTab={(tab) => setMainView({ kind: "admin", tab })}
                onInspectAgent={(id) => setDetail({ kind: "agent", memberID: id })}
                selectedAgentID={detail?.kind === "agent" ? detail.memberID : undefined}
                onInspectHuman={(id) => setDetail({ kind: "human", memberID: id })}
                selectedHumanID={detail?.kind === "human" ? detail.memberID : undefined}
                onOpenDM={(memberID) => void openOrCreateDM(memberID)}
                onNewAgent={() => openNewAgentDialog()}
                onCopyAgent={canGovern ? (agent) => openNewAgentDialog(agent) : undefined}
                onUseTemplate={canGovern ? openNewAgentFromTemplate : undefined}
                onConnectComputer={() => {
                  setCopyAgent(null);
                  setDialog("computer");
                }}
                onOpenArchivedChannel={(conv) => setMainView({ kind: "conversation", convID: conv.id, archivedConv: conv })}
                onSpaceDeleted={onSpaceDeleted}
                theme={theme}
                onTheme={setTheme}
                onLogout={onLogout}
                updateStatus={updateStatus}
                onCheckForUpdates={checkForUpdates}
                onTriggerUpdate={() => void triggerUpdate()}
              />
            )}
              </>
            )}
          </ErrorBoundary>
        </div>
      </main>

      {/* Keep the covered view mounted so closing the detail restores its filters and scroll position. */}
      <div className="relative min-w-0 min-h-0 bg-panel" style={detailCoversMain ? { gridArea: "1 / 2" } : undefined}>
        {detail && !detailCoversMain && (
          <ResizeHandle
            label="Resize panel"
            edge="left"
            value={detailWidth}
            min={isThread ? THREAD_MIN : DETAIL_MIN}
            max={isThread ? panes.thread.max : detailIsCompact ? panes.compactDetailMax : panes.detailMax}
            onResize={(w) => {
              if (detailIsCompact) {
                panes.setCompactDetail(w);
                return;
              }
              if (detailExpanded) {
                setDetailExpanded(false);
                sidebarCollapsedBeforeExpandRef.current = null;
              }
              if (isThread) panes.setThread(w);
              else panes.setDetail(w);
            }}
            onReset={() => {
              if (detailIsCompact) {
                panes.resetCompactDetail();
                return;
              }
              if (detailExpanded) {
                setDetailExpanded(false);
                if (sidebarCollapsedBeforeExpandRef.current !== null) {
                  setSidebarCollapsed(sidebarCollapsedBeforeExpandRef.current);
                  sidebarCollapsedBeforeExpandRef.current = null;
                }
              }
              if (isThread) panes.resetThread();
              else panes.resetDetail();
            }}
          />
        )}
        {detail && (
          <div className="h-full overflow-hidden animate-slide-in" style={{ width: detailWidth }}>
            <ErrorBoundary resetKey={detailKey(detail)} label="detail panel">
              <DetailPane
                key={detailKey(detail)}
                spaceSlug={spaceSlug}
                boot={boot}
                target={detail}
                expanded={detailIsCompact ? false : detailExpanded}
                onToggleExpand={detailIsCompact || (detailCoversMain && !detailExpanded) ? undefined : toggleDetailExpanded}
                onClose={closeDetail}
                onSelectTarget={openRelatedDetail}
                onOpenConversation={(id, messageID) => {
                  if (detailCoversMain) setDetail(null);
                  handleOpenConversation(id, messageID);
                }}
                onOpenDM={handleOpenDM}
                onCopyAgent={canGovern ? openNewAgentDialog : undefined}
                onReviewAgentProposal={canGovern ? openAgentProposalDialog : undefined}
                onExpandArtifact={(artifactID) => {
                  setDetail(null);
                  setExpandedArtifactID(artifactID);
                }}
              />
            </ErrorBoundary>
          </div>
        )}
      </div>
        </>
      )}

      <NewChannelDialog
        open={dialog === "channel"}
        spaceSlug={spaceSlug}
        members={boot.members}
        currentMemberID={boot.current_member.id}
        onClose={() => setDialog(null)}
        onCreated={(id) => {
          setDialog(null);
          setMainView({ kind: "conversation", convID: id });
        }}
      />
      <ChannelGroupDialog
        open={dialog === "group"}
        spaceSlug={spaceSlug}
        group={editingGroup}
        onClose={() => {
          setDialog(null);
          setEditingGroup(null);
        }}
      />
      <NewSpaceDialog
        open={dialog === "space"}
        onClose={() => setDialog(null)}
        onCreated={(slug) => {
          setDialog(null);
          onSpaceCreated?.(slug);
        }}
      />
      <ConnectComputerModal
        open={dialog === "computer"}
        spaceSlug={spaceSlug}
        onClose={() => {
          setDialog(null);
          setCopyAgent(null);
          setAgentProposal(null);
        }}
        onConnected={() => {
          if (copyAgent || copyTemplate || agentProposal || agents.length === 0) {
            setDialog("agent");
          } else {
            setDialog(null);
          }
        }}
      />
      <Modal
        open={dialog === "agent"}
        onClose={() => {
          setDialog(null);
          setCopyAgent(null);
          setCopyTemplate(null);
          setAgentProposal(null);
        }}
        label="New agent"
        title="New agent"
        description={
          agentProposal
            ? `Proposed by ${agentProposal.proposed_by_name || "an agent"}. Review, apply a template, or edit before creating.`
            : copyAgent
              ? `Starting from ${copyAgent.display_name}'s configuration.`
              : copyTemplate
                ? `Starting from template “${copyTemplate.name}”.`
                : "A persistent teammate with its own role, memory and workspace."
        }
        width={540}
      >
        <div className="px-6 pb-6 pt-4">
          <Suspense fallback={null}>
            <AgentForm
            key={agentProposal?.message_id ?? copyAgent?.id ?? (copyTemplate ? `tpl:${copyTemplate.id}` : "new")}
            spaceSlug={spaceSlug}
            computers={myComputers}
            initialAgent={copyAgent ?? undefined}
            initialTemplate={copyTemplate ?? undefined}
            initialProposal={agentProposal ?? undefined}
            existingMembers={boot.members}
            onCreated={(agent) => {
              const fromProposal = agentProposal;
              setDialog(null);
              setCopyAgent(null);
              setCopyTemplate(null);
              setAgentProposal(null);
              if (fromProposal) {
                void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, fromProposal.conversation_id] });
                void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                setDetail({ kind: "agent", memberID: agent.id });
              } else {
                void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] }).then(() => openOrCreateDM(agent.id));
              }
            }}
            footer={(submit) => (
              <div className="flex justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setDialog(null);
                    setCopyAgent(null);
                    setCopyTemplate(null);
                    setAgentProposal(null);
                  }}
                >
                  Cancel
                </Button>
                {submit}
              </div>
            )}
          />
          </Suspense>
        </div>
      </Modal>
      <JumpDialog
        open={dialog === "jump"}
        onClose={() => setDialog(null)}
        spaceSlug={spaceSlug}
        channels={boot.conversations.filter((c) => (c.kind === "public" || c.kind === "private") && !c.archived_at)}
        members={boot.members}
        onSelectArtifactHit={(hit) => {
          setExpandedArtifactID(null);
          setDetail({ kind: "artifact", artifactID: hit.artifact_id });
        }}
        onSelectMessageHit={(hit: SearchHit) => {
          const focus = { id: hit.message_id, seq: hit.seq };
          setExpandedArtifactID(null);
          if (hit.conversation_kind === "artifact" && hit.artifact_id) {
            setDetail({ kind: "artifact", artifactID: hit.artifact_id, focus });
          } else if (hit.conversation_kind === "task" && hit.task_id) {
            setDetail({ kind: "task", taskID: hit.task_id, focus });
          } else if (hit.conversation_kind === "thread") {
            if (hit.parent_conversation_id) {
              setMainView({ kind: "conversation", convID: hit.parent_conversation_id });
            }
            setDetail({
              kind: "thread",
              threadConvID: hit.conversation_id,
              focus,
              rootMessageID: hit.root_message_id ?? "",
              parentSlug: hit.parent_slug ?? "",
            });
          } else {
            if (mobile || detailCoversMain) setDetail(null);
            setMainView({ kind: "conversation", convID: hit.conversation_id, focus });
          }
        }}
        items={dialog !== "jump" ? [] : [
          ...unreadConvIDs
            .map((id) => boot.conversations.find((c) => c.id === id))
            .filter((c): c is Conversation => Boolean(c))
            .map((c): JumpItem => {
              const peer = c.kind === "dm" ? boot.members.find((m) => m.id === c.peer_member_id) : undefined;
              const count = c.mention_count > 0 ? c.mention_count : c.unread_count;
              return {
                key: `unread:${c.id}`,
                label: c.kind === "dm" ? c.peer_display_name ?? "Direct message" : `#${c.slug ?? ""}`,
                subtitle: c.kind === "dm" ? peer?.agent?.role_text?.replace(/\s+/g, " ").trim() || undefined : c.topic || undefined,
                keywords: `unread ${c.topic ?? ""} ${peer?.agent?.role_text ?? ""}`,
                group: "Unread",
                icon:
                  c.kind === "dm" && peer ? (
                    <MemberAvatar id={peer.id} name={peer.display_name} kind={peer.kind} size="xs" state={peer.agent?.runtime_state} />
                  ) : c.kind === "private" ? (
                    <Lock className="size-4" />
                  ) : (
                    <Hash className="size-4" />
                  ),
                badge: (
                  <span
                    className={`min-w-[18px] h-[18px] px-1.5 rounded-chip font-mono text-label leading-none font-bold inline-flex items-center justify-center ${
                      c.mention_count > 0 || c.kind === "dm" ? "bg-accent text-accent-fg" : "bg-subtle text-fg-2"
                    }`}
                  >
                    {count > 99 ? "99+" : count}
                  </span>
                ),
                run: () => setMainView({ kind: "conversation", convID: c.id }),
              };
            }),
          ...recentConvIDs
            .map((id) => boot.conversations.find((c) => c.id === id))
            .filter((c): c is Conversation => Boolean(c && (c.kind === "public" || c.kind === "private" || c.kind === "dm")))
            .slice(0, 4)
            .map(
              (c): JumpItem => ({
                key: `recent:${c.id}`,
                label: c.kind === "dm" ? c.peer_display_name ?? "Direct message" : `#${c.slug ?? ""}`,
                keywords: c.topic ?? "",
                group: "Recent",
                icon: <Clock className="size-4" />,
                run: () => setMainView({ kind: "conversation", convID: c.id }),
              }),
            ),
          {
            key: "inbox",
            label: "Inbox",
            group: "Go to",
            icon: <Inbox className="size-4" />,
            badge:
              needsMe > 0 ? (
                <span className="min-w-[18px] h-[18px] px-1.5 rounded-chip font-mono text-label leading-none font-bold inline-flex items-center justify-center bg-accent text-accent-fg">
                  {needsMe > 99 ? "99+" : needsMe}
                </span>
              ) : undefined,
            run: () => setMainView({ kind: "inbox" }),
          },
          { key: "tasks", label: "Tasks", group: "Go to", icon: <CheckCircle2 className="size-4" />, run: () => setMainView({ kind: "tasks" }) },
          { key: "artifacts", label: "Artifacts", group: "Go to", icon: <FileText className="size-4" />, run: () => setMainView({ kind: "artifacts" }) },
          { key: "agents-admin", label: "Agents", keywords: "manage directory", group: "Go to", icon: <Bot className="size-4" />, run: () => setMainView({ kind: "admin", tab: "agents" }) },
          { key: "computers-admin", label: "Computers", keywords: "daemons machines", group: "Go to", icon: <Monitor className="size-4" />, run: () => setMainView({ kind: "admin", tab: "computers" }) },
          { key: "settings", label: "Settings", group: "Go to", icon: <Settings className="size-4" />, run: () => setMainView({ kind: "admin", tab: "settings" }) },
          ...channels.map((c): JumpItem => {
            const count = c.mention_count > 0 ? c.mention_count : c.notify_level !== "mute" ? c.unread_count : 0;
            return {
              key: c.id,
              label: `#${c.slug ?? ""}`,
              subtitle: c.topic || undefined,
              keywords: c.topic ?? "",
              group: "Channels",
              icon: c.kind === "private" ? <Lock className="size-4" /> : <Hash className="size-4" />,
              badge:
                count > 0 ? (
                  <span
                    className={`min-w-[18px] h-[18px] px-1.5 rounded-chip font-mono text-label leading-none font-bold inline-flex items-center justify-center ${
                      c.mention_count > 0 ? "bg-accent text-accent-fg" : "bg-subtle text-fg-2"
                    }`}
                  >
                    {count > 99 ? "99+" : count}
                  </span>
                ) : undefined,
              run: () => setMainView({ kind: "conversation", convID: c.id }),
            };
          }),
          ...[...agents, ...people].map((m): JumpItem => {
            const conv = dms.find((d) => d.peer_member_id === m.id);
            const st = m.agent?.runtime_state;
            const subtitle =
              m.kind === "agent"
                ? st === "working" || st === "error" || st === "paused"
                  ? agentStatusText(boot, m)
                  : (m.agent?.role_text ?? "").replace(/\s+/g, " ").trim() || undefined
                : undefined;
            return {
              key: m.id,
              label: m.display_name,
              subtitle,
              keywords: m.agent?.role_text ?? "",
              group: m.kind === "agent" ? "Agents" : "People",
              icon: <MemberAvatar id={m.id} name={m.display_name} kind={m.kind} size="xs" state={m.kind === "agent" ? st : undefined} />,
              badge:
                conv && conv.unread_count > 0 ? (
                  <span className="min-w-[18px] h-[18px] px-1.5 rounded-chip font-mono text-label leading-none font-bold inline-flex items-center justify-center bg-accent text-accent-fg">
                    {conv.unread_count > 99 ? "99+" : conv.unread_count}
                  </span>
                ) : undefined,
              run: () => void openOrCreateDM(m.id),
            };
          }),
          ...boot.tasks.map((t) => ({
            key: t.id,
            label: `#${t.number} ${t.title}`,
            keywords: t.channel_slug ?? "",
            group: "Tasks",
            icon: <CheckCircle2 className="size-4" />,
            run: () => setDetail({ kind: "task", taskID: t.id }),
          })),
          { key: "act:channel", label: "New channel", group: "Actions", icon: <Plus className="size-4" />, run: () => setDialog("channel") },
          {
            key: "act:group",
            label: "New channel group",
            group: "Actions",
            icon: <FolderPlus className="size-4" />,
            run: () => {
              setEditingGroup(null);
              setDialog("group");
            },
          },
          {
            key: "act:sidebar",
            label: sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
            keywords: "sidebar navigation toggle",
            group: "Actions",
            icon: sidebarCollapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />,
            shortcut: isMacPlatform() ? "⌘B" : "Ctrl+B",
            run: () => setSidebarCollapsed((v) => !v),
          },
          {
            key: "act:shortcuts",
            label: "Keyboard shortcuts",
            keywords: "keys hotkeys help",
            group: "Actions",
            icon: <Keyboard className="size-4" />,
            shortcut: isMacPlatform() ? "⌘/" : "Ctrl+/",
            run: () => setDialog("shortcuts"),
          },
          {
            key: "act:theme",
            label: `Theme: ${currentThemeMeta.label} → ${currentThemeMeta.nextLabel}`,
            keywords: "theme appearance dark light system",
            group: "Actions",
            icon: theme === "system" ? <SunMoon className="size-4" /> : theme === "light" ? <Sun className="size-4" /> : <Moon className="size-4" />,
            run: () => setTheme(nextThemePref(theme)),
          },
          {
            key: "act:reload",
            label: "Reload window",
            keywords: "refresh reload window desktop",
            group: "Actions",
            icon: <RefreshCw className="size-4" />,
            run: () => window.location.reload(),
          },
        ]}
      />
      <ShortcutsDialog open={dialog === "shortcuts"} onClose={() => setDialog(null)} />
      {ctxMenu &&
        createPortal(
          <div
            role="menu"
            aria-label={`#${ctxMenu.conv.slug} menu`}
            style={{ position: "fixed", left: ctxMenu.x, top: ctxMenu.y, width: 204 }}
            onMouseDown={(e) => e.stopPropagation()}
            className="z-50 bg-card border border-line rounded-container shadow-lg p-1 animate-pop-in"
          >
            {ctxMenu.conv.unread_count > 0 && (
              <MenuItem
                icon={<Check />}
                onSelect={() => {
                  const target = ctxMenu.conv;
                  setCtxMenu(null);
                  void groupAct.run(async () => {
                    await api.markDone(spaceSlug, target.id);
                    void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                    void qc.invalidateQueries({ queryKey: ["inbox", spaceSlug] });
                  });
                }}
              >
                Mark as read
              </MenuItem>
            )}
            <MenuItem
              icon={ctxMenu.conv.pinned ? <PinOff /> : <Pin />}
              onSelect={() => {
                const target = ctxMenu.conv;
                setCtxMenu(null);
                setChannelPinned(target, !target.pinned);
              }}
            >
              {ctxMenu.conv.pinned ? "Unpin channel" : "Pin channel"}
            </MenuItem>
            <div className="my-1 border-t border-line" />
            <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium uppercase tracking-[0.04em] text-fg-4">Notifications</div>
            {(
              [
                ["mentions", "Mentions only", <AtSign key="m" />],
                ["all", "All messages", <Bell key="a" />],
                ["mute", "Muted", <BellOff key="u" />],
              ] as const
            ).map(([level, label, icon]) => (
              <MenuItem
                key={level}
                active={(ctxMenu.conv.notify_level ?? "all") === level}
                icon={icon}
                onSelect={() => {
                  setChannelNotify(ctxMenu.conv, level);
                  setCtxMenu(null);
                }}
              >
                {label}
              </MenuItem>
            ))}
            {channelGroups.length > 0 && (
              <>
                <div className="my-1 border-t border-line" />
                <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium uppercase tracking-[0.04em] text-fg-4">Move to group</div>
                {channelGroups.map((g) => {
                  const inGroup = g.conversation_ids.includes(ctxMenu.conv.id);
                  return (
                    <MenuItem
                      key={g.id}
                      active={inGroup}
                      icon={<FolderInput />}
                      onSelect={() => {
                        const target = ctxMenu.conv;
                        setCtxMenu(null);
                        void groupAct.run(async () => {
                          await api.setConversationGroup(spaceSlug, target.id, inGroup ? "" : g.id);
                          void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                        });
                      }}
                    >
                      {g.name}
                    </MenuItem>
                  );
                })}
                {channelGroups.some((g) => g.conversation_ids.includes(ctxMenu.conv.id)) && (
                  <MenuItem
                    icon={<X />}
                    onSelect={() => {
                      const target = ctxMenu.conv;
                      setCtxMenu(null);
                      void groupAct.run(async () => {
                        await api.setConversationGroup(spaceSlug, target.id, "");
                        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                      });
                    }}
                  >
                    Remove from group
                  </MenuItem>
                )}
              </>
            )}
            <div className="my-1 border-t border-line" />
            <MenuItem
              icon={<Copy />}
              title={`Copy #${ctxMenu.conv.slug}`}
              onSelect={() => {
                const slug = ctxMenu.conv.slug ?? "";
                setCtxMenu(null);
                void navigator.clipboard?.writeText(`#${slug}`).then(() => toast(`Copied #${slug}`, "success"));
              }}
            >
              Copy channel name
            </MenuItem>
          </div>,
          document.body,
        )}
      {agentCtxMenu &&
        createPortal(
          <div
            role="menu"
            aria-label={`${agentCtxMenu.member.display_name} menu`}
            style={{ position: "fixed", left: agentCtxMenu.x, top: agentCtxMenu.y, width: 204 }}
            onMouseDown={(e) => e.stopPropagation()}
            className="z-50 bg-card border border-line rounded-container shadow-lg p-1 animate-pop-in"
          >
            <MenuItem
              icon={<MessageSquare />}
              onSelect={() => {
                const id = agentCtxMenu.member.id;
                setAgentCtxMenu(null);
                void openOrCreateDM(id);
              }}
            >
              Message {agentCtxMenu.member.display_name}
            </MenuItem>
            <MenuItem
              icon={<PanelRight />}
              onSelect={() => {
                const id = agentCtxMenu.member.id;
                setAgentCtxMenu(null);
                setDetail({ kind: "agent", memberID: id });
              }}
            >
              Inspect
            </MenuItem>
            <MenuItem
              icon={<FolderOpen />}
              onSelect={() => {
                const id = agentCtxMenu.member.id;
                setAgentCtxMenu(null);
                setDetail({ kind: "agent", memberID: id, tab: "workspace" });
              }}
            >
              Open workspace
            </MenuItem>
            <MenuItem
              icon={<Brain />}
              onSelect={() => {
                const id = agentCtxMenu.member.id;
                setAgentCtxMenu(null);
                setDetail({ kind: "agent", memberID: id, tab: "memory" });
              }}
            >
              Open memory
            </MenuItem>
            {canGovern && (
              <>
                <div className="my-1 border-t border-line" />
                {agentCtxMenu.member.agent?.runtime_state === "working" && (
                  <MenuItem
                    icon={<Square />}
                    tone="danger"
                    onSelect={() => {
                      const target = agentCtxMenu.member;
                      setAgentCtxMenu(null);
                      void groupAct.run(async () => {
                        await api.controlAgent(spaceSlug, target.id, "stop_turn");
                        void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                      });
                    }}
                  >
                    Stop turn
                  </MenuItem>
                )}
                <MenuItem
                  icon={<RefreshCw />}
                  onSelect={() => {
                    const target = agentCtxMenu.member;
                    setAgentCtxMenu(null);
                    void groupAct.run(async () => {
                      await api.controlAgent(spaceSlug, target.id, "restart");
                      toast(`Restarted ${target.display_name}`, "success");
                      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                    });
                  }}
                >
                  Restart
                </MenuItem>
                <MenuItem
                  icon={<RotateCcw />}
                  onSelect={() => {
                    const target = agentCtxMenu.member;
                    setAgentCtxMenu(null);
                    void groupAct.run(async () => {
                      await api.controlAgent(spaceSlug, target.id, "reset_session");
                      toast(`Session reset for ${target.display_name}`, "success");
                      void qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
                    });
                  }}
                >
                  Reset session
                </MenuItem>
              </>
            )}
            <div className="my-1 border-t border-line" />
            <MenuItem
              icon={<Copy />}
              onSelect={() => {
                const name = agentCtxMenu.member.display_name;
                setAgentCtxMenu(null);
                void navigator.clipboard?.writeText(`@${name}`).then(() => toast(`Copied @${name}`, "success"));
              }}
            >
              Copy @{agentCtxMenu.member.display_name}
            </MenuItem>
          </div>,
          document.body,
        )}

      {webUpdateAvailable &&
        createPortal(
          <div
            role="status"
            className="fixed bottom-[max(16px,calc(env(safe-area-inset-bottom,0px)+12px))] right-4 z-50 flex items-center gap-2.5 pl-3 pr-2 h-9 rounded-container bg-panel border border-line-strong shadow-lg text-footnote text-fg animate-fade-in"
          >
            <span className="size-2 rounded-full bg-accent shrink-0" aria-hidden />
            <span>New UI available</span>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-6 px-2.5 rounded-chip bg-accent text-accent-fg text-caption font-medium hover:opacity-90 transition-opacity"
            >
              Reload
            </button>
          </div>,
          document.body,
        )}
    </div>
    </AvatarSeedProvider>
  );
}

function SetupLine({ done, children }: { done: boolean; children: ReactNode }) {
  return (
    <div className={`flex items-center gap-2 ${done ? "text-nav-fg-3 line-through" : "text-nav-fg"}`}>
      <span className={`size-4 rounded-full flex items-center justify-center shrink-0 ${done ? "bg-work text-accent-fg" : "border border-nav-line-strong"}`}>
        {done && <svg viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="2"><path d="M2.5 6.2l2.2 2.2 4.8-4.8" /></svg>}
      </span>
      {children}
    </div>
  );
}
