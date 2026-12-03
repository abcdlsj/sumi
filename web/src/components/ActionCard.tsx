import { useState } from "react";
import { Bot, Check, CheckCircle2, Sparkles, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  api,
  type ActionCardPayload,
  type AgentCreateCardParams,
  type AgentCreateCardResult,
  type AgentCreateProposal,
  type CommandPanelInput,
  type CommandPanelParams,
  type CommandPanelResult,
  type Message,
} from "../api";
import { Badge, Button, Segmented, useAction } from "./ui";

/** Parses a generic action_card message payload; returns null for malformed or non-card payloads. */
export function parseActionCard(raw?: string): ActionCardPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActionCardPayload>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.card_type !== "string" || typeof parsed.status !== "string") {
      return null;
    }
    return {
      version: typeof parsed.version === "number" ? parsed.version : 1,
      card_type: parsed.card_type,
      status: parsed.status,
      title: typeof parsed.title === "string" && parsed.title ? parsed.title : parsed.card_type,
      description: typeof parsed.description === "string" ? parsed.description : undefined,
      params: parsed.params,
      result: parsed.result,
      executed_by_member_id: parsed.executed_by_member_id,
      executed_by_name: parsed.executed_by_name,
      executed_at: parsed.executed_at,
    };
  } catch {
    return null;
  }
}

export function isActionCardMessage(m: Pick<Message, "kind" | "action_kind">): boolean {
  return m.kind === "action" && m.action_kind === "action_card";
}

function driverSummary(params: AgentCreateCardParams): string {
  if (params.driver_kind === "acp") {
    const p = params.driver_config?.provider;
    return p ? `ACP · ${p}` : "ACP";
  }
  if (params.driver_kind === "builtin") {
    return params.driver_config?.model ? `Model API · ${params.driver_config.model}` : "Model API";
  }
  return "";
}

function formatReceiptTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, i) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code
        key={i}
        className="font-mono text-[11.5px] text-fg bg-subtle border border-line rounded-chip px-1.5 py-px whitespace-nowrap"
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

function initialPanelValues(inputs?: CommandPanelInput[]): Record<string, string | boolean> {
  const vals: Record<string, string | boolean> = {};
  for (const inp of inputs ?? []) {
    if (inp.kind === "toggle") {
      vals[inp.id] = Boolean(inp.default_bool);
    } else if (inp.kind === "select") {
      vals[inp.id] = inp.default || inp.options?.[0]?.value || "";
    }
  }
  return vals;
}

function CommandPanelCard({
  spaceSlug,
  message,
  card,
}: {
  spaceSlug: string;
  message: Message;
  card: ActionCardPayload;
}) {
  const qc = useQueryClient();
  const executeAct = useAction();
  const dismissAct = useAction();
  const params = (card.params ?? { buttons: [] }) as unknown as CommandPanelParams;
  const result = (card.result ?? {}) as Partial<CommandPanelResult>;
  const [values, setValues] = useState<Record<string, string | boolean>>(() => initialPanelValues(params.inputs));
  const [activeBtn, setActiveBtn] = useState<string | null>(null);

  const isPending = card.status === "pending";
  const isExecuted = card.status === "executed";
  const isDanger = params.tone === "danger";
  const dismissible = params.dismissible !== false;
  const busy = executeAct.busy || dismissAct.busy;

  async function handleExecute(buttonID: string) {
    setActiveBtn(buttonID);
    const ok = await executeAct.run(() =>
      api.executeActionCard(spaceSlug, message.id, {
        button_id: buttonID,
        values: params.inputs && params.inputs.length > 0 ? values : undefined,
      }),
    );
    setActiveBtn(null);
    if (ok) {
      void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, message.conversation_id] });
    }
  }

  async function handleDismiss() {
    const ok = await dismissAct.run(() => api.dismissActionCard(spaceSlug, message.id));
    if (ok) {
      void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, message.conversation_id] });
    }
  }

  if (!isPending) {
    const timeStr = formatReceiptTime(card.executed_at);
    const meta = [card.executed_by_name, timeStr].filter(Boolean).join(" · ");
    const actionLabel = isExecuted ? result.button_label || result.button_id || "Executed" : "Dismissed";
    return (
      <div
        data-testid="action-card"
        data-card-type={card.card_type}
        data-card-status={card.status}
        className="mt-1.5 max-w-[440px] rounded-control border border-line bg-subtle/55 px-3 py-2 flex items-center justify-between gap-2.5"
      >
        <div className="flex items-center gap-1.5 min-w-0 text-[13px] text-fg-2">
          {isExecuted ? (
            <CheckCircle2 className="size-3.5 text-online shrink-0" />
          ) : (
            <X className="size-3.5 text-fg-4 shrink-0" />
          )}
          <span className="font-medium text-fg truncate">{card.title}</span>
          <span className="font-mono text-[11.5px] text-fg-3 whitespace-nowrap shrink-0">· {actionLabel}</span>
        </div>
        {meta && <span className="font-mono text-[11px] text-fg-4 whitespace-nowrap shrink-0">{meta}</span>}
      </div>
    );
  }

  const fields = params.fields ?? [];
  const inputs = params.inputs ?? [];
  const buttons = params.buttons ?? [];
  const hasTopContent = Boolean(card.description) || fields.length > 0;

  return (
    <div
      data-testid="action-card"
      data-card-type={card.card_type}
      data-card-status={card.status}
      className="mt-1.5 rounded-container border border-line-strong bg-card max-w-[440px] overflow-hidden"
    >
      <div className="px-3.5 py-2.5 border-b border-line bg-subtle/55 flex items-center justify-between gap-2.5">
        <span className="text-callout font-semibold text-fg tracking-[-0.01em] truncate">{card.title}</span>
        <Badge tone={isDanger ? "danger" : "warm"}>{params.badge || (isDanger ? "Destructive" : "Pending")}</Badge>
      </div>

      {(hasTopContent || inputs.length > 0) && (
        <div className="px-3.5 py-3 space-y-2.5">
          {card.description && <p className="text-[13px] leading-[19px] text-fg-2">{renderInlineCode(card.description)}</p>}

          {fields.length > 0 && (
            <div className="space-y-1.5">
              {fields.map((f, idx) => (
                <div key={`${f.label}-${idx}`} className="flex items-baseline gap-2.5 text-footnote leading-[18px]">
                  <span className="w-[58px] shrink-0 text-fg-3 text-caption truncate">{f.label}</span>
                  <span
                    className={`font-mono text-caption min-w-0 break-words ${
                      f.tone === "online"
                        ? "text-online"
                        : f.tone === "danger"
                          ? "text-danger"
                          : f.tone === "muted"
                            ? "text-fg-3"
                            : "text-fg"
                    }`}
                  >
                    {f.value}
                  </span>
                </div>
              ))}
            </div>
          )}

          {hasTopContent && inputs.length > 0 && <div className="h-px bg-line my-0.5" />}

          {inputs.map((inp) => {
            if (inp.kind === "select" && inp.options && inp.options.length > 0) {
              const current = typeof values[inp.id] === "string" ? (values[inp.id] as string) : inp.default || inp.options[0].value;
              return (
                <div key={inp.id} className="flex items-center justify-between gap-2.5">
                  <span className="text-footnote text-fg-2">{inp.label}</span>
                  <Segmented
                    value={current}
                    ariaLabel={inp.label}
                    onChange={(v) => setValues((prev) => ({ ...prev, [inp.id]: v }))}
                    options={inp.options.map((opt) => ({
                      value: opt.value,
                      label: <span className="font-mono text-[11.5px]">{opt.label || opt.value}</span>,
                    }))}
                  />
                </div>
              );
            }
            if (inp.kind === "toggle") {
              const checked = Boolean(values[inp.id]);
              return (
                <label key={inp.id} className="flex items-center gap-2 text-footnote leading-[18px] text-fg-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={(e) => setValues((prev) => ({ ...prev, [inp.id]: e.target.checked }))}
                    className="sr-only"
                  />
                  <span
                    aria-hidden
                    className={`size-[15px] rounded-[4px] border-[1.5px] inline-flex items-center justify-center shrink-0 transition-colors ${
                      checked
                        ? "bg-accent border-sticker-ink text-accent-fg"
                        : "bg-card border-line-strong text-transparent"
                    }`}
                  >
                    <Check className="size-2.5 stroke-[2.5]" />
                  </span>
                  <span>{inp.label}</span>
                </label>
              );
            }
            return null;
          })}
        </div>
      )}

      <div className="px-3.5 py-2.5 border-t border-line bg-subtle/40 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          {buttons.map((btn, idx) => {
            const variant = btn.variant ?? (idx === 0 ? (isDanger ? "danger" : "primary") : "secondary");
            return (
              <Button
                key={btn.id}
                type="button"
                size="sm"
                variant={variant}
                disabled={busy}
                loading={activeBtn === btn.id && executeAct.busy}
                onClick={() => void handleExecute(btn.id)}
              >
                {btn.label}
              </Button>
            );
          })}
          {params.hint && dismissible && (
            <Button type="button" size="sm" variant="ghost" disabled={busy} loading={dismissAct.busy} onClick={() => void handleDismiss()}>
              Cancel
            </Button>
          )}
        </div>
        {params.hint ? (
          <span className="font-mono text-[11px] text-fg-4 shrink-0">{params.hint}</span>
        ) : dismissible ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} loading={dismissAct.busy} onClick={() => void handleDismiss()}>
            Dismiss
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Lightweight interactive Action Card rendered inline in a conversation.
 * Designed around a generic payload envelope so future card types plug into the same frame.
 */
export function ActionCard({
  spaceSlug,
  message,
  canGovern,
  onReviewAgentProposal,
  onInspectAgent,
}: {
  spaceSlug: string;
  message: Message;
  canGovern: boolean;
  onReviewAgentProposal?: (proposal: AgentCreateProposal) => void;
  onInspectAgent?: (memberID: string) => void;
}) {
  const qc = useQueryClient();
  const dismissAct = useAction();
  const card = parseActionCard(message.payload_json);
  if (!card) return null;

  const isPending = card.status === "pending";
  const isExecuted = card.status === "executed";
  const isDismissed = card.status === "dismissed";

  async function handleDismiss() {
    const ok = await dismissAct.run(() => api.dismissActionCard(spaceSlug, message.id));
    if (ok) {
      void qc.invalidateQueries({ queryKey: ["messages", spaceSlug, message.conversation_id] });
    }
  }

  if (card.card_type === "command.panel") {
    return <CommandPanelCard spaceSlug={spaceSlug} message={message} card={card} />;
  }

  if (card.card_type === "agent.create") {
    const params = (card.params ?? {}) as AgentCreateCardParams;
    const result = (card.result ?? {}) as Partial<AgentCreateCardResult>;
    const drv = driverSummary(params);
    return (
      <div
        data-testid="action-card"
        data-card-type={card.card_type}
        data-card-status={card.status}
        className="mt-1.5 rounded-container border border-line-strong bg-card max-w-[440px] overflow-hidden"
      >
        <div className="px-3.5 py-2.5 border-b border-line flex items-center justify-between gap-2 bg-subtle/35">
          <div className="flex items-center gap-2 min-w-0">
            <span className="size-6 rounded-control bg-subtle border border-line text-fg-2 flex items-center justify-center shrink-0">
              <Bot className="size-3.5" />
            </span>
            <span className="text-callout font-semibold text-fg truncate">{card.title || "Create agent"}</span>
          </div>
          {isPending && <Badge tone="warm">Pending</Badge>}
          {isExecuted && <Badge tone="online">Created</Badge>}
          {isDismissed && <Badge tone="neutral">Dismissed</Badge>}
        </div>

        <div className="px-3.5 py-3 space-y-1.5 text-footnote">
          <div className="flex items-baseline gap-2">
            <span className="text-fg-3 w-12 shrink-0">Name</span>
            <span className="font-medium text-fg truncate">{params.display_name || "Auto-assigned"}</span>
          </div>
          {params.role_text && (
            <div className="flex items-baseline gap-2">
              <span className="text-fg-3 w-12 shrink-0">Role</span>
              <span className="text-fg-2 line-clamp-2 leading-snug">{params.role_text}</span>
            </div>
          )}
          {drv && (
            <div className="flex items-baseline gap-2">
              <span className="text-fg-3 w-12 shrink-0">Driver</span>
              <span className="font-mono text-caption text-fg-2 truncate">{drv}</span>
            </div>
          )}
        </div>

        <div className="px-3.5 py-2.5 border-t border-line bg-subtle/20 flex items-center justify-between gap-2">
          {isPending ? (
            canGovern && onReviewAgentProposal ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  onClick={() =>
                    onReviewAgentProposal({
                      message_id: message.id,
                      conversation_id: message.conversation_id,
                      proposed_by_name: message.author_display_name,
                      params,
                    })
                  }
                >
                  Review &amp; create
                </Button>
                <Button type="button" size="sm" variant="ghost" loading={dismissAct.busy} icon={<X />} onClick={() => void handleDismiss()}>
                  Dismiss
                </Button>
              </>
            ) : (
              <span className="text-caption text-fg-3">Requires an admin or owner to confirm.</span>
            )
          ) : isExecuted ? (
            <div className="flex items-center gap-1.5 text-footnote text-fg-2 min-w-0">
              <CheckCircle2 className="size-3.5 text-online shrink-0" />
              <span className="truncate">
                Created{" "}
                {result.agent_id && onInspectAgent ? (
                  <button
                    type="button"
                    onClick={() => onInspectAgent(result.agent_id!)}
                    className="font-semibold text-fg hover:underline underline-offset-2"
                  >
                    @{result.display_name || params.display_name || "agent"}
                  </button>
                ) : (
                  <span className="font-semibold text-fg">@{result.display_name || params.display_name || "agent"}</span>
                )}
                {card.executed_by_name ? <span className="text-fg-3"> · confirmed by {card.executed_by_name}</span> : null}
              </span>
            </div>
          ) : (
            <span className="text-footnote text-fg-3">
              Dismissed{card.executed_by_name ? ` by ${card.executed_by_name}` : ""}
            </span>
          )}
        </div>
      </div>
    );
  }

  // Generic fallback for future Action Card types.
  return (
    <div
      data-testid="action-card"
      data-card-type={card.card_type}
      data-card-status={card.status}
      className="mt-1.5 rounded-container border border-line-strong bg-card max-w-[440px] px-3.5 py-2.5 flex items-center justify-between gap-2"
    >
      <div className="flex items-center gap-2 min-w-0">
        <Sparkles className="size-3.5 text-fg-3 shrink-0" />
        <div className="min-w-0">
          <div className="text-callout font-medium text-fg truncate">{card.title}</div>
          {card.description && <div className="text-footnote text-fg-3 truncate">{card.description}</div>}
        </div>
      </div>
      <Badge tone={isPending ? "warm" : isExecuted ? "online" : "neutral"}>{card.status}</Badge>
    </div>
  );
}
