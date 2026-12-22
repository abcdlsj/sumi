import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type SearchHit } from "../api";
import { JumpDialog } from "./WorkbenchDialogs";

const hit: SearchHit = {
  message_id: "m-1",
  conversation_id: "c-1",
  conversation_kind: "public",
  conversation_slug: "ops",
  seq: 1,
  author_member_id: "u-1",
  author_display_name: "Lisi",
  author_kind: "human",
  snippet: "抓羊楼层的接口",
  created_at: "2026-12-22T08:00:00Z",
} as unknown as SearchHit;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("JumpDialog search", () => {
  it("shows results even when the parent re-renders with new callbacks while the request is in flight", async () => {
    vi.useFakeTimers();
    let resolve!: (v: { hits: SearchHit[]; artifacts: [] }) => void;
    const search = vi.spyOn(api, "searchMessages").mockImplementation(
      () => new Promise((r) => (resolve = r as typeof resolve)),
    );
    const view = (n: number) => (
      <JumpDialog open onClose={() => {}} items={[]} spaceSlug="s" onSelectMessageHit={() => void n} onSelectArtifactHit={() => void n} />
    );
    const { rerender } = render(view(0));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "抓羊楼" } });
    await act(async () => {
      vi.advanceTimersByTime(130);
    });
    expect(search).toHaveBeenCalledTimes(1);

    // Live agent activity re-renders the Workbench, handing the dialog fresh callbacks.
    for (let i = 1; i <= 5; i++) {
      rerender(view(i));
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
    }
    expect(search).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve({ hits: [hit], artifacts: [] });
    });
    expect(document.body.textContent).toContain("抓羊楼层的接口");
  });

  it("answers a repeated query from the session cache without another request", async () => {
    vi.useFakeTimers();
    const search = vi.spyOn(api, "searchMessages").mockResolvedValue({ hits: [hit], artifacts: [] });
    render(<JumpDialog open onClose={() => {}} items={[]} spaceSlug="s" onSelectMessageHit={() => {}} />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "抓羊楼" } });
    await act(async () => {
      vi.advanceTimersByTime(130);
    });
    fireEvent.change(box, { target: { value: "抓羊楼层" } });
    await act(async () => {
      vi.advanceTimersByTime(130);
    });
    fireEvent.change(box, { target: { value: "抓羊楼" } });
    await act(async () => {
      vi.advanceTimersByTime(130);
    });
    expect(search).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("抓羊楼层的接口");
  });
});
