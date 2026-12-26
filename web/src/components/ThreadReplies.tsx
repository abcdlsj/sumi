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
  const showHeaderTime = replies.length === 0 && Boolean(lastReplyAt);
  return (
    <button
      type="button"
      data-thread-summary=""
      onClick={onOpen}
      className="mt-2 w-full max-w-[560px] text-left rounded-container bg-subtle hover:bg-hover active:bg-press px-2.5 py-2 flex flex-col gap-1.5 transition-colors"
    >
      <span className="flex items-center gap-2">
        <span className="text-footnote font-semibold text-fg-3">
          {replyCount} {replyCount === 1 ? "reply" : "replies"}
        </span>
        {showHeaderTime && lastReplyAt ? (
          <span className="ml-auto font-mono text-caption text-fg-3" title={formatTimestamp(lastReplyAt)}>
            Last {formatClock(lastReplyAt)}
          </span>
        ) : null}
      </span>
      {replies.length > 0 && (
        <span className="flex flex-col gap-1">
          {replies.map((reply) => (
            <span key={reply.message_id} className="flex items-center gap-1.5 min-w-0 min-h-[19px]">
              <MemberAvatar
                id={reply.author_member_id}
                name={reply.author_display_name ?? "?"}
                kind={reply.author_kind ?? "human"}
                size="xs"
              />
              <span className="shrink-0 max-w-[32%] truncate text-footnote font-semibold text-fg-3">{reply.author_display_name}</span>
              <span className="min-w-0 flex-1 truncate text-footnote text-fg-3">{reply.preview}</span>
              <span className="shrink-0 font-mono text-caption text-fg-3" title={formatTimestamp(reply.created_at)}>
                {formatClock(reply.created_at)}
              </span>
            </span>
          ))}
        </span>
      )}
    </button>
  );
}
