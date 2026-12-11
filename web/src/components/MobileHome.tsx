import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDownUp,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Hash,
  Lock,
  Moon,
  Pencil,
  Pin,
  Plus,
  Search,
  Sun,
  SunMoon,
  X,
} from "lucide-react";
import { accentForeground, accentSwatch } from "../accent";
import {
  activityLabel,
  type BootstrapData,
  type ChannelGroup,
  type Conversation,
  type Member,
  type Space,
} from "../api";
import { isTopLayer, pushLayer, releaseLayer } from "../layers";
import type { ChannelSortPref } from "../preferences";
import type { ThemePref } from "../theme";
import { agentStatusText, MemberAvatar } from "./Avatar";
import { Menu, MenuItem } from "./ui";

const COLLAPSED_SECTIONS_KEY = "sumi.mobile.home.collapsed";
const DEFAULT_VISIBLE_CHANNELS = 6;

const SORT_LABELS: Record<ChannelSortPref, string> = {
  default: "Default order",
  unread: "Unread first",
  name: "A–Z",
};

const SORT_SHORT_LABELS: Record<ChannelSortPref, string> = {
  default: "",
  unread: "Unread",
  name: "A–Z",
};

type BuiltinSectionKey = "channels" | "agents" | "people";

function readCollapsedSections(): Record<BuiltinSectionKey, boolean> {
  try {
    const raw = window.localStorage?.getItem(COLLAPSED_SECTIONS_KEY);
    if (!raw) return { channels: false, agents: false, people: false };
    const parsed = JSON.parse(raw) as Partial<Record<BuiltinSectionKey, unknown>>;
    return {
      channels: parsed.channels === true,
      agents: parsed.agents === true,
      people: parsed.people === true,
    };
  } catch {
    return { channels: false, agents: false, people: false };
  }
}

function writeCollapsedSections(next: Record<BuiltinSectionKey, boolean>) {
  try {
    window.localStorage?.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage failures
  }
}

function isPriorityChannel(c: Conversation, draftConvIDs: Set<string>): boolean {
  return (
    Boolean(c.pinned) ||
    c.mention_count > 0 ||
    (c.unread_count > 0 && c.notify_level !== "mute") ||
    draftConvIDs.has(c.id)
  );
}

/** Keeps pinned, unread, mention, and draft channels surfaced ahead of quiet read channels when a long list is collapsed. */
export function partitionMobileChannels(
  list: Conversation[],
  draftConvIDs: Set<string>,
  limit = DEFAULT_VISIBLE_CHANNELS,
): { ordered: Conversation[]; visible: Conversation[]; hiddenCount: number } {
  if (list.length <= limit) {
    return { ordered: list, visible: list, hiddenCount: 0 };
  }
  const priority: Conversation[] = [];
  const quiet: Conversation[] = [];
  for (const c of list) {
    if (isPriorityChannel(c, draftConvIDs)) priority.push(c);
    else quiet.push(c);
  }
  const ordered = [...priority, ...quiet];
  const visibleCount = Math.max(limit, priority.length);
  return {
    ordered,
    visible: ordered.slice(0, visibleCount),
    hiddenCount: Math.max(0, ordered.length - visibleCount),
  };
}

function UnreadPill({ n }: { n: number }) {
  return (
    <span className="min-w-[20px] h-5 px-1.5 rounded-chip bg-accent text-accent-fg font-mono text-label font-bold tabular inline-flex items-center justify-center shrink-0">
      {n > 99 ? "99+" : n}
    </span>
  );
}

function SectionHeader({
  title,
  count,
  collapsed,
  onToggle,
  summary,
  actions,
}: {
  title: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  summary?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="px-1 pb-1.5 flex items-center justify-between gap-2 min-h-[30px]">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="min-w-0 flex-1 flex items-center gap-1.5 py-0.5 text-left text-caption font-semibold text-fg-3 active:text-fg transition-colors"
      >
        <ChevronRight
          className={`size-3.5 shrink-0 text-fg-4 transition-transform duration-150 ${collapsed ? "" : "rotate-90"}`}
        />
        <span className="truncate">{title}</span>
        <span className="font-mono text-label font-medium text-fg-4 tabular shrink-0">{count}</span>
        {collapsed && summary}
      </button>
      {actions && <div className="flex items-center gap-1 shrink-0">{actions}</div>}
    </div>
  );
}

export function MobileHomeView({
  boot,
  spaces,
  spaceSlug,
  onSwitchSpace,
  onNewSpace,
  theme,
  themeMeta,
  onToggleTheme,
  ungroupedChannels,
  channelGroups,
  channelByID,
  channelSort,
  onChannelSort,
  sortChannels,
  onToggleGroupCollapse,
  ungroupedCollapsed,
  onToggleUngroupedCollapse,
  agents,
  people,
  dms,
  draftConvIDs,
  canGovern,
  reconnecting,
  onOpenConversation,
  onPrefetchConversation,
  onOpenDM,
  onOpenJump,
  onNewChannel,
  onNewAgent,
}: {
  boot: BootstrapData;
  spaces: Space[];
  spaceSlug: string;
  onSwitchSpace?: (slug: string) => void;
  onNewSpace: () => void;
  theme: ThemePref;
  themeMeta: { label: string; nextLabel: string };
  onToggleTheme: () => void;
  ungroupedChannels: Conversation[];
  channelGroups: ChannelGroup[];
  channelByID: Map<string, Conversation>;
  channelSort: ChannelSortPref;
  onChannelSort: (mode: ChannelSortPref) => void;
  sortChannels: (list: Conversation[], mode: ChannelSortPref) => Conversation[];
  onToggleGroupCollapse: (g: ChannelGroup) => void;
  ungroupedCollapsed?: boolean;
  onToggleUngroupedCollapse?: () => void;
  agents: Member[];
  people: Member[];
  dms: Conversation[];
  draftConvIDs: Set<string>;
  canGovern: boolean;
  reconnecting: boolean;
  onOpenConversation: (convID: string) => void;
  onPrefetchConversation?: (convID: string) => void;
  onOpenDM: (memberID: string) => void;
  onOpenJump: () => void;
  onNewChannel: () => void;
  onNewAgent: () => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<BuiltinSectionKey, boolean>>(readCollapsedSections);
  const [localUngroupedCollapsed, setLocalUngroupedCollapsed] = useState(false);
  const [showAllChannels, setShowAllChannels] = useState(false);
  const [spaceSheetOpen, setSpaceSheetOpen] = useState(false);
  const isUngroupedCollapsed = ungroupedCollapsed ?? localUngroupedCollapsed;
  const toggleUngrouped = onToggleUngroupedCollapse ?? (() => setLocalUngroupedCollapsed((v) => !v));

  const toggleSection = (key: BuiltinSectionKey) => {
    setCollapsed((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      writeCollapsedSections(next);
      return next;
    });
  };

  const dmByPeer = useMemo(() => new Map(dms.map((d) => [d.peer_member_id, d])), [dms]);

  const channelSplit = useMemo(
    () => partitionMobileChannels(ungroupedChannels, draftConvIDs),
    [ungroupedChannels, draftConvIDs],
  );
  const displayedChannels = showAllChannels ? channelSplit.ordered : channelSplit.visible;
  const groupedChannelEntries = useMemo(
    () =>
      channelGroups.map((g) => {
        const items = sortChannels(
          g.conversation_ids.map((id) => channelByID.get(id)).filter((c): c is Conversation => Boolean(c)),
          channelSort,
        );
        return {
          group: g,
          items,
          mentions: items.reduce((sum, c) => sum + c.mention_count, 0),
          hasUnread: items.some((c) => c.unread_count > 0 && c.notify_level !== "mute"),
        };
      }),
    [channelGroups, channelByID, channelSort, sortChannels],
  );
  const ungroupedMentions = useMemo(
    () => ungroupedChannels.reduce((sum, c) => sum + c.mention_count, 0),
    [ungroupedChannels],
  );
  const ungroupedHasUnread = useMemo(
    () => ungroupedChannels.some((c) => c.unread_count > 0 && c.notify_level !== "mute"),
    [ungroupedChannels],
  );
  const totalChannelsCount = useMemo(
    () => ungroupedChannels.length + groupedChannelEntries.reduce((sum, e) => sum + e.items.length, 0),
    [ungroupedChannels.length, groupedChannelEntries],
  );
  const totalChannelsMentions = useMemo(
    () => ungroupedMentions + groupedChannelEntries.reduce((sum, e) => sum + e.mentions, 0),
    [ungroupedMentions, groupedChannelEntries],
  );
  const totalChannelsHasUnread = useMemo(
    () => ungroupedHasUnread || groupedChannelEntries.some((e) => e.hasUnread),
    [ungroupedHasUnread, groupedChannelEntries],
  );

  const agentSummary = useMemo(() => {
    let unread = 0;
    let working = 0;
    let errored = 0;
    for (const a of agents) {
      const conv = dmByPeer.get(a.id);
      if (conv) unread += conv.unread_count;
      if (a.agent?.runtime_state === "working") working++;
      if (a.agent?.runtime_state === "error") errored++;
    }
    return { unread, working, errored };
  }, [agents, dmByPeer]);

  const peopleUnread = useMemo(
    () => people.reduce((sum, p) => sum + (dmByPeer.get(p.id)?.unread_count ?? 0), 0),
    [people, dmByPeer],
  );

  const renderChannelRow = (c: Conversation, indented = false) => {
    const muted = c.notify_level === "mute";
    const hasUnread = c.unread_count > 0 && !muted;
    const hasDraft = draftConvIDs.has(c.id);
    const isPinned = Boolean(c.pinned);
    return (
      <button
        key={c.id}
        type="button"
        onPointerDown={() => onPrefetchConversation?.(c.id)}
        onClick={() => onOpenConversation(c.id)}
        className={`w-full min-h-[46px] ${indented ? "pl-7 pr-3.5" : "px-3.5"} py-2.5 flex items-center gap-2.5 text-left active:bg-hover transition-colors`}
      >
        <span
          className={`shrink-0 flex items-center justify-center [&>svg]:size-4 ${
            muted ? "text-fg-4" : hasUnread || c.mention_count > 0 ? "text-fg-2" : "text-fg-3"
          }`}
        >
          {c.kind === "private" ? <Lock /> : <Hash />}
        </span>
        <span
          className={`min-w-0 flex-1 truncate text-callout ${
            hasUnread || c.mention_count > 0
              ? "font-semibold text-fg"
              : muted
                ? "font-normal text-fg-3"
                : "font-medium text-fg"
          }`}
        >
          {c.slug}
        </span>
        {(muted || isPinned || hasDraft || c.mention_count > 0 || hasUnread) && (
          <span className="flex items-center gap-2 shrink-0">
            {muted && <BellOff className="size-3.5 text-fg-4" aria-label="Muted" />}
            {isPinned && <Pin className="size-3.5 text-fg-4" aria-label="Pinned" />}
            {hasDraft && <Pencil className="size-3.5 text-fg-4" aria-label="Has draft" />}
            {c.mention_count > 0 ? (
              <UnreadPill n={c.mention_count} />
            ) : hasUnread ? (
              <span className="size-2 rounded-full bg-accent shrink-0" aria-label="Unread" />
            ) : null}
          </span>
        )}
      </button>
    );
  };

  const renderMemberRow = (m: Member) => {
    const conv = dmByPeer.get(m.id);
    const hasUnread = Boolean(conv && conv.unread_count > 0);
    const hasDraft = Boolean(conv && draftConvIDs.has(conv.id));
    const st = m.agent?.runtime_state;
    const isAgent = m.kind === "agent";
    const statusSub = isAgent && (st === "working" || st === "error") ? agentStatusText(boot, m) : "";
    const liveAct = isAgent && st === "working" ? activityLabel(m.agent?.activity) : null;
    const secondary =
      isAgent && st === "error" && m.agent?.last_error_detail
        ? m.agent.last_error_detail
        : liveAct
          ? liveAct
          : isAgent && !statusSub
            ? (m.agent?.role_text ?? "").replace(/\s+/g, " ").trim()
            : "";

    return (
      <button
        key={m.id}
        type="button"
        onPointerDown={() => {
          if (conv) onPrefetchConversation?.(conv.id);
        }}
        onClick={() => onOpenDM(m.id)}
        className="w-full min-h-[50px] px-3.5 py-2.5 flex items-center gap-3 text-left active:bg-hover transition-colors"
      >
        <MemberAvatar
          id={m.id}
          name={m.display_name}
          kind={m.kind}
          size="sm"
          state={isAgent ? st : undefined}
          ring="var(--card)"
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2 min-w-0">
            <span className={`truncate text-callout ${hasUnread ? "font-semibold text-fg" : "font-medium text-fg"}`}>
              {m.display_name}
            </span>
            {statusSub && (
              <span
                className={`shrink-0 text-label font-medium truncate max-w-[55%] ${
                  st === "error" ? "text-danger" : "text-busy"
                }`}
              >
                {statusSub}
              </span>
            )}
          </span>
          {secondary && <span className="block mt-0.5 text-caption text-fg-3 truncate">{secondary}</span>}
        </span>
        {(hasDraft || hasUnread) && (
          <span className="flex items-center gap-2 shrink-0">
            {hasDraft && <Pencil className="size-3.5 text-fg-4" aria-label="Has draft" />}
            {conv && conv.unread_count > 0 && <UnreadPill n={conv.unread_count} />}
          </span>
        )}
      </button>
    );
  };

  const otherSpaceNeedsAttention = spaces.some((sp) => sp.slug !== spaceSlug && sp.needs_attention);
  const otherSpaceHasUnread = spaces.some((sp) => sp.slug !== spaceSlug && sp.has_unread);

  return (
    <div className="h-full flex flex-col bg-bg min-h-0">
      <header className="h-[52px] px-3.5 bg-panel border-b border-line flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0 flex-1 flex items-center">
          <button
            type="button"
            onClick={() => setSpaceSheetOpen(true)}
            aria-expanded={spaceSheetOpen}
            aria-haspopup="dialog"
            aria-label="Switch space"
            className="min-w-0 max-w-full flex items-center gap-2 h-9 px-1.5 rounded-control active:bg-hover text-fg"
          >
            <span className="relative shrink-0">
              <span
                className="size-6 rounded-chip border border-[var(--avatar-edge)] text-caption font-semibold flex items-center justify-center"
                style={{
                  background: accentSwatch(boot.space.accent),
                  color: accentForeground(boot.space.accent),
                }}
              >
                {(boot.space.name[0] ?? "S").toUpperCase()}
              </span>
              {(otherSpaceNeedsAttention || otherSpaceHasUnread) && (
                <span
                  aria-hidden
                  className={`absolute -bottom-0.5 -right-0.5 size-2 rounded-[2px] ring-2 ring-[var(--panel)] ${
                    otherSpaceNeedsAttention ? "bg-accent" : "bg-fg-3"
                  }`}
                />
              )}
            </span>
            <span className="text-subhead font-semibold truncate">{boot.space.name}</span>
            <ChevronDown className="size-4 text-fg-3 shrink-0" />
          </button>
        </div>

        <MobileSpaceSheet
          open={spaceSheetOpen}
          spaces={spaces}
          activeSlug={spaceSlug}
          onClose={() => setSpaceSheetOpen(false)}
          onSelect={(slug) => {
            setSpaceSheetOpen(false);
            if (slug !== spaceSlug) onSwitchSpace?.(slug);
          }}
          onNewSpace={() => {
            setSpaceSheetOpen(false);
            onNewSpace();
          }}
        />

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={`Theme: ${themeMeta.label} (switch to ${themeMeta.nextLabel})`}
          title={`Theme: ${themeMeta.label} · Click for ${themeMeta.nextLabel}`}
          className="size-9 rounded-control text-fg-3 active:bg-hover active:text-fg flex items-center justify-center shrink-0"
        >
          {theme === "system" ? (
            <SunMoon className="size-[18px]" />
          ) : theme === "light" ? (
            <Sun className="size-[18px]" />
          ) : (
            <Moon className="size-[18px]" />
          )}
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-3.5 pt-3 pb-6 space-y-4">
        <button
          type="button"
          onClick={onOpenJump}
          aria-label="Jump to channel or agent"
          className="w-full h-10 px-3 rounded-container bg-card border border-line active:bg-hover text-fg-3 flex items-center gap-2.5 text-footnote transition-colors"
        >
          <Search className="size-4 shrink-0 text-fg-4" />
          <span className="truncate">Jump to channel or agent…</span>
        </button>

        {/* Channels (ungrouped + collapsible channel groups) */}
        <section>
          <SectionHeader
            title="Channels"
            count={totalChannelsCount}
            collapsed={collapsed.channels}
            onToggle={() => toggleSection("channels")}
            summary={
              totalChannelsMentions > 0 ? (
                <UnreadPill n={totalChannelsMentions} />
              ) : totalChannelsHasUnread ? (
                <span className="size-2 rounded-full bg-accent shrink-0 ml-0.5" aria-label="Has unread channels" />
              ) : null
            }
            actions={
              <>
                <Menu
                  width={160}
                  align="right"
                  trigger={(open, toggle) => (
                    <button
                      type="button"
                      onClick={toggle}
                      aria-expanded={open}
                      aria-label={`Sort channels (${SORT_LABELS[channelSort]})`}
                      className={`h-7 px-2 rounded-chip flex items-center gap-1 text-caption font-medium transition-colors ${
                        open || channelSort !== "default"
                          ? "bg-card border border-line text-fg-2"
                          : "text-fg-3 active:bg-hover active:text-fg"
                      }`}
                    >
                      <ArrowDownUp className="size-3.5 shrink-0" />
                      {SORT_SHORT_LABELS[channelSort] && <span>{SORT_SHORT_LABELS[channelSort]}</span>}
                    </button>
                  )}
                >
                  {(close) => (
                    <>
                      {(["unread", "default", "name"] as const).map((mode) => (
                        <MenuItem
                          key={mode}
                          active={channelSort === mode}
                          onSelect={() => {
                            onChannelSort(mode);
                            close();
                          }}
                        >
                          {SORT_LABELS[mode]}
                        </MenuItem>
                      ))}
                    </>
                  )}
                </Menu>
                {canGovern && (
                  <button
                    type="button"
                    onClick={onNewChannel}
                    aria-label="New channel"
                    className="size-7 rounded-chip text-fg-3 active:bg-hover active:text-fg flex items-center justify-center transition-colors"
                  >
                    <Plus className="size-4" />
                  </button>
                )}
              </>
            }
          />
          {!collapsed.channels && (
            <div className="rounded-container bg-card border border-line overflow-hidden divide-y divide-line/70">
              {groupedChannelEntries.length === 0 ? (
                displayedChannels.length > 0 ? (
                  <>
                    {displayedChannels.map((c) => renderChannelRow(c))}
                    {channelSplit.hiddenCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowAllChannels((v) => !v)}
                        className="w-full min-h-[42px] px-3.5 py-2 flex items-center justify-center gap-1.5 text-footnote font-medium text-fg-3 active:bg-hover transition-colors"
                      >
                        {showAllChannels ? (
                          <>
                            <ChevronUp className="size-3.5" />
                            <span>Show fewer</span>
                          </>
                        ) : (
                          <>
                            <ChevronDown className="size-3.5" />
                            <span>Show {channelSplit.hiddenCount} more</span>
                          </>
                        )}
                      </button>
                    )}
                  </>
                ) : (
                  <div className="px-3.5 py-3 text-footnote text-fg-3">No channels yet</div>
                )
              ) : (
                <>
                  {groupedChannelEntries.map(({ group: g, items, mentions, hasUnread }) => {
                    const collapsedUnread = g.collapsed && (mentions > 0 || hasUnread);
                    return (
                      <div key={g.id}>
                        <button
                          type="button"
                          onClick={() => onToggleGroupCollapse(g)}
                          aria-expanded={!g.collapsed}
                          className={`w-full min-h-[44px] px-3.5 py-2.5 flex items-center gap-2.5 text-left transition-colors ${
                            !g.collapsed ? "bg-subtle/60" : "active:bg-hover"
                          }`}
                        >
                          <ChevronRight
                            className={`size-4 shrink-0 text-fg-4 transition-transform duration-150 ${g.collapsed ? "" : "rotate-90"}`}
                          />
                          <span
                            className={`min-w-0 flex-1 truncate text-footnote font-semibold ${
                              collapsedUnread ? "text-fg" : "text-fg-2"
                            }`}
                          >
                            {g.name}
                          </span>
                          <span className="flex items-center gap-2 shrink-0">
                            {g.collapsed && mentions > 0 ? (
                              <UnreadPill n={mentions} />
                            ) : (
                              <>
                                {g.collapsed && hasUnread && (
                                  <span className="size-2 rounded-full bg-accent shrink-0" aria-label="Has unread channels" />
                                )}
                                <span className="font-mono text-label font-medium text-fg-4 tabular">{items.length}</span>
                              </>
                            )}
                          </span>
                        </button>
                        {!g.collapsed && (
                          <div className="relative border-t border-line/70 bg-card divide-y divide-line/60 before:content-[''] before:absolute before:left-[21.5px] before:top-0 before:bottom-0 before:w-px before:bg-line">
                            {items.length > 0 ? (
                              items.map((c) => renderChannelRow(c, true))
                            ) : (
                              <div className="pl-7 pr-3.5 py-3 text-footnote text-fg-3">No channels in this group</div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {ungroupedChannels.length > 0 && (() => {
                    const collapsedUnread = isUngroupedCollapsed && (ungroupedMentions > 0 || ungroupedHasUnread);
                    return (
                      <div>
                        <button
                          type="button"
                          onClick={toggleUngrouped}
                          aria-expanded={!isUngroupedCollapsed}
                          className={`w-full min-h-[44px] px-3.5 py-2.5 flex items-center gap-2.5 text-left transition-colors ${
                            !isUngroupedCollapsed ? "bg-subtle/60" : "active:bg-hover"
                          }`}
                        >
                          <ChevronRight
                            className={`size-4 shrink-0 text-fg-4 transition-transform duration-150 ${isUngroupedCollapsed ? "" : "rotate-90"}`}
                          />
                          <span
                            className={`min-w-0 flex-1 truncate text-footnote font-semibold ${
                              collapsedUnread ? "text-fg" : "text-fg-2"
                            }`}
                          >
                            ungrouped
                          </span>
                          <span className="flex items-center gap-2 shrink-0">
                            {isUngroupedCollapsed && ungroupedMentions > 0 ? (
                              <UnreadPill n={ungroupedMentions} />
                            ) : (
                              <>
                                {isUngroupedCollapsed && ungroupedHasUnread && (
                                  <span className="size-2 rounded-full bg-accent shrink-0" aria-label="Has unread channels" />
                                )}
                                <span className="font-mono text-label font-medium text-fg-4 tabular">{ungroupedChannels.length}</span>
                              </>
                            )}
                          </span>
                        </button>
                        {!isUngroupedCollapsed && (
                          <div className="relative border-t border-line/70 bg-card divide-y divide-line/60 before:content-[''] before:absolute before:left-[21.5px] before:top-0 before:bottom-0 before:w-px before:bg-line">
                            {displayedChannels.map((c) => renderChannelRow(c, true))}
                            {channelSplit.hiddenCount > 0 && (
                              <button
                                type="button"
                                onClick={() => setShowAllChannels((v) => !v)}
                                className="w-full min-h-[42px] pl-7 pr-3.5 py-2 flex items-center justify-center gap-1.5 text-footnote font-medium text-fg-3 active:bg-hover transition-colors"
                              >
                                {showAllChannels ? (
                                  <>
                                    <ChevronUp className="size-3.5" />
                                    <span>Show fewer</span>
                                  </>
                                ) : (
                                  <>
                                    <ChevronDown className="size-3.5" />
                                    <span>Show {channelSplit.hiddenCount} more</span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </>
              )}
            </div>
          )}
        </section>

        {/* Agents */}
        <section>
          <SectionHeader
            title="Agents"
            count={agents.length}
            collapsed={collapsed.agents}
            onToggle={() => toggleSection("agents")}
            summary={
              <span className="inline-flex items-center gap-1.5 ml-0.5">
                {agentSummary.errored > 0 && (
                  <span className="size-2 rounded-full bg-dot-error shrink-0" aria-label="Agent error" />
                )}
                {agentSummary.working > 0 && (
                  <span className="size-2 rounded-full bg-dot-busy shrink-0" aria-label="Agent working" />
                )}
                {agentSummary.unread > 0 && <UnreadPill n={agentSummary.unread} />}
              </span>
            }
            actions={
              canGovern ? (
                <button
                  type="button"
                  onClick={onNewAgent}
                  aria-label="New agent"
                  className="size-7 rounded-chip text-fg-3 active:bg-hover active:text-fg flex items-center justify-center transition-colors"
                >
                  <Plus className="size-4" />
                </button>
              ) : undefined
            }
          />
          {!collapsed.agents && (
            <div className="rounded-container bg-card border border-line overflow-hidden divide-y divide-line/70">
              {agents.length > 0 ? (
                agents.map(renderMemberRow)
              ) : (
                <div className="px-3.5 py-3 text-footnote text-fg-3">No agents yet</div>
              )}
            </div>
          )}
        </section>

        {/* People */}
        {people.length > 0 && (
          <section>
            <SectionHeader
              title="People"
              count={people.length}
              collapsed={collapsed.people}
              onToggle={() => toggleSection("people")}
              summary={peopleUnread > 0 ? <UnreadPill n={peopleUnread} /> : undefined}
            />
            {!collapsed.people && (
              <div className="rounded-container bg-card border border-line overflow-hidden divide-y divide-line/70">
                {people.map(renderMemberRow)}
              </div>
            )}
          </section>
        )}
      </div>

      {reconnecting && (
        <div
          role="status"
          className="mx-3.5 mb-2.5 px-3 h-9 rounded-control bg-card border border-busy/40 text-busy flex items-center gap-2 text-footnote font-medium shrink-0"
        >
          <span className="size-2 rounded-full bg-busy animate-breathe shrink-0" />
          <span>Reconnecting…</span>
        </div>
      )}
    </div>
  );
}

function MobileSpaceSheet({
  open,
  spaces,
  activeSlug,
  onClose,
  onSelect,
  onNewSpace,
}: {
  open: boolean;
  spaces: Space[];
  activeSlug: string;
  onClose: () => void;
  onSelect: (slug: string) => void;
  onNewSpace: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const token = pushLayer(onClose);
    const onKey = (e: KeyboardEvent) => {
      if (!isTopLayer(token)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      releaseLayer(token);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true" aria-label="Switch space">
      <div className="absolute inset-0 bg-black/45 dark:bg-black/65 animate-fade-in" onClick={onClose} />
      <div className="relative w-full max-w-[520px] bg-panel border-t border-line-strong rounded-t-[16px] shadow-xl animate-rise-in pb-[max(12px,env(safe-area-inset-bottom))]">
        <div className="flex justify-center pt-2.5 pb-1">
          <span aria-hidden className="w-9 h-1 rounded-full bg-line-strong" />
        </div>

        <div className="px-4 py-2 flex items-center justify-between gap-3 border-b border-line">
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-footnote font-semibold text-fg">Spaces</span>
            <span className="font-mono text-label text-fg-4 tabular">{spaces.length}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close space switcher"
            className="size-8 rounded-chip text-fg-3 active:text-fg active:bg-hover flex items-center justify-center shrink-0"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="max-h-[60vh] overflow-y-auto scroll-thin p-2 space-y-1">
          {spaces.map((sp) => {
            const active = sp.slug === activeSlug;
            const hasAlert = !active && sp.needs_attention;
            const hasUnread = !active && !sp.needs_attention && sp.has_unread;
            return (
              <button
                key={sp.id}
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => onSelect(sp.slug)}
                className={`w-full min-h-[54px] px-3 py-2 rounded-container border flex items-center gap-3 text-left transition-colors ${
                  active
                    ? "bg-subtle border-line-strong"
                    : "border-transparent active:bg-hover"
                }`}
              >
                <span
                  className="size-8 rounded-chip border border-[var(--avatar-edge)] text-footnote font-semibold flex items-center justify-center shrink-0"
                  style={{
                    background: accentSwatch(sp.accent),
                    color: accentForeground(sp.accent),
                  }}
                >
                  {(sp.name[0] ?? "S").toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-callout ${active ? "font-semibold text-fg" : "font-medium text-fg"}`}>
                    {sp.name}
                  </span>
                  <span className="block truncate font-mono text-caption text-fg-3 mt-0.5">{sp.slug}</span>
                </span>
                <span className="shrink-0 flex items-center gap-2">
                  {active ? (
                    <Check className="size-4 text-accent" aria-label="Current space" />
                  ) : hasAlert ? (
                    <span className="size-2 rounded-[2px] bg-accent" aria-label="Unread notifications" />
                  ) : hasUnread ? (
                    <span className="size-2 rounded-[2px] bg-fg-3" aria-label="Unread messages" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>

        <div className="px-2 pt-1.5 border-t border-line">
          <button
            type="button"
            onClick={onNewSpace}
            className="w-full min-h-[46px] px-3 rounded-container flex items-center gap-3 text-left text-callout font-medium text-fg-2 active:bg-hover active:text-fg transition-colors"
          >
            <span className="size-8 rounded-chip border border-dashed border-line-strong bg-subtle/40 flex items-center justify-center text-fg-3 shrink-0">
              <Plus className="size-4" />
            </span>
            <span>New space</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
