import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type BootstrapData, type Conversation, type Member, type Message, type SearchHit } from "../api";
import { ConversationSearchBar } from "./ConversationSearchBar";
import { ConversationView } from "./ConversationView";

const lisi: Member = {
  id: "m-lisi",
  space_id: "s",
  kind: "human",
  display_name: "Lisi",
  access_level: "owner",
  created_at: "2026-11-19T10:00:00Z",
};

const conv: Conversation = {
  id: "conv-eng",
  space_id: "s",
  kind: "public",
  slug: "engineering",
  next_seq: 3,
  read_seq: 2,
  unread_count: 0,
  mention_count: 0,
  notify_level: "all",
  following: false,
};

const boot: BootstrapData = {
  space: { id: "s", slug: "studio", name: "Studio", accent: "flame", owner_member_id: lisi.id, event_seq: 1, created_at: "2026-11-19T10:00:00Z" },
  current_member: lisi,
  members: [lisi],
  conversations: [conv],
  inbox: [],
  tasks: [],
  computers: [],
};

function makeHit(id: string, seq: number, snippet: string): SearchHit {
  return {
    message_id: id,
    conversation_id: conv.id,
    conversation_kind: "public",
    conversation_title: "engineering",
    seq,
    author_member_id: lisi.id,
    author_display_name: "Lisi",
    author_kind: "human",
    snippet,
    created_at: "2026-11-19T10:01:00Z",
  };
}

function makeMsg(id: string, seq: number, body: string): Message {
  return {
    id,
    space_id: "s",
    conversation_id: conv.id,
    seq,
    author_member_id: lisi.id,
    author_display_name: "Lisi",
    author_kind: "human",
    kind: "text",
    body_markdown: body,
    created_at: "2026-11-19T10:01:00Z",
  };
}

describe("ConversationSearchBar", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("queries scoped to conversationID, cycles matches with Enter/Shift+Enter, and closes on Esc", async () => {
    const hits = [
      makeHit("msg-2", 2, "deploy release v6.5"),
      makeHit("msg-1", 1, "prepare release notes"),
    ];
    const searchSpy = vi.spyOn(api, "searchMessages").mockResolvedValue({ hits });
    const onClose = vi.fn();
    const onJump = vi.fn();
    const onClear = vi.fn();

    render(
      <ConversationSearchBar
        spaceSlug="studio"
        convID="conv-eng"
        placeholder="Search in #engineering…"
        open
        focusNonce={1}
        onClose={onClose}
        onJumpToHit={onJump}
        onClear={onClear}
      />,
    );

    const input = screen.getByLabelText("Search messages in conversation");
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "release" } });

    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith("studio", "release", { conversationID: "conv-eng", limit: 50 });
    });

    await waitFor(() => {
      expect(screen.getByText("2")).toBeTruthy();
    });
    // Typing must not hijack scroll by auto-jumping before the user selects a match.
    expect(onJump).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(onJump).toHaveBeenLastCalledWith(hits[0]);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2 / 2")).toBeTruthy();
    expect(onJump).toHaveBeenLastCalledWith(hits[1]);

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(onJump).toHaveBeenLastCalledWith(hits[0]);

    fireEvent.change(input, { target: { value: "" } });
    expect(onClear).toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows empty state when no messages match", async () => {
    vi.spyOn(api, "searchMessages").mockResolvedValue({ hits: [] });

    render(
      <ConversationSearchBar
        spaceSlug="studio"
        convID="conv-eng"
        placeholder="Search in #engineering…"
        open
        focusNonce={1}
        onClose={() => {}}
        onJumpToHit={() => {}}
      />,
    );

    fireEvent.change(screen.getByLabelText("Search messages in conversation"), { target: { value: "nope" } });

    await waitFor(() => {
      expect(screen.getByText("No matches")).toBeTruthy();
    });
  });
});

describe("ConversationView in-conversation search integration", () => {
  beforeEach(() => {
    vi.spyOn(api, "listMessages").mockResolvedValue({
      messages: [
        makeMsg("msg-1", 1, "first hello world"),
        makeMsg("msg-2", 2, "second release checklist"),
      ],
      read_seq: 2,
      following: false,
      has_more: false,
    });
    vi.spyOn(api, "listConversationMembers").mockResolvedValue({ members: [lisi] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens search bar from the header icon button and sumi:open-conv-search event", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ConversationView spaceSlug="studio" boot={boot} conv={conv} onOpenDetail={() => {}} />
      </QueryClientProvider>,
    );

    await screen.findByText("second release checklist");
    expect(screen.queryByRole("search", { name: "Search in conversation" })).toBeNull();

    const searchBtn = screen.getByRole("button", { name: /Search in conversation/i });
    fireEvent.click(searchBtn);
    expect(screen.getByRole("search", { name: "Search in conversation" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close search (Esc)" }));
    expect(screen.queryByRole("search", { name: "Search in conversation" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message #engineering" }));

    act(() => {
      window.dispatchEvent(new CustomEvent("sumi:open-conv-search"));
    });
    expect(screen.getByRole("search", { name: "Search in conversation" })).toBeTruthy();
    const searchInput = screen.getByRole("textbox", { name: "Search messages in conversation" });
    expect(document.activeElement).toBe(searchInput);

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Search in conversation" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message #engineering" }));
  });
});

it("does not jump to stale channel matches on Enter or mistake errors for empty matches", async () => {
  const onJump = vi.fn();
  const next = makeHit("next", 2, "second");
  const search = vi.spyOn(api, "searchMessages")
    .mockResolvedValueOnce({ hits: [makeHit("old", 1, "first")] })
    .mockResolvedValueOnce({ hits: [next] })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ hits: [] });
  try {
    render(<ConversationSearchBar spaceSlug="studio" convID={conv.id} placeholder="search" open focusNonce={0}
      onClose={vi.fn()} onJumpToHit={onJump} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "first" } });
    await screen.findByRole("option");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.change(input, { target: { value: "second" } });
    expect(screen.queryByRole("option")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJump).not.toHaveBeenCalled();
    await waitFor(() => expect(onJump).toHaveBeenCalledExactlyOnceWith(next));
    fireEvent.change(input, { target: { value: "third" } });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("No matches")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText("No matches")).toBeTruthy();
    expect(onJump).toHaveBeenCalledTimes(1);
  } finally {
    search.mockRestore();
  }
});
