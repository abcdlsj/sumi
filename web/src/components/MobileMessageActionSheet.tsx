import { useEffect } from "react";
import { createPortal } from "react-dom";
import { Copy, CornerUpLeft, Link2, ListPlus, MessageSquareQuote, Pencil, X } from "lucide-react";
import { type Message } from "../api";
import { REACTION_EMOJIS, type ReactionEmoji } from "../emojis";
import { isTopLayer, pushLayer, releaseLayer } from "../layers";
import { EmojiIcon } from "./Reactions";

export function MobileMessageActionSheet({
  message,
  onClose,
  onToggleReaction,
  onReply,
  onQuote,
  onStartTask,
  onCopyText,
  onCopyLink,
  onEdit,
}: {
  message: Message | null;
  onClose: () => void;
  onToggleReaction: (messageID: string, emoji: ReactionEmoji, reacted: boolean) => void;
  onReply: (messageID: string) => void;
  onQuote: (message: Message) => void;
  onStartTask: (messageID: string) => void;
  onCopyText: (body: string) => void;
  onCopyLink: (messageID: string) => void;
  onEdit?: (message: Message) => void;
}) {
  useEffect(() => {
    if (!message) return;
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
  }, [message, onClose]);

  if (!message) return null;

  const reactedSet = new Set((message.reactions ?? []).filter((r) => r.reacted).map((r) => r.emoji));
  const preview = message.body_markdown.replace(/\s+/g, " ").trim();

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true" aria-label="Message actions">
      <div className="absolute inset-0 bg-black/45 dark:bg-black/65 animate-fade-in" onClick={onClose} />
      <div className="relative w-full max-w-[520px] bg-panel border-t border-line-strong rounded-t-[16px] shadow-xl animate-rise-in pb-[max(12px,env(safe-area-inset-bottom))]">
        <div className="flex justify-center pt-2.5 pb-1">
          <span aria-hidden className="w-9 h-1 rounded-full bg-line-strong" />
        </div>

        <div className="px-4 py-2 flex items-center justify-between gap-3 border-b border-line">
          <div className="min-w-0">
            <div className="text-footnote font-semibold text-fg truncate">{message.author_display_name}</div>
            {preview && <div className="text-caption text-fg-3 truncate">{preview}</div>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close message actions"
            className="size-8 rounded-chip text-fg-3 hover:text-fg hover:bg-hover flex items-center justify-center shrink-0"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="px-4 py-3 border-b border-line">
          <div className="flex items-center justify-between gap-1.5 overflow-x-auto scroll-thin">
            {REACTION_EMOJIS.map((item) => {
              const reacted = reactedSet.has(item.code);
              return (
                <button
                  key={item.code}
                  type="button"
                  aria-label={`React with ${item.label}`}
                  aria-pressed={reacted}
                  onClick={() => {
                    onToggleReaction(message.id, item.code, reacted);
                    onClose();
                  }}
                  className={`size-10 rounded-container border flex items-center justify-center shrink-0 transition-colors ${
                    reacted
                      ? "border-accent bg-accent-soft"
                      : "border-line bg-card hover:bg-hover active:bg-hover"
                  }`}
                >
                  <EmojiIcon emoji={item.code} size={18} />
                </button>
              );
            })}
          </div>
        </div>

        <div className="p-2 space-y-0.5">
          <SheetButton
            icon={<CornerUpLeft className="size-4" />}
            label="Reply in thread"
            onClick={() => {
              onClose();
              onReply(message.id);
            }}
          />
          {preview && (
            <SheetButton
              icon={<MessageSquareQuote className="size-4" />}
              label="Quote in reply"
              onClick={() => {
                onClose();
                onQuote(message);
              }}
            />
          )}
          {preview && onEdit && (
            <SheetButton
              icon={<Pencil className="size-4" />}
              label="Edit message"
              onClick={() => {
                onClose();
                onEdit(message);
              }}
            />
          )}
          <SheetButton
            icon={<ListPlus className="size-4" />}
            label="Create task"
            onClick={() => {
              onClose();
              onStartTask(message.id);
            }}
          />
          {preview && (
            <SheetButton
              icon={<Copy className="size-4" />}
              label="Copy text"
              onClick={() => {
                onClose();
                onCopyText(message.body_markdown);
              }}
            />
          )}
          <SheetButton
            icon={<Link2 className="size-4" />}
            label="Copy link"
            onClick={() => {
              onClose();
              onCopyLink(message.id);
            }}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}

function SheetButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full min-h-[44px] px-3 rounded-container flex items-center gap-3 text-callout text-fg hover:bg-hover active:bg-hover text-left transition-colors"
    >
      <span className="text-fg-3 shrink-0">{icon}</span>
      <span className="font-medium">{label}</span>
    </button>
  );
}
