import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ThreadReplyPreview } from "../api";
import { ThreadReplySummary } from "./ThreadReplies";

const replies: ThreadReplyPreview[] = [
  {
    message_id: "r-1",
    seq: 1,
    author_member_id: "m-1",
    author_display_name: "Momo",
    author_kind: "agent",
    preview: "已补齐抓包记录并更新到任务里。",
    created_at: "2026-12-30T09:10:00Z",
  },
];

describe("ThreadReplySummary", () => {
  it("renders nothing when replyCount is zero", () => {
    const { container } = render(<ThreadReplySummary replyCount={0} onOpen={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });

  it("renders read state without unread sticker and opens on click", () => {
    const onOpen = vi.fn();
    const { container } = render(
      <ThreadReplySummary replyCount={1} unreadCount={0} replies={replies} onOpen={onOpen} />,
    );
    const btn = container.querySelector("button[data-thread-summary]")!;
    expect(btn.getAttribute("data-has-unread")).toBeNull();
    expect(container.querySelector("[data-thread-unread]")).toBeNull();
    expect(screen.getByText("1 reply")).toBeTruthy();
    expect(screen.getByText("Momo")).toBeTruthy();
    expect(screen.getByText("已补齐抓包记录并更新到任务里。")).toBeTruthy();
    fireEvent.click(btn);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("renders unread count sticker when unreadCount > 0", () => {
    const { container } = render(
      <ThreadReplySummary replyCount={3} unreadCount={2} replies={replies} onOpen={vi.fn()} />,
    );
    const btn = container.querySelector("button[data-thread-summary]")!;
    expect(btn.getAttribute("data-has-unread")).toBe("true");
    const badge = container.querySelector("[data-thread-unread]")!;
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-label")).toBe("2 unread");
  });
});
