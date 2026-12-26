import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAgentTemplatesForTests, saveAgentTemplate } from "../agentTemplates";
import { api, type BootstrapData } from "../api";
import { applySpellCheck, clearPreferencesForTests, readFontFamily, readFontSize, readLongMessagesPref, readSpellCheck } from "../preferences";
import { AdminPanel, InboxView, TasksView, type AdminTab } from "./Views";

const sampleBoot: BootstrapData = {
  space: {
    id: "sp-1",
    slug: "studio",
    name: "Sumi Studio",
    accent: "flame",
    owner_member_id: "m-lisi",
    event_seq: 1,
    created_at: "2026-11-19T10:00:00Z",
  },
  current_member: {
    id: "m-lisi",
    space_id: "sp-1",
    kind: "human",
    display_name: "Lisi",
    access_level: "owner",
    created_at: "2026-11-19T10:00:00Z",
  },
  members: [
    {
      id: "m-lisi",
      space_id: "sp-1",
      kind: "human",
      display_name: "Lisi",
      access_level: "owner",
      created_at: "2026-11-19T10:00:00Z",
    },
    {
      id: "m-sam",
      space_id: "sp-1",
      kind: "human",
      display_name: "Sam",
      access_level: "member",
      created_at: "2026-11-19T10:00:00Z",
    },
    {
      id: "m-lin",
      space_id: "sp-1",
      kind: "agent",
      display_name: "Lin",
      access_level: "member",
      agent: {
        computer_id: "c-1",
        role_text: "Backend engineer",
        driver_kind: "acp",
        driver_config: { provider: "pi", pi_provider: "openai", pi_model: "gpt-5-mini" },
        focus_conversation_id: "conv-eng",
        runtime_state: "working",
      },
      created_at: "2026-11-19T10:00:00Z",
    },
    {
      id: "m-kira",
      space_id: "sp-1",
      kind: "agent",
      display_name: "Kira",
      access_level: "member",
      agent: {
        computer_id: "c-1",
        role_text: "Code reviewer",
        driver_kind: "builtin",
        driver_config: { base_url: "http://127.0.0.1:4000/v1", model: "claude-sonnet" },
        runtime_state: "idle",
      },
      created_at: "2026-11-19T10:00:00Z",
    },
    {
      id: "m-ops",
      space_id: "sp-1",
      kind: "agent",
      display_name: "OpsBot",
      access_level: "member",
      agent: {
        computer_id: "c-2",
        role_text: "Release monitor",
        driver_kind: "acp",
        driver_config: { provider: "claude" },
        runtime_state: "error",
        last_error_code: "driver_config_invalid",
      },
      created_at: "2026-11-19T10:00:00Z",
    },
  ],
  conversations: [
    {
      id: "conv-eng",
      space_id: "sp-1",
      kind: "public",
      slug: "engineering",
      topic: "Core runtime",
      next_seq: 1,
      read_seq: 1,
      unread_count: 0,
      mention_count: 0,
      notify_level: "mentions",
      following: false,
    },
  ],
  inbox: [],
  tasks: [],
  computers: [
    {
      id: "c-1",
      owner_member_id: "m-lisi",
      name: "mac-studio",
      hostname: "mac.local",
      os: "macos",
      connection_status: "online",
      acp_providers: ["pi", "claude"],
      created_at: "2026-11-19T10:00:00Z",
    },
    {
      id: "c-2",
      owner_member_id: "m-sam",
      name: "linux-box",
      hostname: "box.internal",
      os: "linux",
      connection_status: "offline",
      acp_providers: ["codex"],
      created_at: "2026-11-19T10:00:00Z",
    },
  ],
};

function renderAdmin(tab: AdminTab, overrides: Partial<Parameters<typeof AdminPanel>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props: Parameters<typeof AdminPanel>[0] = {
    boot: sampleBoot,
    tab,
    onTab: vi.fn(),
    onInspectAgent: vi.fn(),
    onInspectHuman: vi.fn(),
    onOpenDM: vi.fn(),
    onNewAgent: vi.fn(),
    onCopyAgent: vi.fn(),
    onUseTemplate: vi.fn(),
    onConnectComputer: vi.fn(),
    theme: "system",
    onTheme: vi.fn(),
    onLogout: vi.fn(),
    ...overrides,
  };
  const view = render(
    <QueryClientProvider client={qc}>
      <AdminPanel {...props} />
    </QueryClientProvider>,
  );
  return { ...view, props };
}

afterEach(() => {
  vi.restoreAllMocks();
  clearPreferencesForTests();
  clearAgentTemplatesForTests();
  delete document.documentElement.dataset.font;
  delete document.documentElement.dataset.fontSize;
  applySpellCheck("on");
});

describe("AdminPanel", () => {
  it("filters agents by status and search query and triggers quick DM and copy actions", () => {
    const { props } = renderAdmin("agents");

    // Status filter tabs include Error when an agent is in error state.
    const statusTabs = screen.getByRole("tablist", { name: "Filter agents by status" });
    expect(within(statusTabs).getByRole("tab", { name: /All 3/ })).toBeTruthy();
    expect(within(statusTabs).getByRole("tab", { name: /Working 1/ })).toBeTruthy();
    expect(within(statusTabs).getByRole("tab", { name: /Idle 1/ })).toBeTruthy();
    expect(within(statusTabs).getByRole("tab", { name: /Error 1/ })).toBeTruthy();

    fireEvent.click(within(statusTabs).getByRole("tab", { name: /Error 1/ }));
    expect(screen.getByText("OpsBot")).toBeTruthy();
    expect(screen.queryByText("Lin")).toBeNull();
    expect(screen.queryByText("Kira")).toBeNull();

    fireEvent.click(within(statusTabs).getByRole("tab", { name: /All 3/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Search agents" }), { target: { value: "gpt-5-mini" } });
    expect(screen.getByText("Lin")).toBeTruthy();
    expect(screen.queryByText("Kira")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Message Lin" }));
    expect(props.onOpenDM).toHaveBeenCalledWith("m-lin");

    fireEvent.click(screen.getByRole("button", { name: "Copy Lin to new agent" }));
    expect(props.onCopyAgent).toHaveBeenCalledWith(expect.objectContaining({ id: "m-lin" }));
  });

  it("retries all failed agents from the Agents toolbar", async () => {
    const controlSpy = vi.spyOn(api, "controlAgent").mockResolvedValue({ ok: true });
    renderAdmin("agents");

    const retryBtn = screen.getByRole("button", { name: "Retry failed (1)" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(controlSpy).toHaveBeenCalledWith("studio", "m-ops", "restart");
    });
  });

  it("supports creating an agent or batch-applying driver directly from the Templates list", async () => {
    const tpl = saveAgentTemplate({
      name: "Agy Neon",
      role_text: "",
      driver_kind: "acp",
      driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium" },
    });
    const updateDriver = vi.spyOn(api, "updateAgentDriver").mockResolvedValue({ agent: sampleBoot.members[1] });
    const { props } = renderAdmin("agents");

    fireEvent.click(screen.getByRole("button", { name: "New agent from Agy Neon" }));
    expect(props.onUseTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: tpl.id, name: "Agy Neon" }));

    fireEvent.click(screen.getByRole("button", { name: "Apply driver from Agy Neon to agents" }));
    const dialog = screen.getByRole("dialog", { name: "Apply driver to agents" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply to 3 agents" }));

    await waitFor(() => expect(updateDriver).toHaveBeenCalledTimes(3));
    expect(updateDriver).toHaveBeenCalledWith("studio", "m-lin", "acp", {
      provider: "agy",
      agy_model: "gemini-4-neon",
      agy_effort: "medium",
    });
  });

  it("renders Settings General section with theme, typography, long messages, space accent, and sign out", async () => {
    vi.spyOn(api, "listArchivedChannels").mockResolvedValue({ conversations: [] });
    const updateSpace = vi.spyOn(api, "updateSpace").mockResolvedValue({
      space: { ...sampleBoot.space, accent: "sky" },
    });
    const { props } = renderAdmin("settings");

    expect(screen.getByRole("heading", { name: "General" })).toBeTruthy();

    const themeGroup = screen.getByRole("radiogroup", { name: "Theme" });
    fireEvent.click(within(themeGroup).getByRole("radio", { name: "Dark" }));
    expect(props.onTheme).toHaveBeenCalledWith("dark");
    fireEvent.click(within(themeGroup).getByRole("radio", { name: "System" }));
    expect(props.onTheme).toHaveBeenCalledWith("system");

    const fontGroup = screen.getByRole("tablist", { name: "Font family" });
    expect(within(fontGroup).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Grotesk", "System"]);
    fireEvent.click(within(fontGroup).getByRole("tab", { name: "System" }));
    expect(document.documentElement.dataset.font).toBe("system");
    expect(readFontFamily()).toBe("system");

    const sizeGroup = screen.getByRole("tablist", { name: "Text size" });
    fireEvent.click(within(sizeGroup).getByRole("tab", { name: "Large" }));
    expect(document.documentElement.dataset.fontSize).toBe("lg");
    expect(readFontSize()).toBe("lg");

    const longMsgGroup = screen.getByRole("tablist", { name: "Long messages" });
    expect(within(longMsgGroup).getByRole("tab", { name: "Expanded" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(longMsgGroup).getByRole("tab", { name: "Collapsed" }));
    expect(readLongMessagesPref()).toBe("collapsed");

    const spellGroup = screen.getByRole("tablist", { name: "Spell check" });
    expect(within(spellGroup).getByRole("tab", { name: "On" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(spellGroup).getByRole("tab", { name: "Off" }));
    expect(readSpellCheck()).toBe("off");
    expect(document.documentElement.dataset.spellcheck).toBe("off");
    fireEvent.click(within(spellGroup).getByRole("tab", { name: "On" }));
    expect(readSpellCheck()).toBe("on");
    expect(document.documentElement.dataset.spellcheck).toBeUndefined();

    const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(settingsNav).getByRole("button", { name: "Space" }));
    const accentGroup = screen.getByRole("radiogroup", { name: "Space accent" });
    fireEvent.click(within(accentGroup).getByRole("radio", { name: "Sky" }));
    await waitFor(() => expect(updateSpace).toHaveBeenCalledWith("studio", { accent: "sky" }));

    fireEvent.click(within(settingsNav).getByRole("button", { name: "Archived channels" }));
    expect(await screen.findByText("No archived channels in this space.")).toBeTruthy();

    fireEvent.click(within(settingsNav).getByRole("button", { name: "Account" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(props.onLogout).toHaveBeenCalledTimes(1);
  });

  it("allows owners to rename and delete a space after confirming its slug", async () => {
    vi.spyOn(api, "listArchivedChannels").mockResolvedValue({ conversations: [] });
    const updateSpace = vi.spyOn(api, "updateSpace").mockResolvedValue({
      space: { ...sampleBoot.space, name: "Factory" },
    });
    const deleteSpace = vi.spyOn(api, "deleteSpace").mockResolvedValue({ ok: true });
    const onSpaceDeleted = vi.fn();
    renderAdmin("settings", { onSpaceDeleted });
    const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(settingsNav).getByRole("button", { name: "Space" }));

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Space name" }), { target: { value: "Factory" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateSpace).toHaveBeenCalledWith("studio", { name: "Factory" }));

    fireEvent.click(screen.getByRole("button", { name: "Delete space" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm delete" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Confirm space slug" }), { target: { value: "studio" } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteSpace).toHaveBeenCalledWith("studio"));
    expect(onSpaceDeleted).toHaveBeenCalledWith("studio");
  });
});

describe("InboxView and TasksView polish", () => {
  it("supports Mark all done in InboxView when multiple items need attention", async () => {
    vi.spyOn(api, "listInbox").mockResolvedValue({
      items: [
        {
          conversation_id: "conv-1",
          kind: "public",
          title: "#eng",
          unread_count: 1,
          mention_count: 1,
          needs_attention: true,
          reason: "mention",
          latest_seq: 2,
          latest_author_name: "Lin",
          latest_preview: "@Lisi check this",
          latest_at: "2026-11-19T10:20:00Z",
          following: false,
          notify_level: "mentions",
        },
        {
          conversation_id: "conv-2",
          kind: "dm",
          title: "Kira",
          unread_count: 1,
          mention_count: 0,
          needs_attention: true,
          reason: "dm",
          latest_seq: 3,
          latest_author_name: "Kira",
          latest_preview: "PR ready",
          latest_at: "2026-11-19T10:22:00Z",
          following: false,
          notify_level: "all",
        },
      ],
    });
    const doneSpy = vi.spyOn(api, "markDone").mockResolvedValue({ ok: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <InboxView spaceSlug="studio" filter="needs_me" onFilter={vi.fn()} onOpenConversation={vi.fn()} onOpenDetail={vi.fn()} />
      </QueryClientProvider>,
    );

    const markAll = await screen.findByRole("button", { name: "Mark all done" });
    fireEvent.click(markAll);
    await waitFor(() => {
      expect(doneSpy).toHaveBeenCalledWith("studio", "conv-1");
      expect(doneSpy).toHaveBeenCalledWith("studio", "conv-2");
    });
  });

  it("opens New task with members already cached by a channel and keeps their shared response shape", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ["conv-members", "studio", "conv-eng"];
    qc.setQueryData(key, { members: sampleBoot.members });
    vi.spyOn(api, "listTasks").mockResolvedValue({ tasks: [] });
    vi.spyOn(api, "listConversationMembers").mockResolvedValue({ members: [sampleBoot.members[1]] });
    render(
      <QueryClientProvider client={qc}>
        <TasksView spaceSlug="studio" boot={sampleBoot} filter="active" onFilter={vi.fn()} onOpenDetail={vi.fn()} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "New task" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "New task" });
    fireEvent.click(within(dialog).getByText("Unassigned"));
    expect(await screen.findByText("Sam")).toBeTruthy();
    await waitFor(() => expect(qc.getQueryData(key)).toEqual({ members: [sampleBoot.members[1]] }));
  });

  it("clears task search filter and resets empty-filter state in TasksView", async () => {
    const taskBoot: BootstrapData = {
      ...sampleBoot,
      tasks: [
        {
          id: "t-1",
          space_id: "sp-1",
          number: 1,
          channel_id: "conv-eng",
          channel_slug: "engineering",
          title: "Fix retry loop",
          description: "",
          status: "todo",
          creator_member_id: "m-lisi",
          revision: 1,
          message_count: 0,
          created_at: "2026-11-19T10:00:00Z",
          updated_at: "2026-11-19T10:00:00Z",
        },
      ],
    };
    vi.spyOn(api, "listTasks").mockResolvedValue({ tasks: taskBoot.tasks });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TasksView spaceSlug="studio" boot={taskBoot} filter="active" onFilter={vi.fn()} onOpenDetail={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Fix retry loop")).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "Filter tasks" });
    fireEvent.change(input, { target: { value: "nonexistent" } });
    expect(screen.getByText("No tasks match the current filter")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(screen.getByText("Fix retry loop")).toBeTruthy();
  });

  it("shows unread task badge and clears all task unreads via Mark all read", async () => {
    const unreadTaskBoot: BootstrapData = {
      ...sampleBoot,
      tasks: [
        {
          id: "t-2",
          space_id: "sp-1",
          number: 2,
          channel_id: "conv-eng",
          channel_slug: "engineering",
          conversation_id: "conv-task-2",
          title: "Review M4 PR",
          description: "",
          status: "in_review",
          creator_member_id: "m-lisi",
          revision: 2,
          message_count: 3,
          unread_count: 2,
          created_at: "2026-11-19T10:00:00Z",
          updated_at: "2026-11-19T10:05:00Z",
        },
      ],
      inbox: [
        {
          conversation_id: "conv-task-2",
          kind: "task",
          title: "#2 Review M4 PR",
          task_id: "t-2",
          task_number: 2,
          unread_count: 2,
          mention_count: 0,
          needs_attention: false,
          reason: "unread",
          latest_seq: 3,
          latest_author_name: "Kitt",
          latest_preview: "Ready for review",
          latest_at: "2026-11-19T10:05:00Z",
          following: false,
          notify_level: "mentions",
        },
      ],
    };
    vi.spyOn(api, "listTasks").mockResolvedValue({ tasks: unreadTaskBoot.tasks });
    const markAllSpy = vi.spyOn(api, "markAllTasksRead").mockResolvedValue({ marked: 1 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invSpy = vi.spyOn(qc, "invalidateQueries");
    render(
      <QueryClientProvider client={qc}>
        <TasksView spaceSlug="studio" boot={unreadTaskBoot} filter="active" onFilter={vi.fn()} onOpenDetail={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("2 new")).toBeTruthy();
    const markAllBtn = screen.getByRole("button", { name: "Mark all read" });
    fireEvent.click(markAllBtn);
    await waitFor(() => expect(markAllSpy).toHaveBeenCalledWith("studio"));
    expect(invSpy).toHaveBeenCalledWith({ queryKey: ["me"] });
  });

  it("shows Unfollow action for followed artifact items in InboxView", async () => {
    vi.spyOn(api, "listInbox").mockResolvedValue({
      items: [
        {
          conversation_id: "conv-art-1",
          kind: "artifact",
          title: "Design RFC",
          artifact_id: "art-1",
          artifact_slug: "design-rfc",
          unread_count: 1,
          mention_count: 0,
          needs_attention: true,
          reason: "artifact",
          latest_seq: 2,
          latest_author_name: "Kira",
          latest_preview: "Updated section 2",
          latest_at: "2026-11-19T10:30:00Z",
          following: true,
          notify_level: "mentions",
        },
      ],
    });
    const followSpy = vi.spyOn(api, "setFollowing").mockResolvedValue({ ok: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <InboxView spaceSlug="studio" filter="needs_me" onFilter={vi.fn()} onOpenConversation={vi.fn()} onOpenDetail={vi.fn()} />
      </QueryClientProvider>,
    );

    const unfollowBtn = await screen.findByRole("button", { name: "Unfollow" });
    fireEvent.click(unfollowBtn);
    await waitFor(() => expect(followSpy).toHaveBeenCalledWith("studio", "conv-art-1", false));
  });

  it("allows deleting owned computers without active agents after confirmation", async () => {
    const deleteSpy = vi.spyOn(api, "deleteComputer").mockResolvedValue({ ok: true });
    const bootWithComputers: BootstrapData = {
      ...sampleBoot,
      computers: [
        ...sampleBoot.computers,
        {
          id: "c-empty",
          owner_member_id: "m-lisi",
          name: "Mistake Mac",
          hostname: "mistake.local",
          os: "macos",
          connection_status: "offline",
          acp_providers: [],
          created_at: "2026-11-19T10:00:00Z",
        },
      ],
    };
    renderAdmin("computers", { boot: bootWithComputers });

    // Owned computer with active agents has a disabled delete button.
    const blockedBtn = screen.getByRole("button", { name: "Retire active agents on mac-studio before deleting" });
    expect((blockedBtn as HTMLButtonElement).disabled).toBe(true);

    // Other member's computer has no delete button.
    expect(screen.queryByRole("button", { name: /linux-box/ })).toBeNull();

    // Owned empty computer can be deleted via confirmation modal.
    fireEvent.click(screen.getByRole("button", { name: "Delete Mistake Mac" }));
    const dialog = screen.getByRole("dialog", { name: "Delete computer" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete computer" }));

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("studio", "c-empty"));
  });
});
