import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { BootstrapData, ChannelGroup, Conversation, Member } from "../api";
import { MobileHomeView, partitionMobileChannels } from "./MobileHome";

function makeChannel(overrides: Partial<Conversation> & { id: string; slug: string }): Conversation {
  return {
    space_id: "sp-1",
    kind: "public",
    topic: "",
    next_seq: 2,
    read_seq: 1,
    unread_count: 0,
    mention_count: 0,
    notify_level: "all",
    following: false,
    pinned: false,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Member> & { id: string; display_name: string }): Member {
  return {
    space_id: "sp-1",
    kind: "agent",
    access_level: "member",
    permissions: [],
    created_at: "2026-01-01T00:00:00Z",
    agent: {
      computer_id: "comp-1",
      driver_kind: "acp",
      runtime_state: "idle",
      role_text: "Sumi engineer",
    },
    ...overrides,
  };
}

function makeBoot(conversations: Conversation[], agents: Member[], groups: ChannelGroup[] = []): BootstrapData {
  const me: Member = {
    id: "m-me",
    space_id: "sp-1",
    kind: "human",
    display_name: "Me",
    access_level: "owner",
    permissions: [],
    created_at: "2026-01-01T00:00:00Z",
  };
  return {
    space: {
      id: "sp-1",
      slug: "main",
      name: "Sumi HQ",
      accent: "flame",
      owner_member_id: "m-me",
      event_seq: 1,
      created_at: "2026-01-01T00:00:00Z",
    },
    current_member: me,
    members: [me, ...agents],
    conversations,
    channel_groups: groups,
    inbox: [],
    tasks: [],
    computers: [],
  };
}

afterEach(() => {
  cleanup();
  try {
    window.localStorage?.removeItem("sumi.mobile.home.collapsed");
  } catch {
    // ignore storage errors in test environments
  }
});

describe("partitionMobileChannels", () => {
  it("keeps all channels visible when count is within the default limit", () => {
    const list = [
      makeChannel({ id: "c1", slug: "general" }),
      makeChannel({ id: "c2", slug: "design" }),
    ];
    const res = partitionMobileChannels(list, new Set());
    expect(res.visible.map((c) => c.slug)).toEqual(["general", "design"]);
    expect(res.hiddenCount).toBe(0);
  });

  it("surfaces pinned, unread, mention, and draft channels ahead of quiet channels and collapses the tail", () => {
    const list = [
      makeChannel({ id: "c1", slug: "alpha" }),
      makeChannel({ id: "c2", slug: "beta" }),
      makeChannel({ id: "c3", slug: "gamma" }),
      makeChannel({ id: "c4", slug: "delta" }),
      makeChannel({ id: "c5", slug: "epsilon" }),
      makeChannel({ id: "c6", slug: "zeta" }),
      makeChannel({ id: "c7", slug: "pinned-ch", pinned: true }),
      makeChannel({ id: "c8", slug: "unread-ch", unread_count: 3 }),
      makeChannel({ id: "c9", slug: "muted-unread", unread_count: 5, notify_level: "mute" }),
      makeChannel({ id: "c10", slug: "draft-ch" }),
    ];
    const res = partitionMobileChannels(list, new Set(["c10"]), 6);
    expect(res.visible.map((c) => c.slug)).toEqual([
      "pinned-ch",
      "unread-ch",
      "draft-ch",
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(res.hiddenCount).toBe(4);
  });

  it("never hides priority channels even when more than limit are active", () => {
    const list = Array.from({ length: 9 }, (_, i) =>
      makeChannel({
        id: `c${i}`,
        slug: `ch-${i}`,
        unread_count: i < 7 ? 1 : 0,
      }),
    );
    const res = partitionMobileChannels(list, new Set(), 6);
    expect(res.visible).toHaveLength(7);
    expect(res.hiddenCount).toBe(2);
  });
});

describe("MobileHomeView", () => {
  it("renders collapsible grouped lists, respects group collapse state, and expands hidden channels", () => {
    const ungrouped = Array.from({ length: 8 }, (_, i) =>
      makeChannel({
        id: `u-${i}`,
        slug: `channel-${i + 1}`,
        unread_count: i === 7 ? 2 : 0,
      }),
    );
    const groupedCh = makeChannel({ id: "g-1", slug: "release-ops", mention_count: 2 });
    const group: ChannelGroup = {
      id: "grp-1",
      space_id: "sp-1",
      name: "Operations",
      position: 0,
      collapsed: true,
      conversation_ids: ["g-1"],
      created_at: "2026-01-01T00:00:00Z",
    };
    const agent = makeAgent({
      id: "a-1",
      display_name: "Ink",
      agent: {
        computer_id: "comp-1",
        driver_kind: "acp",
        runtime_state: "working",
        role_text: "Sumi engineer",
      },
    });
    const allConvs = [...ungrouped, groupedCh];
    const boot = makeBoot(allConvs, [agent], [group]);

    const onToggleGroupCollapse = vi.fn();
    const onOpenConversation = vi.fn();
    const onOpenDM = vi.fn();
    const onOpenJump = vi.fn();
    const onChannelSort = vi.fn();

    render(
      <MobileHomeView
        boot={boot}
        spaces={[boot.space]}
        spaceSlug="main"
        onNewSpace={vi.fn()}
        theme="light"
        themeMeta={{ label: "Light", nextLabel: "Dark" }}
        onToggleTheme={vi.fn()}
        ungroupedChannels={ungrouped}
        channelGroups={[group]}
        channelByID={new Map(allConvs.map((c) => [c.id, c]))}
        channelSort="default"
        onChannelSort={onChannelSort}
        sortChannels={(list) => list}
        onToggleGroupCollapse={onToggleGroupCollapse}
        agents={[agent]}
        people={[]}
        dms={[]}
        draftConvIDs={new Set()}
        canGovern
        reconnecting={false}
        onOpenConversation={onOpenConversation}
        onOpenDM={onOpenDM}
        onOpenJump={onOpenJump}
        onNewChannel={vi.fn()}
        onNewAgent={vi.fn()}
      />,
    );

    // When custom groups exist, ungrouped channels are wrapped in a collapsible "ungrouped" group
    const ungroupedHeader = screen.getByRole("button", { name: /^ungrouped/ });
    expect(ungroupedHeader.getAttribute("aria-expanded")).toBe("true");
    // Unread channel-8 is surfaced even though it was last in the array
    expect(screen.getByText("channel-8")).toBeTruthy();
    // 2 quiet channels are collapsed behind "Show 2 more"
    const showMore = screen.getByRole("button", { name: /Show 2 more/i });
    expect(showMore).toBeTruthy();
    fireEvent.click(showMore);
    expect(screen.getByRole("button", { name: /Show fewer/i })).toBeTruthy();

    // Collapsing "Ungrouped" hides its channels and re-expanding brings them back
    fireEvent.click(ungroupedHeader);
    expect(ungroupedHeader.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("channel-8")).toBeNull();
    fireEvent.click(ungroupedHeader);
    expect(screen.getByText("channel-8")).toBeTruthy();

    // Collapsed custom group hides its items and shows mention count badge
    expect(screen.queryByText("release-ops")).toBeNull();
    const groupHeader = screen.getByRole("button", { name: /Operations/i });
    expect(groupHeader.textContent).toContain("2");
    fireEvent.click(groupHeader);
    expect(onToggleGroupCollapse).toHaveBeenCalledWith(group);

    // Jump bar opens jump dialog
    fireEvent.click(screen.getByRole("button", { name: /Jump to channel or agent/i }));
    expect(onOpenJump).toHaveBeenCalledTimes(1);

    // Clicking channel & agent opens respective conversations
    fireEvent.click(screen.getByText("channel-8"));
    expect(onOpenConversation).toHaveBeenCalledWith("u-7");

    fireEvent.click(screen.getByText("Ink"));
    expect(onOpenDM).toHaveBeenCalledWith("a-1");

    // Collapsing the Channels section hides both ungrouped channels and channel groups
    fireEvent.click(screen.getByRole("button", { name: /^Channels/i }));
    expect(screen.queryByText("channel-8")).toBeNull();
    expect(screen.queryByText("Operations")).toBeNull();
  });

  it("opens the space switcher bottom sheet, switches spaces, and triggers New space", () => {
    const boot = makeBoot([], []);
    const secondSpace = {
      ...boot.space,
      id: "sp-2",
      slug: "research",
      name: "Research Lab",
      accent: "sky" as const,
      needs_attention: true,
    };
    const onSwitchSpace = vi.fn();
    const onNewSpace = vi.fn();

    render(
      <MobileHomeView
        boot={boot}
        spaces={[boot.space, secondSpace]}
        spaceSlug="main"
        onSwitchSpace={onSwitchSpace}
        onNewSpace={onNewSpace}
        theme="light"
        themeMeta={{ label: "Light", nextLabel: "Dark" }}
        onToggleTheme={vi.fn()}
        ungroupedChannels={[]}
        channelGroups={[]}
        channelByID={new Map()}
        channelSort="default"
        onChannelSort={vi.fn()}
        sortChannels={(list) => list}
        onToggleGroupCollapse={vi.fn()}
        agents={[]}
        people={[]}
        dms={[]}
        draftConvIDs={new Set()}
        canGovern
        reconnecting={false}
        onOpenConversation={vi.fn()}
        onOpenDM={vi.fn()}
        onOpenJump={vi.fn()}
        onNewChannel={vi.fn()}
        onNewAgent={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Switch space" });
    fireEvent.click(trigger);

    expect(screen.getByRole("dialog", { name: "Switch space" })).toBeTruthy();
    expect(screen.getByText("Research Lab")).toBeTruthy();
    expect(screen.getByText("research")).toBeTruthy();

    fireEvent.click(screen.getByText("Research Lab"));
    expect(onSwitchSpace).toHaveBeenCalledWith("research");
    expect(screen.queryByRole("dialog", { name: "Switch space" })).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByText("New space"));
    expect(onNewSpace).toHaveBeenCalledTimes(1);
  });
});
