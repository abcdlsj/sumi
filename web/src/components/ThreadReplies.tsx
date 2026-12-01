import { ChevronRight, MessageSquare } from "lucide-react";
import { formatClock, formatTimestamp, type ThreadReplyPreview } from "../api";
import { MemberAvatar } from "./Avatar";

/**
 * The thread summary under a root message: the authoritative reply count plus a
 * one-line excerpt of the newest replies, so a channel row shows what the thread
 * actually says. The whole block is one button — any row opens the thread.
 */
export function ThreadReplySummary({
  replyCount = 0,
  lastReplyAt,
  replies = [],
  onOpen,
}: {
  replyCount?: number;
  lastReplyAt?: string;
  replies?: ThreadReplyPreview[];
  onOpen: () => void;
}) {
  if (replyCount <= 0) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group/thread mt-2 w-full max-w-[580px] text-left rounded-container bg-hover/70 hover:bg-hover active:bg-press px-2.5 py-2 flex flex-col gap-1 transition-colors"
    >
      <span className="flex items-center gap-1.5 h-5">
        <MessageSquare className="size-3.5 text-fg-3 shrink-0" />
        <span className="text-footnote font-semibold text-fg-2">
          {replyCount} {replyCount === 1 ? "reply" : "replies"}
        </span>
        {lastReplyAt && (
          <span className="ml-auto font-mono text-caption text-fg-4" title={formatTimestamp(lastReplyAt)}>
            Last {formatClock(lastReplyAt)}
          </span>
        )}
        <ChevronRight className="size-3.5 text-fg-4 opacity-0 group-hover/thread:opacity-100 transition-opacity shrink-0" />
      </span>
      {replies.map((reply) => (
        <span key={reply.message_id} className="flex items-center gap-1.5 min-w-0 h-5">
          <MemberAvatar
            id={reply.author_member_id}
            name={reply.author_display_name ?? "?"}
            kind={reply.author_kind ?? "human"}
            size="xs"
          />
          <span className="shrink-0 max-w-[132px] truncate text-footnote font-medium text-fg-2">{reply.author_display_name}</span>
          <span className="min-w-0 flex-1 truncate text-footnote text-fg-4">{reply.preview}</span>
          <span className="shrink-0 font-mono text-caption text-fg-4" title={formatTimestamp(reply.created_at)}>
            {formatClock(reply.created_at)}
          </span>
        </span>
      ))}
    </button>
  );
}
