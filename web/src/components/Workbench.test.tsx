import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type BootstrapData } from "../api";
import { App } from "../App";
import { clearAllDraftsForTests, writeDraft } from "../drafts";
import { clearLastLocation, writeLastSpaceView } from "../preferences";
import { Workbench } from "./Workbench";

const sampleBoot: BootstrapData = {
  space: { id: "sp-1", slug: "studio", name: "Sumi Studio", accent: "flame", owner_member_id: "m-owner", event_seq: 1, created_at: "2026-11-19T10:00:00Z" },
  current_member: { id: "m-owner", space_id: "sp-1", kind: "human", display_name: "Lisi", access_level: "owner", created_at: "2026-11-19T10:00:00Z" },
  members: [
    { id: "m-owner", space_id: "sp-1", kind: "human", display_name: "Lisi", access_level: "owner", created_at: "2026-11-19T10:00:00Z" },
    {
      id: "m-lin",
      space_id: "sp-1",
      kind: "agent",
      display_name: "Lin",
      access_level: "member",
      permissions: ["agent.create"],
      agent: {
        computer_id: "c-1",
        role_text: "Backend engineer",
        driver_kind: "acp",
        driver_config: { provider: "pi" },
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
        role_text: "Code reviewer focusing on API ergonomics and edge cases",
        driver_kind: "acp",
        driver_config: { provider: "pi" },
        runtime_state: "idle",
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
      next_seq: 2,
      read_seq: 1,
      unread_count: 0,
      mention_count: 0,
      notify_level: "mentions",
      following: false,
    },
  ],
  inbox: [
    {
      conversation_id: "conv-eng",
      kind: "public",
      title: "#engineering",
      unread_count: 1,
      mention_count: 1,
      needs_attention: true,
      reason: "mention",
      latest_seq: 2,
      latest_author_name: "Lin",
      latest_preview: "@Lisi ready for review",
      latest_at: "2026-11-19T10:20:00Z",
      following: false,
      notify_level: "mentions",
    },
  ],
  tasks: [
    {
      id: "t-14",
      space_id: "sp-1",
      number: 14,
      channel_id: "conv-eng",
      channel_slug: "engineering",
      title: "Unified read watermark",
      description: "Single conversation_states table",
      status: "in_progress",
      creator_member_id: "m-owner",
      assignee_member_id: "m-lin",
      assignee_display_name: "Lin",
      assignee_kind: "agent",
      revision: 2,
      message_count: 1,
      created_at: "2026-11-19T10:12:00Z",
      updated_at: "2026-11-19T10:15:00Z",
    },
  ],
  computers: [
    { id: "c-1", owner_member_id: "m-owner", name: "mac-studio", hostname: "mac.local", os: "macos", connection_status: "online", created_at: "2026-11-19T10:00:00Z" },
  ],
};

class MockEventSource {
  static CLOSED = 2;
  static latest: MockEventSource | null = null;
  readyState = 1;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  listeners = new Map<string, Set<(e: Event) => void>>();
  constructor() {
    MockEventSource.latest = this;
  }
  addEventListener(type: string, cb: (e: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }
  emit(type: string, data: unknown) {
    const ev = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }
  close() {
    this.readyState = MockEventSource.CLOSED;
  }
}

describe("Workbench", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    vi.spyOn(api, "bootstrap").mockResolvedValue(sampleBoot);
    vi.spyOn(api, "listInbox").mockResolvedValue({ items: sampleBoot.inbox });
    vi.spyOn(api, "listTasks").mockResolvedValue({ tasks: sampleBoot.tasks });
    vi.spyOn(api, "getTask").mockResolvedValue({ task: sampleBoot.tasks[0] });
    vi.spyOn(api, "markDone").mockResolvedValue({ ok: true });
    vi.spyOn(api, "listMessages").mockResolvedValue({
      read_seq: 1,
      following: false,
      messages: [
        {
          id: "msg-1",
          space_id: "sp-1",
          conversation_id: "conv-eng",
          seq: 1,
          author_member_id: "m-owner",
          author_display_name: "Lisi",
          author_kind: "human",
          kind: "text",
          body_markdown: "Split into tasks",
          attached_tasks: sampleBoot.tasks,
          created_at: "2026-11-19T10:12:00Z",
        },
      ],
    });
  });

  afterEach(() => {
    clearAllDraftsForTests();
    clearLastLocation();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("covers a narrow task list with its detail and preserves the filter on return", async () => {
    const width = window.innerWidth;
    try {
      window.innerWidth = 920;
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <Workbench spaceSlug="studio" onLogout={() => {}} />
        </QueryClientProvider>,
      );
      const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
      fireEvent.click(within(sidebar).getByRole("button", { name: /Tasks/ }));
      const filter = await screen.findByRole("textbox", { name: "Filter tasks" }) as HTMLInputElement;
      fireEvent.change(filter, { target: { value: "#14" } });
      fireEvent.click(await screen.findByRole("button", { name: /Unified read watermark/i }));
      await screen.findByText("Discussion");
      expect(filter.closest("main")?.hasAttribute("inert")).toBe(true);
      expect(screen.queryByRole("separator", { name: "Resize panel" })).toBeNull();
      window.innerWidth = 1280;
      fireEvent.resize(window);
      expect(await screen.findByRole("separator", { name: "Resize panel" })).toBeTruthy();
      expect(filter.closest("main")?.hasAttribute("inert")).toBe(false);
      window.innerWidth = 920;
      fireEvent.resize(window);
      fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
      expect(await screen.findByRole("textbox", { name: "Filter tasks" })).toBe(filter);
      expect(filter.value).toBe("#14");
    } finally {
      window.innerWidth = width;
    }
  });

  it("returns from a nested task to the correct thread and draft, including on Escape", async () => {
    const parent = (await api.listMessages("studio", "conv-eng")).messages[0];
    vi.mocked(api.listMessages).mockImplementation(async (_space, id) => ({
      read_seq: 1, following: true,
      ...(id === "th-return" ? { root: parent, messages: [] } : {
        messages: [{ ...parent, reply_count: 1, thread_conversation_id: "th-return" }],
      }),
    }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={vi.fn()} />
      </QueryClientProvider>,
    );
    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    fireEvent.click(within(sidebar).getByRole("button", { name: /^engineering$/i }));
    fireEvent.click(await screen.findByText("1 reply"));
    const box = await screen.findByRole("textbox", { name: "Reply in thread…" });
    fireEvent.change(box, { target: { value: "unsent draft" } });
    const openTask = async () => {
      const link = await waitFor(() => {
        const node = container.querySelector('[data-thread-msg-id] [data-ref-kind="task"]');
        expect(node).toBeTruthy();
        return node!;
      });
      fireEvent.click(link);
      return screen.findByRole("button", { name: "Back to thread" });
    };
    fireEvent.click(await openTask());
    const getDraft = async () => await screen.findByRole("textbox", { name: "Reply in thread…" }) as HTMLTextAreaElement;
    expect((await getDraft()).value).toBe("unsent draft");
    await openTask();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Reply in #14…" }), { key: "Escape" });
    expect((await getDraft()).value).toBe("unsent draft");
  });

  it("triages Inbox Done and opens dedicated Task DetailPane from channel", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    // Open Inbox from the sidebar, verify the mention row renders, and Done invokes markDone.
    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    fireEvent.click(within(sidebar).getByRole("button", { name: /Inbox/i }));
    const doneBtn = await screen.findByRole("button", { name: "Done" }, { timeout: 10000 });
    fireEvent.click(doneBtn);
    await waitFor(() => expect(api.markDone).toHaveBeenCalledWith("studio", "conv-eng"));

    // The sidebar shows which conversation a working agent is focused on (replacing role),
    // and shows the role on the second line for an idle agent with fade truncation.
    expect(within(sidebar).getByText("Working in #engineering")).toBeTruthy();
    expect(within(sidebar).queryByText("Backend engineer")).toBeNull();
    const roleEl = within(sidebar).getByText("Code reviewer focusing on API ergonomics and edge cases");
    expect(roleEl.className).toContain("fade-truncate");
    expect(within(sidebar).getByText("Lisi")).toBeTruthy();
    expect(within(sidebar).queryByText(/^owner$/i)).toBeNull();

    // Navigate to #engineering and click attached task #14 to open Right Detail Pane.
    fireEvent.click(within(sidebar).getByRole("button", { name: /^engineering$/i }));
    const taskRow = await screen.findByRole("button", { name: /Unified read watermark/i });
    fireEvent.click(taskRow);

    await waitFor(() => expect(api.getTask).toHaveBeenCalledWith("studio", "t-14"), { timeout: 10000 });
    expect(await screen.findByText("Discussion", {}, { timeout: 10000 })).toBeTruthy();
  }, 30000);

  it("renders a unified draggable 52px titlebar header for macOS traffic lights in desktop shell", async () => {
    sessionStorage.setItem("sumi.shell", "desktop");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    await screen.findByText("Sumi Studio");
    const titlebar = container.querySelector("[data-desktop-titlebar]") as HTMLElement | null;
    expect(titlebar).toBeTruthy();
    expect(titlebar?.className).toContain("h-[52px]");
    expect(titlebar?.className).toContain("titlebar-drag");
    expect(within(titlebar!).getByText("Sumi Studio")).toBeTruthy();
  });

  it("blends collapsed sidebar titlebar and shifts main header clear of traffic lights in desktop shell", async () => {
    sessionStorage.setItem("sumi.shell", "desktop");
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { container } = render(
        <QueryClientProvider client={qc}>
          <Workbench spaceSlug="studio" onLogout={() => {}} />
        </QueryClientProvider>,
      );

      const collapseBtn = await screen.findByRole("button", { name: "Collapse sidebar" });
      fireEvent.click(collapseBtn);

      await waitFor(() => {
        const main = container.querySelector("main");
        expect(main?.getAttribute("data-collapsed-main-offset")).toBe("true");
      });
      const titlebar = container.querySelector("[data-desktop-titlebar]") as HTMLElement | null;
      expect(titlebar?.className).toContain("bg-panel");

      const expandBtn = await screen.findByRole("button", { name: "Expand sidebar" });
      fireEvent.click(expandBtn);
      await waitFor(() => {
        const main = container.querySelector("main");
        expect(main?.getAttribute("data-collapsed-main-offset")).toBeNull();
      });
    } finally {
      sessionStorage.removeItem("sumi.shell");
    }
  });

  it("patches agent.state_changed from SSE without refetching bootstrap", async () => {
    const bootSpy = vi.spyOn(api, "bootstrap");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    expect(within(sidebar).getByText("Working in #engineering")).toBeTruthy();
    const callsBefore = bootSpy.mock.calls.length;

    MockEventSource.latest?.emit("agent.state_changed", {
      member_id: "m-lin",
      runtime_state: "idle",
      focus_conversation_id: "",
    });

    await waitFor(() => expect(within(sidebar).queryByText("Working in #engineering")).toBeNull());
    expect(within(sidebar).getByText("Backend engineer")).toBeTruthy();
    expect(bootSpy.mock.calls.length).toBe(callsBefore);
  });

  it("reconnects EventSource and refreshes queries immediately on sumi:resume", async () => {
    const bootSpy = vi.spyOn(api, "bootstrap");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    await screen.findByRole("complementary", { name: "Sidebar" });
    const firstES = MockEventSource.latest;
    expect(firstES).not.toBeNull();
    const callsBefore = bootSpy.mock.calls.length;

    window.dispatchEvent(new CustomEvent("sumi:resume"));

    await waitFor(() => expect(MockEventSource.latest).not.toBe(firstES));
    await waitFor(() => expect(bootSpy.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("recreates EventSource with backoff when WebKit closes it on HTTP 502/503 error", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    await screen.findByRole("complementary", { name: "Sidebar" });
    const firstES = MockEventSource.latest;
    expect(firstES).not.toBeNull();

    // Simulate WebKit permanently closing EventSource on HTTP 502 from a recovering proxy.
    firstES!.readyState = MockEventSource.CLOSED;
    firstES!.onerror?.(new Event("error"));

    await waitFor(() => expect(MockEventSource.latest).not.toBe(firstES), { timeout: 2500 });
  });

  it("toggles sidebar with Cmd+B, opens shortcuts with Cmd+/, and searches messages in Cmd+K", async () => {
    const searchSpy = vi.spyOn(api, "searchMessages").mockResolvedValue({
      hits: [
        {
          message_id: "msg-1",
          conversation_id: "conv-eng",
          conversation_kind: "public",
          conversation_title: "#engineering",
          seq: 1,
          author_member_id: "m-owner",
          author_display_name: "Lisi",
          author_kind: "human",
          snippet: "Split into tasks",
          created_at: "2026-11-19T10:12:00Z",
        },
      ],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("complementary", { name: "Sidebar" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(screen.queryByRole("complementary", { name: "Sidebar" })).toBeNull();
    // Collapsed rail keeps quick navigation for Jump, Inbox, and Tasks.
    const rail = screen.getByRole("navigation", { name: "Spaces" });
    expect(within(rail).getByRole("button", { name: "Search" })).toBeTruthy();
    expect(within(rail).getByRole("button", { name: "Inbox" })).toBeTruthy();
    expect(within(rail).getByRole("button", { name: "Tasks" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "/", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByPlaceholderText(/Search channels/i), { target: { value: "Split" } });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith("studio", "Split", { limit: 8 }));
    expect(await within(palette).findByText("into tasks")).toBeTruthy();
    expect(within(palette).getByRole("tab", { name: "Artifacts" })).toBeTruthy();
  });

  it("opens the same New agent form prefilled when copying an existing agent", async () => {
    const createSpy = vi.spyOn(api, "createAgent").mockResolvedValue({
      agent: {
        id: "m-lin-2",
        space_id: "sp-1",
        kind: "agent",
        display_name: "Lin_2",
        access_level: "member",
        agent: { computer_id: "c-1", role_text: "Backend engineer", driver_kind: "acp", driver_config: { provider: "pi" }, runtime_state: "idle" },
        created_at: "2026-11-19T10:30:00Z",
      },
    });
    vi.spyOn(api, "createDM").mockResolvedValue({
      conversation: {
        id: "dm-lin-2",
        space_id: "sp-1",
        kind: "dm",
        peer_member_id: "m-lin-2",
        peer_display_name: "Lin_2",
        peer_kind: "agent",
        next_seq: 1,
        read_seq: 0,
        unread_count: 0,
        mention_count: 0,
        following: false,
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Agents" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy Lin to new agent" }));

    const dialog = await screen.findByRole("dialog", { name: "New agent" });
    expect(((await within(dialog).findByLabelText("Name")) as HTMLInputElement).value).toBe("Lin_2");
    expect((within(dialog).getByLabelText("Role") as HTMLTextAreaElement).value).toBe("Backend engineer");

    fireEvent.click(within(dialog).getByRole("button", { name: "Create agent" }));
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith("studio", expect.objectContaining({
        display_name: "Lin_2",
        role_text: "Backend engineer",
        avatar_seed: expect.stringMatching(/^preset:/),
        computer_id: "c-1",
        driver_kind: "acp",
        driver_config: { provider: "pi" },
      })),
    );
  });

  it("remembers the last visited space and channel across restarts and falls back if removed", async () => {
    const secondSpace = {
      id: "sp-2",
      slug: "ops",
      name: "Ops Space",
      accent: "flame" as const,
      owner_member_id: "m-owner",
      event_seq: 1,
      created_at: "2026-11-19T10:00:00Z",
    };
    const opsBoot: BootstrapData = {
      ...sampleBoot,
      space: secondSpace,
      conversations: [
        {
          id: "conv-ops-alerts",
          space_id: "sp-2",
          kind: "public",
          slug: "alerts",
          topic: "Production alerts",
          next_seq: 1,
          read_seq: 1,
          unread_count: 0,
          mention_count: 0,
          notify_level: "mentions",
          following: false,
        },
      ],
    };
    vi.spyOn(api, "me").mockResolvedValue({
      user: { id: "u-1", email: "lisi@example.com", display_name: "Lisi", created_at: "2026-11-19T10:00:00Z" },
      spaces: [sampleBoot.space, secondSpace],
    });
    const bootSpy = vi.spyOn(api, "bootstrap").mockImplementation(async (slug) => (slug === "ops" ? opsBoot : sampleBoot));
    vi.spyOn(api, "listMessages").mockResolvedValue({ read_seq: 1, following: false, messages: [] });

    // First session: switch to the second space and open #alerts.
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = render(
      <QueryClientProvider client={qc1}>
        <App />
      </QueryClientProvider>,
    );
    await screen.findByText("Sumi Studio");
    fireEvent.click(screen.getByRole("button", { name: "Space Ops Space" }));
    const opsSidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    fireEvent.click(await within(opsSidebar).findByRole("button", { name: /^alerts$/i }));
    await screen.findByText("Production alerts");
    first.unmount();

    // Restart: App lands directly in Ops Space -> #alerts (even though inbox is non-empty).
    bootSpy.mockClear();
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const second = render(
      <QueryClientProvider client={qc2}>
        <App />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Production alerts")).toBeTruthy();
    expect(bootSpy).toHaveBeenCalledWith("ops");
    second.unmount();

    // Stale saved channel falls back cleanly to the first visible channel in sidebar order.
    writeLastSpaceView("studio", { kind: "conversation", convID: "conv-deleted" });
    const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const third = render(
      <QueryClientProvider client={qc3}>
        <App />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Core runtime")).toBeTruthy();
    third.unmount();

    // Switching to an unvisited space opens its first visible sidebar channel (ungrouped before grouped), even with unread inbox.
    clearLastLocation();
    const opsMultiBoot: BootstrapData = {
      ...opsBoot,
      conversations: [
        {
          id: "conv-ops-grouped",
          space_id: "sp-2",
          kind: "public",
          slug: "aaa-grouped",
          topic: "Grouped topic",
          next_seq: 1,
          read_seq: 1,
          unread_count: 0,
          mention_count: 0,
          notify_level: "mentions",
          following: false,
        },
        {
          id: "conv-ops-first",
          space_id: "sp-2",
          kind: "public",
          slug: "general",
          topic: "Ops general",
          next_seq: 1,
          read_seq: 1,
          unread_count: 0,
          mention_count: 0,
          notify_level: "mentions",
          following: false,
        },
      ],
      channel_groups: [
        {
          id: "grp-1",
          space_id: "sp-2",
          name: "Infra",
          position: 0,
          collapsed: false,
          conversation_ids: ["conv-ops-grouped"],
          created_at: "2026-11-19T10:00:00Z",
        },
      ],
    };
    bootSpy.mockImplementation(async (slug) => (slug === "ops" ? opsMultiBoot : sampleBoot));
    const qc4 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc4}>
        <App />
      </QueryClientProvider>,
    );
    await screen.findByText("Core runtime");
    fireEvent.click(screen.getByRole("button", { name: "Space Ops Space" }));
    expect(await screen.findByText("Ops general")).toBeTruthy();
  });

  it("omits sidebar/rail working indicators while exposing agent context menu, DM draft indicator, unread jump shortcut, and Unread palette group", async () => {
    const dmLin = {
      id: "dm-lin",
      space_id: "sp-1",
      kind: "dm" as const,
      peer_member_id: "m-lin",
      peer_display_name: "Lin",
      peer_kind: "agent" as const,
      next_seq: 3,
      read_seq: 1,
      unread_count: 2,
      mention_count: 0,
      following: false,
    };
    const unreadBoot: BootstrapData = {
      ...sampleBoot,
      conversations: [
        { ...sampleBoot.conversations[0], unread_count: 1, mention_count: 1 },
        dmLin,
      ],
    };
    vi.spyOn(api, "bootstrap").mockResolvedValue(unreadBoot);
    const ctrlSpy = vi.spyOn(api, "controlAgent").mockResolvedValue({ ok: true });
    writeDraft("dm-lin", { text: "follow up later", replyTo: null });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });

    // DM row shows unsent draft pencil indicator.
    expect(within(sidebar).getByLabelText("Has draft")).toBeTruthy();

    // Sidebar Agents header omits the working-count badge, and the rail Agents icon omits the breathing busy dot.
    expect(within(sidebar).queryByRole("button", { name: /^\d+ working$/i })).toBeNull();
    const railAgentsBtn = screen.getByRole("button", { name: "Agents" });
    expect(railAgentsBtn.getAttribute("title")).toBe("Agents");
    expect(railAgentsBtn.querySelector(".bg-nav-busy")).toBeNull();

    // Agent right-click context menu allows quick stop/inspect actions.
    fireEvent.contextMenu(within(sidebar).getByRole("button", { name: /Lin/ }));
    const menu = await screen.findByRole("menu", { name: "Lin menu" });
    expect(within(menu).getByRole("menuitem", { name: "Open workspace" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Stop turn" }));
    await waitFor(() => expect(ctrlSpy).toHaveBeenCalledWith("studio", "m-lin", "stop_turn"));

    // Cmd+K surfaces the Unread group at the top.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    expect(within(palette).getByText("Unread")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    // First landing opens #engineering (first visible channel). Alt+Shift+ArrowDown jumps to the remaining unread conversation (DM with Lin).
    expect(await screen.findByRole("heading", { name: "engineering" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "ArrowDown", altKey: true, shiftKey: true });
    expect(await screen.findByRole("heading", { name: "Lin" })).toBeTruthy();
  });

  it("cycles sidebar footer theme button through system, light, and dark", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(sampleBoot);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    const btn = within(sidebar).getByRole("button", { name: "Theme: System (switch to Light)" });
    fireEvent.click(btn);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(within(sidebar).getByRole("button", { name: "Theme: Light (switch to Dark)" })).toBeTruthy();

    fireEvent.click(within(sidebar).getByRole("button", { name: "Theme: Light (switch to Dark)" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(within(sidebar).getByRole("button", { name: "Theme: Dark (switch to System)" })).toBeTruthy();

    fireEvent.click(within(sidebar).getByRole("button", { name: "Theme: Dark (switch to System)" }));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(within(sidebar).getByRole("button", { name: "Theme: System (switch to Light)" })).toBeTruthy();
  });

  it("renders mobile 4-tab shell, pushes full-screen conversation and detail pane, and navigates back", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(sampleBoot);
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [], read_seq: 0, following: false, has_more: false });
    vi.spyOn(api, "listConversationMembers").mockResolvedValue({ members: sampleBoot.members });
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));

    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <Workbench spaceSlug="studio" onLogout={() => {}} />
        </QueryClientProvider>,
      );

      // L1: Bottom 4-tab bar is visible on Home, desktop sidebar is absent.
      const mobileNav = await screen.findByRole("navigation", { name: "Mobile navigation" });
      expect(within(mobileNav).getByRole("button", { name: "Home" })).toBeTruthy();
      expect(within(mobileNav).getByRole("button", { name: /Inbox/ })).toBeTruthy();
      expect(within(mobileNav).getByRole("button", { name: "Tasks" })).toBeTruthy();
      expect(within(mobileNav).getByRole("button", { name: "Manage" })).toBeTruthy();
      expect(screen.queryByRole("complementary", { name: "Sidebar" })).toBeNull();

      // L2: Tapping a channel opens full-screen conversation and hides bottom nav.
      fireEvent.click(screen.getByRole("button", { name: "engineering" }));
      expect(await screen.findByRole("heading", { name: "engineering" })).toBeTruthy();
      expect(screen.queryByRole("navigation", { name: "Mobile navigation" })).toBeNull();

      // L3: Opening channel members from the mobile overflow menu overlays DetailPane with a Back button.
      fireEvent.click(screen.getByRole("button", { name: "Channel actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Members/ }));
      const backButtons = await screen.findAllByRole("button", { name: "Back" });
      expect(backButtons.length).toBeGreaterThanOrEqual(2);

      // Close L3 DetailPane, then pop L2 back to L1 Home.
      fireEvent.click(backButtons[backButtons.length - 1]);
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(await screen.findByRole("navigation", { name: "Mobile navigation" })).toBeTruthy();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("shows a restrained bottom-right square dot on inactive spaces with unread messages", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(sampleBoot);
    const otherSpace = {
      ...sampleBoot.space,
      id: "sp-2",
      slug: "ops",
      name: "Ops",
      has_unread: true,
      needs_attention: true,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" spaces={[sampleBoot.space, otherSpace]} onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const rail = await screen.findByRole("navigation", { name: "Spaces" });
    expect(within(rail).getByLabelText("Ops has unread notifications")).toBeTruthy();
    expect(within(rail).queryByLabelText("Sumi Studio has unread notifications")).toBeNull();
  });

  it("pins a channel to the top of the sidebar via context menu", async () => {
    const bootWithTwo: BootstrapData = {
      ...sampleBoot,
      conversations: [
        sampleBoot.conversations[0],
        {
          id: "conv-ops",
          space_id: "sp-1",
          kind: "public",
          slug: "ops",
          topic: "Operations",
          next_seq: 1,
          read_seq: 1,
          unread_count: 0,
          mention_count: 0,
          notify_level: "mentions",
          following: false,
        },
      ],
    };
    const bootAfterPin: BootstrapData = {
      ...bootWithTwo,
      conversations: bootWithTwo.conversations.map((c) => (c.id === "conv-ops" ? { ...c, pinned: true } : c)),
    };
    vi.spyOn(api, "bootstrap").mockResolvedValueOnce(bootWithTwo).mockResolvedValue(bootAfterPin);
    const pinSpy = vi.spyOn(api, "setConversationPinned").mockResolvedValue({ ok: true, pinned: true });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" spaces={[sampleBoot.space]} onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    const opsBtn = within(sidebar).getByRole("button", { name: "ops" });
    fireEvent.contextMenu(opsBtn);

    const menu = await screen.findByRole("menu", { name: "#ops menu" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Pin channel" }));

    await waitFor(() => {
      expect(pinSpy).toHaveBeenCalledWith("studio", "conv-ops", true);
    });
    expect(await within(sidebar).findByLabelText("Pinned")).toBeTruthy();
    const channelBtns = within(sidebar)
      .getAllByRole("button")
      .map((b) => b.textContent?.trim())
      .filter((t) => t === "ops" || t === "engineering");
    expect(channelBtns).toEqual(["ops", "engineering"]);
  });

  it("focuses the channel composer after switching or re-selecting via JumpDialog search", async () => {
    const bootWithTwo: BootstrapData = {
      ...sampleBoot,
      conversations: [
        sampleBoot.conversations[0],
        {
          id: "conv-ops",
          space_id: "sp-1",
          kind: "public",
          slug: "ops",
          topic: "Operations",
          next_seq: 1,
          read_seq: 1,
          unread_count: 0,
          mention_count: 0,
          notify_level: "mentions",
          following: false,
        },
      ],
    };
    vi.spyOn(api, "bootstrap").mockResolvedValue(bootWithTwo);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" spaces={[sampleBoot.space]} onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const sidebar = await screen.findByRole("complementary", { name: "Sidebar" });
    const jumpBtn = within(sidebar).getByRole("button", { name: "Search" });

    // Open JumpDialog from sidebar button (prevFocus = jumpBtn), search for #ops, select with Enter.
    jumpBtn.focus();
    fireEvent.click(jumpBtn);
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    const searchInput = within(palette).getByPlaceholderText(/Search channels/i);
    fireEvent.change(searchInput, { target: { value: "ops" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    const opsComposer = await screen.findByRole("textbox", { name: "Message #ops" });
    await waitFor(() => {
      expect(document.activeElement).toBe(opsComposer);
    });

    // Re-open JumpDialog from sidebar button and select the SAME channel (#ops) — focus should still move to composer.
    jumpBtn.focus();
    fireEvent.click(jumpBtn);
    const palette2 = await screen.findByRole("dialog", { name: "Command palette" });
    const searchInput2 = within(palette2).getByPlaceholderText(/Search channels/i);
    fireEvent.change(searchInput2, { target: { value: "ops" } });
    fireEvent.keyDown(searchInput2, { key: "Enter" });

    await waitFor(() => {
      expect(document.activeElement).toBe(opsComposer);
    });

    // Open JumpDialog and cancel with Escape — focus should restore to the previous trigger (jumpBtn).
    jumpBtn.focus();
    fireEvent.click(jumpBtn);
    await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(document.activeElement).toBe(jumpBtn);
    });
  });

  it("auto-focuses TaskDetail reply box when opened from search and returns focus to channel composer on Escape", async () => {
    vi.spyOn(api, "bootstrap").mockResolvedValue(sampleBoot);
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [], read_seq: 1, following: false, has_more: false });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Workbench spaceSlug="studio" spaces={[sampleBoot.space]} onLogout={() => {}} />
      </QueryClientProvider>,
    );

    const engComposer = await screen.findByRole("textbox", { name: "Message #engineering" });
    const sidebar = screen.getByRole("complementary", { name: "Sidebar" });
    const jumpBtn = within(sidebar).getByRole("button", { name: "Search" });
    jumpBtn.focus();
    fireEvent.click(jumpBtn);

    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    const searchInput = within(palette).getByPlaceholderText(/Search channels/i);
    fireEvent.change(searchInput, { target: { value: "Unified read watermark" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    const taskReply = await screen.findByRole("textbox", { name: "Reply in #14…" });
    await waitFor(() => {
      expect(document.activeElement).toBe(taskReply);
    });

    // Pressing Escape in an empty ReplyBox closes DetailPane and returns focus to the channel composer.
    fireEvent.keyDown(taskReply, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Reply in #14…" })).toBeNull();
      expect(document.activeElement).toBe(engComposer);
    });
  });
});
