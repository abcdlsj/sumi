import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Bookmark, Check, ChevronDown, Copy, Search } from "lucide-react";
import {
  agentDriverSummary,
  buildApplyDriverPayload,
  extensionsSummary,
  hasExtensionsConfig,
  sameDriverConfig,
  templateDriverSummary,
  type AgentTemplate,
} from "../agentTemplates";
import { api, type Member } from "../api";
import { useSpellCheckAttr } from "../preferences";
import { MemberAvatar } from "./Avatar";
import { Button, Modal, MultiSelectList, useFloatingPosition, useToast } from "./ui";

export type ConfigCopyScope = "driver" | "extensions";

/**
 * Compact inline popover that lets the user copy a scoped configuration
 * (Driver or Skills & MCP) from either a saved Template or an existing Agent.
 */
export function ConfigSourcePicker({
  scope,
  agents,
  templates,
  onPickAgent,
  onPickTemplate,
  label = "Copy from…",
  ariaLabel,
  align = "right",
  activeKey,
  disabled = false,
}: {
  scope: ConfigCopyScope;
  agents: Member[];
  templates: AgentTemplate[];
  onPickAgent: (agent: Member) => void;
  onPickTemplate: (template: AgentTemplate) => void;
  label?: string;
  ariaLabel?: string;
  align?: "left" | "right";
  activeKey?: string;
  disabled?: boolean;
}) {
  const spellCheck = useSpellCheckAttr();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const eligibleTemplates = useMemo(() => {
    if (scope === "driver") return templates;
    return templates.filter((t) => t.driver_kind === "acp" && hasExtensionsConfig(t.driver_config));
  }, [scope, templates]);

  const eligibleAgents = useMemo(() => {
    const active = agents.filter((m) => m.kind === "agent" && m.agent);
    if (scope === "driver") return active;
    return active.filter((m) => m.agent?.driver_kind === "acp" && hasExtensionsConfig(m.agent.driver_config));
  }, [scope, agents]);

  const totalCount = eligibleTemplates.length + eligibleAgents.length;
  const searchable = totalCount > 5;

  const filteredTemplates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return eligibleTemplates;
    return eligibleTemplates.filter((t) => {
      const summary = scope === "driver" ? templateDriverSummary(t) : extensionsSummary(t.driver_config);
      return t.name.toLowerCase().includes(q) || summary.toLowerCase().includes(q);
    });
  }, [eligibleTemplates, query, scope]);

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return eligibleAgents;
    return eligibleAgents.filter((m) => {
      const summary = scope === "driver" ? agentDriverSummary(m) : extensionsSummary(m.agent?.driver_config);
      return m.display_name.toLowerCase().includes(q) || summary.toLowerCase().includes(q);
    });
  }, [eligibleAgents, query, scope]);

  const floatingStyle = useFloatingPosition(open, triggerRef, menuRef, { align, width: 300, maxHeight: 340 });

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (searchable) {
      window.setTimeout(() => searchRef.current?.focus(), 0);
    }
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (totalCount === 0) return null;

  const hasResults = filteredTemplates.length > 0 || filteredAgents.length > 0;

  return (
    <div className="relative inline-flex shrink-0">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel ?? label}
        onClick={() => setOpen((v) => !v)}
        className={`h-6 px-2 rounded-chip text-caption font-medium inline-flex items-center gap-1 transition-colors disabled:opacity-45 ${
          open ? "bg-hover text-fg" : "text-fg-3 hover:text-fg hover:bg-hover"
        }`}
      >
        <Copy className="size-3 shrink-0" />
        <span>{label}</span>
        <ChevronDown className={`size-3 shrink-0 transition-transform duration-100 ${open ? "rotate-180" : ""}`} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={ariaLabel ?? label}
            style={floatingStyle}
            className="z-50 bg-card border border-line rounded-container shadow-lg p-1 animate-pop-in"
          >
            {searchable && (
              <div className="relative px-1 pb-1.5">
                <Search className="size-3.5 text-fg-4 absolute left-3 top-[9px] pointer-events-none" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={scope === "driver" ? "Filter templates or agents…" : "Filter agents…"}
                  spellCheck={spellCheck}
                  className="w-full h-8 pl-7 pr-2.5 rounded-chip bg-subtle border border-line text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent"
                />
              </div>
            )}
            <div className="max-h-[260px] overflow-y-auto scroll-thin space-y-0.5">
              {!hasResults ? (
                <div className="px-2.5 py-3 text-center text-footnote text-fg-3">No matches</div>
              ) : (
                <>
                  {filteredTemplates.length > 0 && (
                    <div>
                      <div className="px-2 pt-1 pb-0.5 text-label font-semibold uppercase tracking-[0.05em] text-fg-4">
                        Templates
                      </div>
                      {filteredTemplates.map((tpl) => {
                        const summary = scope === "driver" ? templateDriverSummary(tpl) : extensionsSummary(tpl.driver_config);
                        const isActive = activeKey === `tpl:${tpl.id}`;
                        return (
                          <button
                            key={tpl.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              onPickTemplate(tpl);
                              setOpen(false);
                              triggerRef.current?.focus();
                            }}
                            className="w-full px-2 py-1.5 rounded-chip flex items-center gap-2 text-left hover:bg-hover transition-colors"
                          >
                            <span className="size-[18px] shrink-0 flex items-center justify-center text-fg-3">
                              <Bookmark className="size-3.5" />
                            </span>
                            <span className="min-w-0 flex-1 truncate text-footnote font-medium text-fg">{tpl.name}</span>
                            {summary && (
                              <span className="shrink-0 max-w-[140px] truncate font-mono text-label text-fg-4" title={summary}>
                                {summary}
                              </span>
                            )}
                            {isActive && <Check className="size-3.5 text-accent shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {filteredTemplates.length > 0 && filteredAgents.length > 0 && (
                    <div className="my-1 border-t border-line" />
                  )}
                  {filteredAgents.length > 0 && (
                    <div>
                      <div className="px-2 pt-1 pb-0.5 text-label font-semibold uppercase tracking-[0.05em] text-fg-4">
                        Agents
                      </div>
                      {filteredAgents.map((m) => {
                        const summary = scope === "driver" ? agentDriverSummary(m) : extensionsSummary(m.agent?.driver_config);
                        const isActive = activeKey === `agent:${m.id}`;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              onPickAgent(m);
                              setOpen(false);
                              triggerRef.current?.focus();
                            }}
                            className="w-full px-2 py-1.5 rounded-chip flex items-center gap-2 text-left hover:bg-hover transition-colors"
                          >
                            <span className="shrink-0 flex items-center">
                              <MemberAvatar
                                id={m.id}
                                name={m.display_name}
                                kind="agent"
                                size="xs"
                                avatarSeed={m.agent?.avatar_seed}
                                state={m.agent?.runtime_state}
                              />
                            </span>
                            <span className="min-w-0 flex-1 truncate text-footnote font-medium text-fg">{m.display_name}</span>
                            {summary && (
                              <span className="shrink-0 max-w-[140px] truncate font-mono text-label text-fg-4" title={summary}>
                                {summary}
                              </span>
                            )}
                            {isActive && <Check className="size-3.5 text-accent shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

export type ApplyDriverSource =
  | { kind: "agent"; member: Member }
  | { kind: "template"; template: AgentTemplate };

/** Modal for applying an agent's or template's driver settings to one or more agents in the space. */
export function ApplyDriverDialog({
  open,
  onClose,
  spaceSlug,
  source,
  agents,
  onApplied,
}: {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  source: ApplyDriverSource | null;
  agents: Member[];
  onApplied?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [selectedIDs, setSelectedIDs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const targets = useMemo(() => {
    const list = agents.filter((m) => m.kind === "agent" && m.agent);
    if (source?.kind === "agent") {
      return list.filter((m) => m.id !== source.member.id);
    }
    return list;
  }, [agents, source]);

  useEffect(() => {
    if (open) {
      setSelectedIDs([]);
      setBusy(false);
    }
  }, [open, source]);

  if (!source) return null;

  const sourceName = source.kind === "agent" ? `@${source.member.display_name}` : `“${source.template.name}”`;
  const sourceKind = source.kind === "agent" ? (source.member.agent?.driver_kind ?? "acp") : source.template.driver_kind;
  const sourceCfg = source.kind === "agent" ? source.member.agent?.driver_config : source.template.driver_config;
  const sourceSummary =
    source.kind === "agent"
      ? agentDriverSummary(source.member)
      : templateDriverSummary(source.template);

  const differentIDs = targets
    .filter((m) => !sameDriverConfig(m.agent?.driver_kind ?? "acp", m.agent?.driver_config, sourceKind, sourceCfg))
    .map((m) => m.id);

  async function apply() {
    if (!source || selectedIDs.length === 0 || busy) return;
    setBusy(true);
    try {
      const selectedTargets = targets.filter((m) => selectedIDs.includes(m.id));
      const results = await Promise.allSettled(
        selectedTargets.map((target) => {
          const { driverKind, driverConfig } = buildApplyDriverPayload(source, target);
          return api.updateAgentDriver(spaceSlug, target.id, driverKind, driverConfig);
        }),
      );
      const okCount = results.filter((r) => r.status === "fulfilled").length;
      const failCount = results.length - okCount;
      await qc.invalidateQueries({ queryKey: ["bootstrap", spaceSlug] });
      onApplied?.();
      if (failCount === 0) {
        toast(`Applied driver to ${okCount} ${okCount === 1 ? "agent" : "agents"}`, "success");
        onClose();
      } else if (okCount > 0) {
        toast(`Updated ${okCount} agents; ${failCount} failed`, "error");
        onClose();
      } else {
        const firstErr = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        const msg = firstErr?.reason instanceof Error ? firstErr.reason.message : "Failed to apply driver";
        toast(msg, "error");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      label="Apply driver to agents"
      title="Apply driver to agents"
      description={`Copy driver settings from ${sourceName} to selected agents.`}
      width={500}
    >
      <div className="px-6 pb-6 pt-4 space-y-4">
        <div className="rounded-container border border-line bg-subtle/50 px-3 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {source.kind === "agent" ? (
              <MemberAvatar
                id={source.member.id}
                name={source.member.display_name}
                kind="agent"
                size="xs"
                avatarSeed={source.member.agent?.avatar_seed}
                state={source.member.agent?.runtime_state}
              />
            ) : (
              <span className="size-5 rounded-chip bg-card border border-line text-fg-3 flex items-center justify-center shrink-0">
                <Bookmark className="size-3" />
              </span>
            )}
            <span className="text-footnote font-semibold text-fg truncate">
              {source.kind === "agent" ? source.member.display_name : source.template.name}
            </span>
          </div>
          <span className="font-mono text-footnote text-fg-2 truncate shrink-0" title={sourceSummary}>
            {sourceSummary}
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-footnote font-medium text-fg-2">
              {selectedIDs.length > 0 ? `Target agents (${selectedIDs.length})` : "Target agents"}
            </span>
            {targets.length > 0 && (
              <div className="flex items-center gap-2.5 text-caption">
                {differentIDs.length > 0 && differentIDs.length < targets.length && (
                  <button
                    type="button"
                    onClick={() => setSelectedIDs(differentIDs)}
                    className="text-fg-3 hover:text-fg transition-colors"
                  >
                    Select different ({differentIDs.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedIDs(selectedIDs.length === targets.length ? [] : targets.map((m) => m.id))}
                  className="text-fg-3 hover:text-fg transition-colors"
                >
                  {selectedIDs.length === targets.length ? "Clear" : "Select all"}
                </button>
              </div>
            )}
          </div>
          <MultiSelectList
            values={selectedIDs}
            onChange={setSelectedIDs}
            searchPlaceholder="Filter agents…"
            emptyText="No other agents in this space."
            options={targets.map((m) => {
              const curSummary = agentDriverSummary(m);
              const isSame = sameDriverConfig(m.agent?.driver_kind ?? "acp", m.agent?.driver_config, sourceKind, sourceCfg);
              return {
                value: m.id,
                label: m.display_name,
                description: isSame ? `${curSummary} (same)` : `${curSummary} → ${sourceSummary}`,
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
                trailing: isSame ? "Same" : undefined,
              };
            })}
          />
        </div>

        <p className="text-caption text-fg-3 leading-snug">
          Only updates Driver settings — each agent keeps its Role, Skills &amp; MCP, and saved API key. Selected agents will restart.
        </p>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" loading={busy} disabled={selectedIDs.length === 0} onClick={() => void apply()}>
            {selectedIDs.length > 0
              ? `Apply to ${selectedIDs.length} ${selectedIDs.length === 1 ? "agent" : "agents"}`
              : "Apply driver"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
