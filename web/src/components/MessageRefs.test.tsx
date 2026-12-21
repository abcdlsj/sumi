import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MessageRef } from "../api";
import { MessageRefs } from "./MessageRefs";

const refs: MessageRef[] = [
  { kind: "message", id: "m-436", conversation_id: "c1", seq: 436, author_member_id: "u1", author_display_name: "Kitt", author_kind: "agent", excerpt: "小刷接口按方案 B 做：先查缓存再回源。" },
  { kind: "task", id: "t-58", number: 58, title: "小刷接口", status: "in_progress" },
  { kind: "artifact", id: "a-1", slug: "refresh-plan", title: "小刷方案", version: 3 },
  { kind: "message", id: "m-gone", missing: true },
];

describe("MessageRefs", () => {
  it("renders each ref without exposing seq numbers or ids, and opens its target", () => {
    const onOpenMessage = vi.fn();
    const onOpenTask = vi.fn();
    const onOpenArtifact = vi.fn();
    const { container } = render(
      <MessageRefs refs={refs} onOpenMessage={onOpenMessage} onOpenTask={onOpenTask} onOpenArtifact={onOpenArtifact} />,
    );

    expect(screen.getByText("Kitt")).toBeTruthy();
    expect(screen.getByText("小刷接口按方案 B 做：先查缓存再回源。")).toBeTruthy();
    expect(screen.getByText("小刷接口")).toBeTruthy();
    expect(screen.getByText("in progress")).toBeTruthy();
    expect(screen.getByText("v3")).toBeTruthy();
    expect(screen.getByText("Message no longer available")).toBeTruthy();
    expect(container.textContent).not.toContain("436");
    expect(container.textContent).not.toContain("m-436");

    fireEvent.click(screen.getByText("Kitt"));
    expect(onOpenMessage).toHaveBeenCalledWith(refs[0]);
    fireEvent.click(screen.getByText("小刷接口"));
    expect(onOpenTask).toHaveBeenCalledWith("t-58");
    fireEvent.click(screen.getByText("小刷方案"));
    expect(onOpenArtifact).toHaveBeenCalledWith("a-1");

    // Missing refs are not clickable.
    const missing = container.querySelectorAll('[data-ref-kind="message"]')[1];
    expect(missing.tagName).toBe("DIV");
  });

  it("renders nothing without refs", () => {
    const { container } = render(<MessageRefs refs={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
