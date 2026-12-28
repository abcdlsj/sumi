import { stripMarkdownPreview } from "../markdownPreview";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CheckCheck, Loader2, MessageSquare, PanelRight, Square } from "lucide-react";
import {
  activityIsWarning,
  activityLabel,
  formatClock,
  type AgentReadProgress,
  type BootstrapData,
  type Member,
  type Message,
} from "../api";
import { agentFocus, agentStatusText, MemberAvatar, stateLabel, StatusDot } from "./Avatar";
import type { DetailTarget } from "./DetailPane";
import { Badge, useFloatingPosition } from "./ui";

const MAX_READ_NAMES = 3;

/**
 * Shared popover listing working agents with their live focus conversation/task and tool activity.
 */
export function WorkingAgentsPopover({
  boot,
  agents,
  open,
  triggerRef,
  align = "right",
  onClose,
  onOpenConversation,
  onOpenDetail,
  onStopAgent,
  stoppingIDs,
}: {
  boot: BootstrapData;
  agents: Member[];
  open: boolean;
  triggerRef: React.RefObject<HTMLElement | null>;
  align?: "left" | "right";
  onClose: () => void;
  onOpenConversation?: (convID: string) => void;
  onOpenDetail: (t: DetailTarget) => void;
  onStopAgent?: (agentID: string) => void;
  stoppingIDs?: ReadonlySet<string>;
}) {
  const [localStopping, setLocalStopping] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setLocalStopping((prev) => {
      if (prev.size === 0) return prev;
      const activeIDs = new Set(agents.map((a) => a.id));
      let changed = false;
      const next = new Set(prev);
      for (const id of prev) {
        if (!activeIDs.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [agents]);
  const popRef = useRef<HTMLDivElement | null>(null);
  const style = useFloatingPosition(open, triggerRef, popRef, { align, width: 300, maxHeight: 340 });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose, triggerRef]);

  if (!open || agents.length === 0) return null;

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-label="Working now"
      style={style}
      className="z-50 bg-card border border-line rounded-container shadow-lg overflow-hidden animate-pop-in"
    >
      <div className="h-9 px-3 border-b border-line flex items-center justify-between text-caption font-semibold text-fg-2">
        <span>Working now</span>
        <span className="tabular font-mono text-fg-4">{agents.length}</span>
      </div>
      <div className="max-h-[296px] overflow-y-auto scroll-thin p-1 space-y-0.5">
        {agents.map((a) => {
          const focus = agentFocus(boot, a);
          const act = activityLabel(a.agent?.activity);
          return (
            <div key={a.id} className="rounded-container hover:bg-subtle p-2 flex items-start gap-2.5 transition-colors">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenDetail({ kind: "agent", memberID: a.id });
                }}
                className="shrink-0 mt-0.5"
                aria-label={`Inspect ${a.display_name}`}
              >
                <MemberAvatar id={a.id} name={a.display_name} kind="agent" size="sm" state={a.agent?.runtime_state} ring="var(--card)" />
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      if (focus?.taskID) onOpenDetail({ kind: "task", taskID: focus.taskID });
                      else if (focus?.convID && onOpenConversation) onOpenConversation(focus.convID);
                      else onOpenDetail({ kind: "agent", memberID: a.id });
                    }}
                    className="text-callout font-semibold text-fg hover:underline underline-offset-2 truncate text-left"
                  >
                    {a.display_name}
                  </button>
                  <div className="flex items-center gap-0.5 shrink-0">
                    {onStopAgent && (
                      <button
                        type="button"
                        disabled={Boolean(stoppingIDs?.has(a.id) || localStopping.has(a.id))}
                        onClick={() => {
                          setLocalStopping((prev) => {
                            const next = new Set(prev);
                            next.add(a.id);
                            return next;
                          });
                          onStopAgent(a.id);
                        }}
                        title={stoppingIDs?.has(a.id) || localStopping.has(a.id) ? `Stopping ${a.display_name}…` : `Stop ${a.display_name}`}
                        aria-label={`Stop ${a.display_name}`}
                        className="size-6 rounded-chip text-fg-4 hover:text-danger hover:bg-hover disabled:opacity-60 flex items-center justify-center shrink-0"
                      >
                        {stoppingIDs?.has(a.id) || localStopping.has(a.id) ? (
                          <Loader2 className="size-3 animate-spin text-danger" />
                        ) : (
                          <Square className="size-2.5 fill-current" />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenDetail({ kind: "agent", memberID: a.id });
                      }}
                      title={`Inspect ${a.display_name}`}
                      aria-label={`Inspect ${a.display_name}`}
                      className="size-6 rounded-chip text-fg-4 hover:text-fg hover:bg-hover flex items-center justify-center shrink-0"
                    >
                      <PanelRight className="size-3.5" />
                    </button>
                  </div>
                </div>
                {focus && (
                  <div className="text-caption text-fg-3 truncate">in {focus.label}</div>
                )}
                {act && (
                  <div
                    title={act}
                    className={`mt-0.5 font-mono text-caption truncate ${activityIsWarning(a.agent?.activity) ? "text-warm" : "text-busy"}`}
                  >
                    {act}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}

/** Maps each rendered text message id to the agents whose read watermark stops on that message (excluding the author). */
export function buildAgentReadMap(
  messages: Message[] | undefined,
  agentReads: AgentReadProgress[] | undefined,
  members: Member[],
): Map<string, Member[]> {
  const map = new Map<string, Member[]>();
  if (!messages || messages.length === 0 || !agentReads || agentReads.length === 0) return map;
  // Receipts only ever sit under the conversation's last text message.
  let last: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].kind === "text") {
      last = messages[i];
      break;
    }
  }
  if (!last) return map;
  const byID = new Map(members.map((m) => [m.id, m]));
  const readers: Member[] = [];
  for (const r of agentReads) {
    const member = byID.get(r.member_id);
    if (!member || member.kind !== "agent" || member.id === last.author_member_id) continue;
    if (r.read_seq >= last.seq) readers.push(member);
  }
  if (readers.length > 0) map.set(last.id, readers);
  return map;
}

/** Quiet trailing read line under the newest message each agent has read. */
export function AgentReadReceipts({
  agents,
  boot,
  onSelectAgent,
}: {
  agents?: Member[];
  boot: BootstrapData;
  onSelectAgent?: (memberID: string) => void;
}) {
  if (!agents || agents.length === 0) return null;
  const shown = agents.slice(0, MAX_READ_NAMES);
  const overflow = agents.length - shown.length;
  const label = agents
    .map((a) => {
      const st = a.agent?.runtime_state;
      return st === "working" ? `${a.display_name} (${agentStatusText(boot, a)})` : a.display_name;
    })
    .join(", ");

  return (
    <div
      data-testid="agent-read-receipts"
      title={`Read by ${label}`}
      aria-label={`Read by ${label}`}
      className="mt-0.5 flex items-center justify-end gap-1 text-label leading-4 text-fg-4 select-none"
    >
      <CheckCheck className="size-3 shrink-0 opacity-75" aria-hidden />
      <span className="inline-flex items-center flex-wrap justify-end gap-x-1">
        {shown.map((a, idx) => (
          <span key={a.id} className="inline-flex items-center">
            <button
              type="button"
              onClick={() => onSelectAgent?.(a.id)}
              title={
                a.agent?.runtime_state === "working"
                  ? `Read up to here · ${a.display_name} (${agentStatusText(boot, a)})`
                  : `Read up to here · ${a.display_name}`
              }
              className="hover:text-fg-2 transition-colors"
            >
              {a.display_name}
            </button>
            {idx < shown.length - 1 && <span>,</span>}
          </span>
        ))}
        {overflow > 0 && <span className="tabular">+{overflow}</span>}
      </span>
    </div>
  );
}

/** Lightweight hover preview card for an agent or human without replacing the open DetailPane. */
export function agentModelBadge(member: Member): { label: string; tooltip: string } | null {
  if (member.kind !== "agent" || !member.agent) return null;
  const cfg = member.agent.driver_config;
  const runtimeModel = member.agent.runtime_model?.trim() || "";
  if (member.agent.driver_kind === "builtin") {
    const model = runtimeModel || cfg?.model?.trim();
    return {
      label: model || "Model API",
      tooltip: model ? `Model API · ${model}` : "Model API",
    };
  }
  const provider = cfg?.provider?.trim() || "acp";
  const cmd = cfg?.command?.filter(Boolean) ?? [];
  if (provider === "agy") {
    const model = runtimeModel || cfg?.agy_model?.trim();
    return {
      label: model || "agy",
      tooltip: ["agy", model, cfg?.agy_effort?.trim(), cmd.length > 0 ? cmd.join(" ") : ""].filter(Boolean).join(" · "),
    };
  }
  if (provider === "codex") {
    const model = runtimeModel || cfg?.codex_model?.trim();
    if (model) {
      return {
        label: model,
        tooltip: ["codex", model, cfg?.codex_effort?.trim(), cmd.length > 0 ? cmd.join(" ") : ""].filter(Boolean).join(" · "),
      };
    }
    if (cmd.length >= 2 && cmd[0] === "ak") {
      return {
        label: cmd[1],
        tooltip: ["codex", cfg?.codex_effort?.trim(), cmd.join(" ")].filter(Boolean).join(" · "),
      };
    }
    return {
      label: "codex",
      tooltip: ["codex", cfg?.codex_effort?.trim(), cmd.length > 0 ? cmd.join(" ") : ""].filter(Boolean).join(" · "),
    };
  }
  if (provider === "claude") {
    const model = runtimeModel || cfg?.claude_model?.trim();
    return {
      label: model || "claude",
      tooltip: ["claude", model, cfg?.claude_effort?.trim(), cmd.length > 0 ? cmd.join(" ") : ""].filter(Boolean).join(" · "),
    };
  }
  if (provider === "pi") {
    const rawModel = runtimeModel || cfg?.pi_model?.trim() || "";
    const shortModel = rawModel.includes("/") ? rawModel.slice(rawModel.lastIndexOf("/") + 1) : rawModel;
    const detail = [cfg?.pi_provider?.trim(), rawModel].filter(Boolean).join(" / ");
    return {
      label: shortModel || "pi",
      tooltip: ["pi", detail, cmd.length > 0 ? cmd.join(" ") : ""].filter(Boolean).join(" · "),
    };
  }
  if (runtimeModel) {
    return {
      label: runtimeModel,
      tooltip: cmd.length > 0 ? `${provider} · ${cmd.join(" ")}` : provider,
    };
  }
  if (cmd.length >= 2 && cmd[0] === "ak") {
    return {
      label: cmd[1],
      tooltip: `${provider} · ${cmd.join(" ")}`,
    };
  }
  return {
    label: provider,
    tooltip: cmd.length > 0 ? `${provider} · ${cmd.join(" ")}` : provider,
  };
}

export function MemberHoverCard({
  boot,
  member,
  onInspect,
  onMessage,
  children,
}: {
  boot: BootstrapData;
  member?: Member;
  onInspect?: (member: Member) => void;
  onMessage?: (memberID: string) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const style = useFloatingPosition(open, triggerRef, cardRef, { align: "left", width: 272, maxHeight: 220 });

  useEffect(() => {
    return () => {
      if (openTimer.current) window.clearTimeout(openTimer.current);
      if (closeTimer.current) window.clearTimeout(closeTimer.current);
    };
  }, []);

  if (!member) return <>{children}</>;

  const scheduleOpen = () => {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    if (open) return;
    openTimer.current = window.setTimeout(() => setOpen(true), 320);
  };

  const scheduleClose = () => {
    if (openTimer.current) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    closeTimer.current = window.setTimeout(() => setOpen(false), 160);
  };

  const ag = member.agent;
  const st = ag?.runtime_state;
  const focus = ag ? agentFocus(boot, member) : null;
  const act = ag ? activityLabel(ag.activity) : null;
  const modelBadge = agentModelBadge(member);
  const isSelf = member.id === boot.current_member.id;

  return (
    <>
      <span
        ref={triggerRef}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        className="inline-flex items-center"
      >
        {children}
      </span>
      {open &&
        createPortal(
          <div
            ref={cardRef}
            role="tooltip"
            onMouseEnter={scheduleOpen}
            onMouseLeave={scheduleClose}
            style={style}
            className="z-50 p-3 rounded-container bg-card border border-line shadow-lg animate-pop-in"
          >
            <div className="flex items-start gap-2.5">
              <MemberAvatar id={member.id} name={member.display_name} kind={member.kind} size="md" state={st} ring="var(--card)" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <div className="text-callout font-semibold text-fg truncate">{member.display_name}</div>
                  {modelBadge && (
                    <span
                      title={modelBadge.tooltip}
                      className="shrink-0 max-w-[140px] truncate rounded-[5px] bg-subtle border border-line px-1.5 py-[1px] font-mono text-[11px] leading-[16px] text-fg-3"
                    >
                      {modelBadge.label}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 flex-wrap">
                  {member.kind === "agent" ? (
                    <Badge tone={st === "idle" ? "online" : st === "working" ? "busy" : st === "error" ? "danger" : "neutral"}>
                      <StatusDot state={st} size={6} ring="transparent" />
                      {stateLabel(st)}
                    </Badge>
                  ) : (
                    <Badge className="capitalize">{member.access_level}</Badge>
                  )}
                </div>
              </div>
            </div>
            {ag?.role_text && (
              <p className="mt-2 text-footnote text-fg-2 line-clamp-2 leading-snug font-body">{ag.role_text}</p>
            )}
            {st === "working" && (focus || act) && (
              <div className="mt-2 px-2 py-1.5 rounded-control bg-busy-soft/60 text-caption">
                {focus && <div className="text-fg-2 truncate">Working in <span className="font-medium text-fg">{focus.label}</span></div>}
                {act && <div className="font-mono text-label text-busy truncate">{act}</div>}
              </div>
            )}
            {(onInspect || (onMessage && !isSelf)) && (
              <div className="mt-2.5 pt-2 border-t border-line flex items-center gap-1.5">
                {onInspect && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onInspect(member);
                    }}
                    className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-caption font-medium text-fg-2 hover:text-fg inline-flex items-center gap-1.5 transition-colors"
                  >
                    <PanelRight className="size-3.5" />
                    Inspect
                  </button>
                )}
                {onMessage && !isSelf && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onMessage(member.id);
                    }}
                    className="h-7 px-2.5 rounded-control bg-subtle hover:bg-hover text-caption font-medium text-fg-2 hover:text-fg inline-flex items-center gap-1.5 transition-colors"
                  >
                    <MessageSquare className="size-3.5" />
                    Message
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * Slim right-edge tick rail inside ThreadDetail marking human messages (plus root)
 * so long agent replies never bury what humans asked.
 */
export function ThreadOutlineRail({
  messages,
  selfID,
  onJump,
}: {
  messages: Message[];
  selfID: string;
  onJump: (messageID: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const items = useMemo(
    () =>
      messages.filter((m, idx) => m.kind === "text" && (idx === 0 || m.author_kind === "human")),
    [messages],
  );

  useEffect(() => {
    return () => {
      if (closeTimer.current) window.clearTimeout(closeTimer.current);
    };
  }, []);

  if (items.length < 2) return null;

  const enter = () => {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setOpen(true);
  };
  const leave = () => {
    closeTimer.current = window.setTimeout(() => setOpen(false), 140);
  };

  return (
    <div
      data-testid="thread-outline-rail"
      onMouseEnter={enter}
      onMouseLeave={leave}
      className="absolute right-1.5 top-1/2 -translate-y-1/2 z-20 flex items-center"
    >
      {open && (
        <div
          role="navigation"
          aria-label="Thread outline"
          className="mr-1.5 w-[240px] max-h-[280px] overflow-y-auto scroll-thin rounded-container bg-card border border-line shadow-lg p-1.5 animate-pop-in"
        >
          <div className="px-2 py-1 text-label font-semibold uppercase tracking-[0.04em] text-fg-4">
            Thread outline ({items.length})
          </div>
          {items.map((m) => {
            const preview = stripMarkdownPreview(m.body_markdown).slice(0, 80) || "(attachment)";
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onJump(m.id);
                }}
                className="w-full px-2 py-1.5 rounded-control hover:bg-hover text-left transition-colors block"
              >
                <div className="flex items-center justify-between gap-2 text-caption">
                  <span className="font-semibold text-fg truncate">{m.author_display_name}</span>
                  <span className="tabular text-fg-4 shrink-0">{formatClock(m.created_at)}</span>
                </div>
                <div className="text-caption text-fg-3 truncate">{preview}</div>
              </button>
            );
          })}
        </div>
      )}
      <button
        type="button"
        aria-label="Thread outline"
        onClick={() => setOpen((v) => !v)}
        className="py-2 px-1 flex flex-col items-end gap-1.5 rounded-control hover:bg-subtle/80 transition-colors"
      >
        {items.slice(0, 18).map((m) => {
          const own = m.author_member_id === selfID;
          return (
            <span
              key={m.id}
              className={`block h-[2.5px] rounded-full transition-all ${
                own ? "w-3.5 bg-fg-2" : "w-2.5 bg-line-strong"
              }`}
            />
          );
        })}
      </button>
    </div>
  );
}
