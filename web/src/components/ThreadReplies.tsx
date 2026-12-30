import { formatClock, formatTimestamp, type ThreadReplyPreview } from "../api";
import { MemberAvatar } from "./Avatar";

/**
 * The thread summary under a root message: the authoritative reply count plus a
 * one-line excerpt of the newest replies, so a channel row shows what the thread
 * actually says. The whole block is one button — any row opens the thread.
 */
export function ThreadReplySummary({
  replyCount = 0,
  unreadCount = 0,
  lastReplyAt,
  replies = [],
  onOpen,
}: {
  replyCount?: number;
  unreadCount?: number;
  lastReplyAt?: string;
  replies?: ThreadReplyPreview[];
  onOpen: () => void;
}) {
  if (replyCount <= 0) return null;
  const hasUnread = unreadCount > 0;
  const showHeaderTime = replies.length === 0 && Boolean(lastReplyAt);
  return (
    <button
      type="button"
      data-thread-summary=""
      data-has-unread={hasUnread ? "true" : undefined}
      onClick={onOpen}
      className="mt-2 w-fit min-w-[min(320px,100%)] max-w-[min(560px,100%)] text-left rounded-control reply-surface px-2.5 py-2 flex flex-col gap-1.5"
    >
      <span className="flex items-center gap-1.5 w-full">
        <span className={`inline-flex items-center gap-1.5 text-footnote font-semibold ${hasUnread ? "text-fg" : "text-fg-2"}`}>
          {replyCount} {replyCount === 1 ? "reply" : "replies"}
          {hasUnread ? (
            <strong
              data-thread-unread=""
              aria-label={`${unreadCount} unread`}
              className="inline-flex items-center justify-center min-w-[17px] h-4 px-1.5 rounded-[4px] bg-[var(--action-fill)] text-[var(--action-ink)] font-mono text-[11px] font-bold leading-none"
            >
              {unreadCount}
            </strong>
          ) : null}
        </span>
        {showHeaderTime && lastReplyAt ? (
          <span className="ml-auto font-mono text-caption text-fg-4" title={formatTimestamp(lastReplyAt)}>
            Last {formatClock(lastReplyAt)}
          </span>
        ) : null}
      </span>
      {replies.length > 0 && (
        <span className="flex flex-col gap-1 w-full">
          {replies.map((reply) => (
            <span key={reply.message_id} className="flex items-center gap-1.5 min-w-0 min-h-[19px]">
              <MemberAvatar
                id={reply.author_member_id}
                name={reply.author_display_name ?? "?"}
                kind={reply.author_kind ?? "human"}
                size="xs"
              />
              <span className="shrink-0 max-w-[32%] truncate text-footnote font-semibold text-fg-2">{reply.author_display_name}</span>
              <span className="min-w-0 flex-1 truncate text-footnote text-fg-3">{reply.preview}</span>
              <span className="ml-auto pl-2 shrink-0 font-mono text-caption text-fg-4" title={formatTimestamp(reply.created_at)}>
                {formatClock(reply.created_at)}
              </span>
            </span>
          ))}
        </span>
      )}
    </button>
  );
}
