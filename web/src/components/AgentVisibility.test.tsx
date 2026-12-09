import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, Member, Message } from "../api";
import { AgentReadReceipts, MemberHoverCard, ThreadOutlineRail, WorkingAgentsPopover, agentModelBadge, buildAgentReadMap } from "./AgentVisibility";
import type { DetailTarget } from "./DetailPane";

afterEach(cleanup);

const lisi: Member = { id: "m-lisi", space_id: "s", kind: "human", display_name: "Lisi", access_level: "owner", created_at: "2026-11-19T10:00:00Z" };
const lin: Member = {
  id: "m-lin",
  space_id: "s",
  kind: "agent",
  display_name: "Lin",
  access_level: "member",
  agent: {
    role_text: "Backend engineer",
    driver_kind: "acp",
    runtime_state: "working",
    focus_conversation_id: "c-eng",
    activity: { tool: "execute" },
  },
  created_at: "2026-11-19T10:00:00Z",
};
const kira: Member = {
  id: "m-kira",
  space_id: "s",
  kind: "agent",
  display_name: "Kira",
  access_level: "member",
  agent: { role_text: "Reviewer", driver_kind: "acp", runtime_state: "idle" },
  created_at: "2026-11-19T10:00:00Z",
};

const boot: BootstrapData = {
  space: { id: "s", slug: "studio", name: "Studio", accent: "flame", owner_member_id: lisi.id, event_seq: 1, created_at: "2026-11-19T10:00:00Z" },
  current_member: lisi,
  members: [lisi, lin, kira],
  conversations: [
    {
      id: "c-eng",
      space_id: "s",
      kind: "public",
      slug: "engineering",
      next_seq: 5,
      read_seq: 4,
      unread_count: 0,
      mention_count: 0,
      following: false,
    },
  ],
  inbox: [],
  tasks: [],
  computers: [],
};

function makeMsg(seq: number, author: Member, body: string): Message {
  return {
    id: `m-${seq}`,
    space_id: "s",
    conversation_id: "c-eng",
    seq,
    author_member_id: author.id,
    author_display_name: author.display_name,
    author_kind: author.kind,
    kind: "text",
    body_markdown: body,
    created_at: new Date(Date.UTC(2026, 10, 19, 10, seq)).toISOString(),
  };
}

function PopoverHarness({
  onOpenConv,
  onOpenDetail,
  onStopAgent,
}: {
  onOpenConv: (id: string) => void;
  onOpenDetail: (t: DetailTarget) => void;
  onStopAgent?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button ref={triggerRef} type="button" onClick={() => setOpen((v) => !v)}>
        Open working
      </button>
      <WorkingAgentsPopover
        boot={boot}
        agents={[lin]}
        open={open}
        triggerRef={triggerRef}
        onClose={() => setOpen(false)}
        onOpenConversation={onOpenConv}
        onOpenDetail={onOpenDetail}
        onStopAgent={onStopAgent}
      />
    </>
  );
}

describe("AgentVisibility", () => {
  it("opens WorkingAgentsPopover with activity, stops an agent, and jumps to its focus conversation", () => {
    const onOpenConv = vi.fn();
    const onOpenDetail = vi.fn();
    const onStopAgent = vi.fn();
    render(<PopoverHarness onOpenConv={onOpenConv} onOpenDetail={onOpenDetail} onStopAgent={onStopAgent} />);

    fireEvent.click(screen.getByRole("button", { name: "Open working" }));

    const dialog = screen.getByRole("dialog", { name: "Working now" });
    expect(within(dialog).getByText("Running execute")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop Lin" }));
    expect(onStopAgent).toHaveBeenCalledWith(lin.id);
    fireEvent.click(within(dialog).getByRole("button", { name: "Lin" }));
    expect(onOpenConv).toHaveBeenCalledWith("c-eng");
  });

  it("shows read receipts only under the last text message, for agents that reached it", () => {
    const msgs = [makeMsg(1, lisi, "one"), makeMsg(2, lisi, "two"), makeMsg(3, lisi, "three")];
    const map = buildAgentReadMap(
      msgs,
      [
        { member_id: lin.id, read_seq: 2 },
        { member_id: kira.id, read_seq: 5 },
      ],
      [lisi, lin, kira],
    );
    expect(map.get("m-1")).toBeUndefined();
    expect(map.get("m-2")).toBeUndefined();
    expect(map.get("m-3")?.map((m) => m.id)).toEqual([kira.id]);

    const onSelect = vi.fn();
    render(<AgentReadReceipts agents={map.get("m-3")} boot={boot} onSelectAgent={onSelect} />);
    const receipts = screen.getByTestId("agent-read-receipts");
    expect(receipts.getAttribute("aria-label")).toContain("Kira");
    expect(within(receipts).queryByRole("img")).toBeNull();
    fireEvent.click(within(receipts).getByRole("button", { name: "Kira" }));
    expect(onSelect).toHaveBeenCalledWith(kira.id);
  });

  it("omits the author of the last message from its read receipts", () => {
    const msgs = [makeMsg(1, lisi, "one"), makeMsg(2, lin, "reply from lin")];
    const map = buildAgentReadMap(
      msgs,
      [
        { member_id: lin.id, read_seq: 2 },
        { member_id: kira.id, read_seq: 2 },
      ],
      [lisi, lin, kira],
    );
    expect(map.get("m-1")).toBeUndefined();
    expect(map.get("m-2")?.map((m) => m.id)).toEqual([kira.id]);
  });

  it("renders ThreadOutlineRail for threads with multiple human checkpoints and jumps on click", () => {
    const msgs = [
      makeMsg(1, lisi, "Initial question"),
      makeMsg(2, lin, "Long agent analysis"),
      makeMsg(3, lisi, "Follow-up request"),
    ];
    const onJump = vi.fn();
    render(<ThreadOutlineRail messages={msgs} selfID={lisi.id} onJump={onJump} />);

    const toggle = screen.getByRole("button", { name: "Thread outline" });
    fireEvent.click(toggle);
    const nav = screen.getByRole("navigation", { name: "Thread outline" });
    expect(within(nav).getByText("Initial question")).toBeTruthy();
    expect(within(nav).queryByText("Long agent analysis")).toBeNull();
    fireEvent.click(within(nav).getByText("Follow-up request"));
    expect(onJump).toHaveBeenCalledWith("m-3");
  });

  it("formats agent model badge across providers and renders it inline next to name in MemberHoverCard", () => {
    expect(agentModelBadge(lisi)).toBeNull();
    expect(
      agentModelBadge({
        ...lin,
        agent: { ...lin.agent!, driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium" } },
      }),
    ).toEqual({ label: "gemini-4-neon", tooltip: "agy · gemini-4-neon · medium" });
    expect(
      agentModelBadge({
        ...lin,
        agent: { ...lin.agent!, driver_config: { provider: "pi", pi_provider: "commandcode", pi_model: "deepseek/deepseek-v4.1-flash" } },
      }),
    ).toEqual({ label: "deepseek-v4.1-flash", tooltip: "pi · commandcode / deepseek/deepseek-v4.1-flash" });
    expect(
      agentModelBadge({
        ...lin,
        agent: { ...lin.agent!, driver_config: { provider: "codex", command: ["ak", "bili-codex"] } },
      }),
    ).toEqual({ label: "bili-codex", tooltip: "codex · ak bili-codex" });
    expect(
      agentModelBadge({
        ...lin,
        agent: {
          ...lin.agent!,
          runtime_model: "gpt-5.6-sol",
          driver_config: { provider: "codex", command: ["ak", "bili-codex"] },
        },
      }),
    ).toEqual({ label: "gpt-5.6-sol", tooltip: "codex · gpt-5.6-sol · ak bili-codex" });
    expect(
      agentModelBadge({
        ...lin,
        agent: {
          ...lin.agent!,
          driver_config: { provider: "codex", codex_model: "gpt-5.4", codex_effort: "high" },
        },
      }),
    ).toEqual({ label: "gpt-5.4", tooltip: "codex · gpt-5.4 · high" });
    expect(
      agentModelBadge({
        ...lin,
        agent: {
          ...lin.agent!,
          runtime_model: "claude-opus-4-6",
          driver_config: { provider: "claude" },
        },
      }),
    ).toEqual({ label: "claude-opus-4-6", tooltip: "claude · claude-opus-4-6" });
    expect(
      agentModelBadge({
        ...lin,
        agent: {
          ...lin.agent!,
          driver_config: { provider: "claude", claude_model: "sonnet", claude_effort: "high" },
        },
      }),
    ).toEqual({ label: "sonnet", tooltip: "claude · sonnet · high" });
    expect(
      agentModelBadge({
        ...lin,
        agent: {
          ...lin.agent!,
          runtime_model: "deepseek/deepseek-v4.1-flash",
          driver_config: { provider: "pi", pi_provider: "commandcode" },
        },
      }),
    ).toEqual({ label: "deepseek-v4.1-flash", tooltip: "pi · commandcode / deepseek/deepseek-v4.1-flash" });

    vi.useFakeTimers();
    try {
      const agyLin: Member = {
        ...lin,
        agent: { ...lin.agent!, driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium" } },
      };
      render(
        <MemberHoverCard boot={boot} member={agyLin}>
          <button type="button">Lin</button>
        </MemberHoverCard>,
      );
      fireEvent.mouseEnter(screen.getByRole("button", { name: "Lin" }));
      act(() => {
        vi.advanceTimersByTime(350);
      });
      const tooltip = screen.getByRole("tooltip");
      const badge = within(tooltip).getByText("gemini-4-neon");
      expect(badge.getAttribute("title")).toBe("agy · gemini-4-neon · medium");
    } finally {
      vi.useRealTimers();
    }
  });
});
