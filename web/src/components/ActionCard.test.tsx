import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Message } from "../api";
import { ActionCard, parseActionCard } from "./ActionCard";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeCardMsg(payload: Record<string, unknown>): Message {
  return {
    id: "m-card-1",
    space_id: "s",
    conversation_id: "c-general",
    seq: 4,
    author_member_id: "m-lin",
    author_display_name: "Lin",
    author_kind: "agent",
    kind: "action",
    body_markdown: "",
    action_kind: "action_card",
    payload_json: JSON.stringify(payload),
    created_at: "2026-11-22T10:00:00Z",
  };
}

describe("ActionCard", () => {
  it("renders a pending agent.create card, opens review modal on click, and dismisses cleanly", async () => {
    const onReview = vi.fn();
    const dismissSpy = vi.spyOn(api, "dismissActionCard").mockResolvedValue({
      action_card: { version: 1, card_type: "agent.create", status: "dismissed", title: "Create agent" },
    });
    const qc = new QueryClient();
    const msg = makeCardMsg({
      version: 1,
      card_type: "agent.create",
      status: "pending",
      title: "Create agent",
      params: {
        display_name: "XiaoZhu",
        role_text: "Code reviewer",
        driver_kind: "acp",
        driver_config: { provider: "pi" },
      },
    });

    render(
      <QueryClientProvider client={qc}>
        <ActionCard spaceSlug="studio" message={msg} canGovern={true} onReviewAgentProposal={onReview} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("XiaoZhu")).toBeTruthy();
    expect(screen.getByText("Code reviewer")).toBeTruthy();
    expect(screen.getByText("ACP · pi")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Review & create" }));
    expect(onReview).toHaveBeenCalledWith({
      message_id: "m-card-1",
      conversation_id: "c-general",
      proposed_by_name: "Lin",
      params: {
        display_name: "XiaoZhu",
        role_text: "Code reviewer",
        driver_kind: "acp",
        driver_config: { provider: "pi" },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dismissSpy).toHaveBeenCalledWith("studio", "m-card-1"));
  });

  it("renders executed state with clickable created agent link and generic fallback for unknown card types", () => {
    const onInspect = vi.fn();
    const qc = new QueryClient();
    const executedMsg = makeCardMsg({
      version: 1,
      card_type: "agent.create",
      status: "executed",
      title: "Create agent",
      params: { display_name: "XiaoZhu" },
      result: { agent_id: "m-xz", display_name: "XiaoZhu" },
      executed_by_name: "Owner",
    });

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ActionCard spaceSlug="studio" message={executedMsg} canGovern={true} onInspectAgent={onInspect} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "@XiaoZhu" }));
    expect(onInspect).toHaveBeenCalledWith("m-xz");

    const futureMsg = makeCardMsg({
      version: 1,
      card_type: "channel.archive",
      status: "pending",
      title: "Archive #old",
      description: "Make channel read-only",
    });
    rerender(
      <QueryClientProvider client={qc}>
        <ActionCard spaceSlug="studio" message={futureMsg} canGovern={true} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Archive #old")).toBeTruthy();
    expect(screen.getByText("Make channel read-only")).toBeTruthy();
    expect(parseActionCard("not-json")).toBeNull();
  });

  it("renders a pending command.panel with fields and inputs, and submits chosen values on click", async () => {
    const execSpy = vi.spyOn(api, "executeActionCard").mockResolvedValue({
      action_card: { version: 1, card_type: "command.panel", status: "executed", title: "Release sumi v6.6.0" },
      reply_message: makeCardMsg({}),
    });
    const qc = new QueryClient();
    const msg = makeCardMsg({
      version: 1,
      card_type: "command.panel",
      status: "pending",
      title: "Release sumi v6.6.0",
      params: {
        fields: [
          { label: "Target", value: "abcdlsj/sumi @ 1c0f641a" },
          { label: "Checks", value: "160/160 passed", tone: "online" },
        ],
        inputs: [
          {
            id: "version",
            label: "Version",
            kind: "select",
            default: "v6.6.0",
            options: [{ value: "v6.5.1" }, { value: "v6.6.0" }],
          },
          {
            id: "hot_upgrade",
            label: "Hot-upgrade local server & desktop",
            kind: "toggle",
            default_bool: true,
          },
        ],
        buttons: [
          { id: "ship", label: "Ship v6.6.0", variant: "primary" },
          { id: "dry_run", label: "Dry run", variant: "secondary" },
        ],
      },
    });

    render(
      <QueryClientProvider client={qc}>
        <ActionCard spaceSlug="studio" message={msg} canGovern={false} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Release sumi v6.6.0")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.getByText("abcdlsj/sumi @ 1c0f641a")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "v6.5.1" }));
    fireEvent.click(screen.getByLabelText("Hot-upgrade local server & desktop"));
    fireEvent.click(screen.getByRole("button", { name: "Ship v6.6.0" }));

    await waitFor(() =>
      expect(execSpy).toHaveBeenCalledWith("studio", "m-card-1", {
        button_id: "ship",
        values: { version: "v6.5.1", hot_upgrade: false },
      }),
    );
  });

  it("renders danger command.panel and collapses resolved/dismissed cards into a 1-line receipt", async () => {
    const dismissSpy = vi.spyOn(api, "dismissActionCard").mockResolvedValue({
      action_card: { version: 1, card_type: "command.panel", status: "dismissed", title: "Reset runtime session" },
    });
    const qc = new QueryClient();
    const dangerMsg = makeCardMsg({
      version: 1,
      card_type: "command.panel",
      status: "pending",
      title: "Reset runtime session",
      description: "Clears cached context for `@Ink · runtime/agy`.",
      params: {
        tone: "danger",
        hint: "irreversible",
        buttons: [{ id: "reset", label: "Confirm reset", variant: "danger" }],
      },
    });

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ActionCard spaceSlug="studio" message={dangerMsg} canGovern={false} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Destructive")).toBeTruthy();
    expect(screen.getByText("@Ink · runtime/agy")).toBeTruthy();
    expect(screen.getByText("irreversible")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dismissSpy).toHaveBeenCalledWith("studio", "m-card-1"));

    const executedMsg = makeCardMsg({
      version: 1,
      card_type: "command.panel",
      status: "executed",
      title: "Release sumi v6.6.0",
      result: { button_id: "ship", button_label: "Ship v6.6.0" },
      executed_by_name: "abcdlsj",
      executed_at: "2026-12-03T06:54:00Z",
    });
    rerender(
      <QueryClientProvider client={qc}>
        <ActionCard spaceSlug="studio" message={executedMsg} canGovern={false} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Release sumi v6.6.0")).toBeTruthy();
    expect(screen.getByText("· Ship v6.6.0")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ship v6.6.0" })).toBeNull();
  });
});
