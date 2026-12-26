import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MessageRef, Task } from "../api";
import { MessageRefs, MessageTaskLinks } from "./MessageRefs";

const refs: MessageRef[] = [
  { kind: "message", id: "m-436", conversation_id: "c1", seq: 436, author_member_id: "u1", author_display_name: "Kitt", author_kind: "agent", excerpt: "小刷接口按方案 B 做：先查缓存再回源。" },
  { kind: "task", id: "t-58", number: 58, title: "小刷接口", status: "in_progress" },
  { kind: "artifact", id: "a-1", slug: "refresh-plan", title: "小刷方案", version: 3 },
  { kind: "message", id: "m-gone", missing: true },
];

describe("Message references", () => {
  it("keeps quotes above the body and compact task links below it", () => {
    const onOpenMessage = vi.fn();
    const onOpenTask = vi.fn();
    const onOpenArtifact = vi.fn();
    const { container } = render(
      <>
        <MessageRefs refs={refs} onOpenMessage={onOpenMessage} onOpenArtifact={onOpenArtifact} />
        <MessageTaskLinks message={{ refs }} onOpenTask={onOpenTask} />
      </>,
    );

    const quote = screen.getByText("Kitt");
    expect(screen.getByText("小刷接口按方案 B 做：先查缓存再回源。")).toBeTruthy();
    const artifact = screen.getByText("v3").closest("button")!;
    expect(artifact.getAttribute("title")).toBe("小刷方案");
    expect(artifact.contains(screen.getByText("小刷方案"))).toBe(true);
    expect(screen.getByText("Message no longer available").closest("button")).toBeNull();
    expect(container.textContent).not.toContain("436");
    expect(container.textContent).not.toContain("m-436");
    const link = screen.getByRole("button", { name: "Task #58 · 小刷接口 · Doing" });
    expect(link.closest("[data-message-refs]")).toBeNull();
    expect(link.textContent).toBe("#58");
    expect(link.title).toContain("小刷接口");

    fireEvent.click(quote);
    expect(onOpenMessage).toHaveBeenCalledWith(refs[0]);
    fireEvent.click(link);
    expect(onOpenTask).toHaveBeenCalledWith("t-58");
    fireEvent.click(screen.getByText("小刷方案"));
    expect(onOpenArtifact).toHaveBeenCalledWith("a-1");
  });

  it("shows a created task once with its title and keeps the assignee available", () => {
    const task: Task = {
      id: "t-58", number: 58, title: "小刷接口", status: "done", assignee_display_name: "Kitt", assignee_member_id: "u1",
      space_id: "s1", channel_id: "c1", description: "", creator_member_id: "u2", revision: 2, message_count: 0, created_at: "", updated_at: "",
    };
    const open = vi.fn();
    render(<MessageTaskLinks message={{ attached_tasks: [task], refs: [refs[1]] }} onOpenTask={open} />);
    const link = screen.getByRole("button");
    expect(link.textContent).toContain("小刷接口");
    expect(screen.getByText("Kitt")).toBeTruthy();
    expect(screen.getByText("Done").dataset.status).toBe("done");
    expect(link.title).toContain("Done · Kitt");
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith(task.id);
  });

  it("keeps unavailable tasks inert without rendering an empty quote container", () => {
    const missing: MessageRef[] = [{ kind: "task", id: "missing-id", missing: true }];
    const { container } = render(
      <>
        <MessageRefs refs={missing} />
        <MessageTaskLinks message={{ refs: missing }} onOpenTask={vi.fn()} />
      </>,
    );
    expect(container.querySelector("[data-message-refs]")).toBeNull();
    expect(container.textContent).toBe("Task no longer available");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders nothing without refs or created tasks", () => {
    const { container } = render(<><MessageRefs refs={[]} /><MessageTaskLinks message={{}} onOpenTask={vi.fn()} /></>);
    expect(container.innerHTML).toBe("");
  });
});
