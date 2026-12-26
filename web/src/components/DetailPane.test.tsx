import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentTemplatesForTests, listAgentTemplates, saveAgentTemplate } from "../agentTemplates";
import { api, type BootstrapData, type Member, type Message, type Task } from "../api";
import { DetailPane, detailFitsView, isCompactDetailTarget } from "./DetailPane";

const boot = { members: [], tasks: [], computers: [], conversations: [], inbox: [], current_member: { access_level: "owner" } } as unknown as BootstrapData;

const lisi = { id: "m-lisi", space_id: "s", kind: "human" as const, display_name: "Lisi", access_level: "owner" as const, created_at: "2026-11-19T10:00:00Z" };
const sam = { id: "m-sam", space_id: "s", kind: "human" as const, display_name: "Sam", access_level: "member" as const, created_at: "2026-11-19T10:00:00Z" };
const lin = {
  id: "m-lin",
  space_id: "s",
  kind: "agent" as const,
  display_name: "Lin",
  access_level: "member" as const,
  agent: { role_text: "Backend engineer", driver_kind: "acp" as const, runtime_state: "idle" as const },
  created_at: "2026-11-19T10:00:00Z",
};
const roster = { ...boot, members: [lisi, lin, sam], current_member: lisi } as unknown as BootstrapData;

const task = {
  id: "t-14",
  space_id: "s",
  number: 14,
  channel_id: "conv-eng",
  channel_slug: "engineering",
  conversation_id: "conv-task",
  title: "Unified read watermark",
  description: "",
  status: "in_progress",
  creator_member_id: lisi.id,
  revision: 1,
  message_count: 1,
  created_at: "2026-11-19T10:12:00Z",
  updated_at: "2026-11-19T10:15:00Z",
} as Task;

function reply(seq: number, author: Member = sam, body = `reply ${seq}`): Message {
  return {
    id: `tr-${seq}`,
    space_id: "s",
    conversation_id: "th-1",
    seq,
    author_member_id: author.id,
    author_display_name: author.display_name,
    author_kind: author.kind,
    kind: "text",
    body_markdown: body,
    created_at: new Date(Date.UTC(2026, 10, 19, 10, seq)).toISOString(),
  };
}

function renderPane(target: Parameters<typeof DetailPane>[0]["target"], data: BootstrapData = roster) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <DetailPane spaceSlug="s" boot={data} target={target} onClose={() => {}} onSelectTarget={() => {}} />
    </QueryClientProvider>,
  );
  return { ...view, qc };
}

function sizeStream(el: Element | null, height: number) {
  if (!el) throw new Error("stream not found");
  Object.defineProperty(el, "scrollHeight", { value: height, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: 100, configurable: true });
  return el as HTMLElement;
}

beforeEach(() => {
  vi.spyOn(api, "listConversationMembers").mockResolvedValue({ members: [lin, sam] });
  vi.spyOn(api, "sendMessage").mockResolvedValue({ message: reply(9, lisi, "sent") });
});

afterEach(() => {
  try {
    localStorage?.removeItem?.("sumi.pref.task_details_collapsed");
  } catch {
    // ignore unavailable storage in test environments
  }
  clearAgentTemplatesForTests();
  vi.restoreAllMocks();
});

describe("ThreadDetail", () => {
  it("starts from the server following state and toggles it", async () => {
    let following = false;
    vi.spyOn(api, "listMessages").mockImplementation(async () => ({ messages: [], read_seq: 0, following }));
    const setFollowing = vi.spyOn(api, "setFollowing").mockImplementation(async (_s, _c, next) => {
      following = next;
      return { ok: true };
    });
    renderPane({ kind: "thread", threadConvID: "th-1", rootMessageID: "m1", parentSlug: "general" });
    fireEvent.click(await screen.findByRole("button", { name: "Follow" }, { timeout: 3000 }));
    await waitFor(() => expect(setFollowing).toHaveBeenCalledWith("s", "th-1", true));
    expect(await screen.findByRole("button", { name: "Following" })).toBeTruthy();
  });

  it("completes mentions in the reply box without sending", async () => {
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1), reply(2)], read_seq: 0, following: true });
    renderPane({ kind: "thread", threadConvID: "th-1", rootMessageID: "m1", parentSlug: "general" });
    await screen.findByText("reply 2");

    const box = screen.getByRole("textbox", { name: "Reply in thread…" });
    fireEvent.change(box, { target: { value: "@" } });
    const list = await screen.findByRole("listbox", { name: "Mention candidates" });
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining("Lin"), expect.stringContaining("Sam")]);

    fireEvent.keyDown(box, { key: "Enter" });
    expect((box as HTMLTextAreaElement).value).toBe("@Lin ");
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("follows new replies and offers a jump pill when parked", async () => {
    let messages = [reply(1), reply(2)];
    vi.spyOn(api, "listMessages").mockImplementation(async () => ({ messages, read_seq: 0, following: true }));
    const { container, qc } = renderPane({ kind: "thread", threadConvID: "th-1", rootMessageID: "m1", parentSlug: "general" });
    const stream = sizeStream(container.querySelector("div.overflow-y-auto"), 600);
    await screen.findByText("reply 2");
    expect(stream.scrollTop).toBe(600);

    stream.scrollTop = 60;
    fireEvent.scroll(stream);
    messages = [reply(1), reply(2), reply(3)];
    sizeStream(stream, 700);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["messages", "s", "th-1"] });
    });

    expect(await screen.findByText("reply 3")).toBeTruthy();
    expect(stream.scrollTop).toBe(60);
    fireEvent.click(screen.getByRole("button", { name: /1 new message/ }));
    expect(stream.scrollTop).toBe(700);
  });
});

describe("ThreadDetail root", () => {
  it("shows the channel root message first, then the replies", async () => {
    const root: Message = { ...reply(7, lisi, "root in the channel"), id: "m1", conversation_id: "conv-general" };
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1), reply(2)], read_seq: 0, following: true, root });
    const { container } = renderPane({ kind: "thread", threadConvID: "th-1", rootMessageID: "m1", parentSlug: "general" });
    await screen.findByText("reply 2");
    const items = Array.from(container.querySelectorAll("[data-thread-msg-id]"));
    expect(items.map((el) => el.getAttribute("data-thread-msg-id"))).toEqual(["m1", "tr-1", "tr-2"]);
    expect(items[0].textContent).toContain("root in the channel");
    expect(items[0].textContent).toContain("2 replies");
    expect(items[1].className).not.toContain("border-line");
  });

  it("does not treat the first reply as the root when the root is gone", async () => {
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1), reply(2)], read_seq: 0, following: true });
    const { container } = renderPane({ kind: "thread", threadConvID: "th-1", rootMessageID: "m1", parentSlug: "general" });
    await screen.findByText("reply 2");
    const first = container.querySelector("[data-thread-msg-id]");
    expect(first?.className).not.toContain("border-line");
    expect(screen.queryByText(/replies/)).toBeNull();
  });
});

describe("TaskDetail", () => {
  it("keeps task changes in history and replies in the discussion", async () => {
    vi.spyOn(api, "getTask").mockResolvedValue({ task });
    const event: Message = { ...reply(1), kind: "action", action_kind: "task_event",
      payload_json: JSON.stringify({ op: "status_changed", from: "in_progress", to: "done", task_number: 14 }) };
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [event, reply(2)], read_seq: 0, following: true });
    const { container } = renderPane({ kind: "task", taskID: task.id });
    await screen.findByText("reply 2");
    expect(container.querySelectorAll("[data-task-msg-id]")).toHaveLength(1);
    const history = container.querySelector("details")!;
    expect(history.open).toBe(false);
    fireEvent.click(history.querySelector("summary")!);
    expect(history.open).toBe(true);
    expect(history.textContent).toContain("from in progress to done");
  });

  it("keeps the discussion pinned to new messages", async () => {
    vi.spyOn(api, "getTask").mockResolvedValue({ task });
    let messages = [reply(1)];
    vi.spyOn(api, "listMessages").mockImplementation(async () => ({ messages, read_seq: 0, following: true }));
    const { container, qc } = renderPane({ kind: "task", taskID: task.id });
    await screen.findByRole("textbox", { name: "Reply in #14…" });
    const stream = sizeStream(container.querySelector("div.overflow-y-auto.scroll-thin"), 400);
    await screen.findByText("reply 1");
    expect(stream.scrollTop).toBe(400);

    stream.scrollTop = 40;
    fireEvent.scroll(stream);
    messages = [reply(1), reply(2)];
    sizeStream(stream, 500);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["messages", "s", "conv-task"] });
    });

    expect(await screen.findByText("reply 2")).toBeTruthy();
    expect(stream.scrollTop).toBe(40);
    fireEvent.click(screen.getByRole("button", { name: /1 new message/ }));
    expect(stream.scrollTop).toBe(500);
  });

  it("sends on Cmd/Ctrl+Enter by default and keeps a newline on Enter", async () => {
    vi.spyOn(api, "getTask").mockResolvedValue({ task });
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1)], read_seq: 0, following: true });
    renderPane({ kind: "task", taskID: task.id });
    const box = (await screen.findByRole("textbox", { name: "Reply in #14…" })) as HTMLTextAreaElement;
    act(() => box.focus());

    fireEvent.change(box, { target: { value: "first line" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);

    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("s", "conv-task", "first line", undefined, [], undefined, expect.any(String)));
    await waitFor(() => expect(box.value).toBe(""));
    expect(document.activeElement).toBe(box);
  });

  it("edits title and description inline via amendTask", async () => {
    vi.spyOn(api, "getTask").mockResolvedValue({ task });
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [], read_seq: 0, following: true });
    const amend = vi.spyOn(api, "amendTask").mockResolvedValue({
      task: { ...task, title: "Updated title", description: "More context", revision: 2 },
    });
    renderPane({ kind: "task", taskID: task.id });

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Task title" }), { target: { value: "Updated title" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Task description" }), { target: { value: "More context" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(amend).toHaveBeenCalledWith("s", task.id, {
        title: "Updated title",
        description: "More context",
        expected_revision: 1,
      }),
    );
  });

  it("uses custom selects for status/assignee and toggles Claim/Unclaim correctly", async () => {
    vi.spyOn(api, "getTask").mockResolvedValue({ task });
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [], read_seq: 0, following: true });
    const updateStatus = vi.spyOn(api, "updateTaskStatus").mockResolvedValue({ task: { ...task, status: "in_review" } });
    const assign = vi.spyOn(api, "assignTask").mockResolvedValue({ task: { ...task, assignee_member_id: lin.id } });
    const claim = vi.spyOn(api, "claimTask").mockResolvedValue({ task: { ...task, assignee_member_id: lisi.id } });

    const { container } = renderPane({ kind: "task", taskID: task.id });
    const statusTrigger = await screen.findByRole("button", { name: "Task status" });
    expect(container.querySelector("select")).toBeNull();

    fireEvent.click(statusTrigger);
    fireEvent.click(screen.getByRole("option", { name: /Review/ }));
    await waitFor(() => expect(updateStatus).toHaveBeenCalledWith("s", task.id, "in_review"));

    fireEvent.click(screen.getByRole("button", { name: "Task assignee" }));
    fireEvent.click(screen.getByRole("option", { name: /Lin/ }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("s", task.id, lin.id));

    fireEvent.click(screen.getByRole("button", { name: "Claim" }));
    await waitFor(() => expect(claim).toHaveBeenCalledWith("s", task.id));
  });

  it("collapses and expands task details while keeping summary visible and honoring Edit", async () => {
    const detailedTask = {
      ...task,
      description: "Detailed rollout plan for the unified watermark.",
      assignee_member_id: lin.id,
      assignee_display_name: lin.display_name,
      assignee_kind: lin.kind,
    };
    vi.spyOn(api, "getTask").mockResolvedValue({ task: detailedTask });
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1)], read_seq: 0, following: true });

    renderPane({ kind: "task", taskID: detailedTask.id });
    expect(await screen.findByText("Detailed rollout plan for the unified watermark.")).toBeTruthy();

    // Status and assignee selects fit their value and share a minimum width, so short values
    // still line up instead of sitting in an oversized box.
    const statusWrap = screen.getByRole("button", { name: "Task status" }).parentElement!;
    const assigneeWrap = screen.getByRole("button", { name: "Task assignee" }).parentElement!;
    for (const wrap of [statusWrap, assigneeWrap]) {
      expect(wrap.className).toContain("w-fit");
      expect(wrap.className).toContain("min-w-[132px]");
    }

    fireEvent.click(screen.getByRole("button", { name: "Collapse task details" }));
    expect(screen.queryByText("Detailed rollout plan for the unified watermark.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Task status" })).toBeNull();
    expect(screen.getByText("Unified read watermark")).toBeTruthy();
    expect(screen.getByText("Doing")).toBeTruthy();
    expect(screen.getByText("Lin")).toBeTruthy();

    // Clicking Edit while collapsed opens the inline editor immediately.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("textbox", { name: "Task title" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Task status" })).toBeNull();

    // Clicking the compact summary expands the details back.
    fireEvent.click(screen.getByRole("button", { name: "Expand task details" }));
    expect(screen.getByText("Detailed rollout plan for the unified watermark.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Task status" })).toBeTruthy();
  });
});

describe("AgentDetail activity", () => {
  function renderAgent(activity: { tool?: string; stalled_seconds?: number }) {
    const member = {
      id: "a1",
      kind: "agent",
      display_name: "Lin",
      agent: { role_text: "", driver_kind: "builtin", runtime_state: "working", activity },
    };
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={data} target={{ kind: "agent", memberID: "a1" }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );
  }

  it("shows the running tool", () => {
    renderAgent({ tool: "execute" });
    expect(screen.getByText("Running execute")).toBeTruthy();
  });

  it("warns when a tool has been silent", () => {
    renderAgent({ tool: "execute", stalled_seconds: 720 });
    expect(screen.getByText("execute: no output for 12 min")).toBeTruthy();
  });

  it("renders activity steps in reverse chronological order and omits date headers for single-day today", async () => {
    const now = new Date();
    const t1 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 10, 0).toISOString();
    const t2 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 12, 0).toISOString();
    vi.spyOn(api, "listAgentActivity").mockResolvedValue({
      steps: [
        { id: "s1", tool: "read_file", input: "older.ts", status: "done", started_at: t1 },
        { id: "s2", tool: "edit_file", input: "newer.ts", status: "done", started_at: t2 },
      ],
      updated_at: t2,
    });

    const member = {
      id: "a1",
      kind: "agent",
      display_name: "Lin",
      agent: { role_text: "", driver_kind: "builtin", runtime_state: "online" },
    };
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    const qc = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={data} target={{ kind: "agent", memberID: "a1" }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    await screen.findByText("newer.ts");
    const items = Array.from(container.querySelectorAll("ol li")).map((li) => li.textContent ?? "");
    expect(items[0]).toContain("newer.ts");
    expect(items[1]).toContain("older.ts");
    expect(screen.queryByText("Today")).toBeNull();
  });

  it("renders concise date headers when activity spans multiple days", async () => {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 18, 30, 0).toISOString();
    const todayEarly = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).toISOString();
    const todayLate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 5, 0).toISOString();
    vi.spyOn(api, "listAgentActivity").mockResolvedValue({
      steps: [
        { id: "s1", tool: "bash", input: "yesterday-cmd", status: "done", started_at: yesterday },
        { id: "s2", tool: "read_file", input: "today-early.ts", status: "done", started_at: todayEarly },
        { id: "s3", tool: "edit_file", input: "today-late.ts", status: "done", started_at: todayLate },
      ],
      updated_at: todayLate,
    });

    const member = {
      id: "a1",
      kind: "agent",
      display_name: "Lin",
      agent: { role_text: "", driver_kind: "builtin", runtime_state: "online" },
    };
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    const qc = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={data} target={{ kind: "agent", memberID: "a1" }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    await screen.findByText("today-late.ts");
    expect(screen.getByText("Today")).toBeTruthy();
    expect(screen.getByText("Yesterday")).toBeTruthy();
    const items = Array.from(container.querySelectorAll("ol li")).map((li) => li.textContent ?? "");
    expect(items[0]).toContain("today-late.ts");
    expect(items[1]).toContain("today-early.ts");
    expect(items[2]).toContain("yesterday-cmd");
  });

  it("compacts deeply nested relative file paths and keeps duration/status in the right meta column", async () => {
    const now = new Date();
    const t1 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 58, 50).toISOString();
    vi.spyOn(api, "listAgentActivity").mockResolvedValue({
      steps: [
        {
          id: "s1",
          tool: "File ../../../../../Workspace/gh/abcdlsj/sumi/web/src/api.ts",
          status: "done",
          started_at: t1,
          duration_ms: 5,
        },
      ],
      updated_at: t1,
    });

    const member = {
      id: "a1",
      kind: "agent",
      display_name: "Lin",
      agent: { role_text: "", driver_kind: "builtin", runtime_state: "online" },
    };
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={data} target={{ kind: "agent", memberID: "a1" }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    const titleEl = await screen.findByText("File · …/web/src/api.ts");
    expect(titleEl.getAttribute("title")).toBe("File ../../../../../Workspace/gh/abcdlsj/sumi/web/src/api.ts");
    expect(screen.getByText("5ms")).toBeTruthy();
  });

  it("switches to the Workspace tab and previews a file", async () => {
    const listSpy = vi.spyOn(api, "listAgentWorkspace").mockResolvedValue({
      root_path: "/tmp/agents/a1/workspace",
      path: "",
      entries: [{ name: "notes.md", path: "notes.md", is_dir: false, size: 12, mtime_ms: Date.now() }],
    });
    const readSpy = vi.spyOn(api, "readAgentWorkspaceFile").mockResolvedValue({
      path: "notes.md",
      size: 12,
      mtime_ms: Date.now(),
      binary: false,
      encoding: "utf8",
      content: "Hello world!",
    });

    renderAgent({});
    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    await waitFor(() => expect(listSpy).toHaveBeenCalledWith("s", "a1", "", false));
    fireEvent.click(await screen.findByRole("button", { name: /notes\.md/ }));
    await waitFor(() => expect(readSpy).toHaveBeenCalledWith("s", "a1", "notes.md"));
    expect(await screen.findByText("Hello world!")).toBeTruthy();
  });

  it("previews HTML files in Workspace with Code toggle and hides the redundant directory toolbar", async () => {
    const htmlSource = "<!doctype html><html><body><h1>Redesign</h1></body></html>";
    vi.spyOn(api, "listAgentWorkspace").mockResolvedValue({
      root_path: "/tmp/agents/a1/workspace",
      path: "",
      entries: [{ name: "redesign.html", path: "redesign.html", is_dir: false, size: htmlSource.length, mtime_ms: Date.now() }],
    });
    vi.spyOn(api, "readAgentWorkspaceFile").mockResolvedValue({
      path: "redesign.html",
      size: htmlSource.length,
      mtime_ms: Date.now(),
      binary: false,
      encoding: "utf8",
      content: htmlSource,
    });

    renderAgent({});
    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    expect(await screen.findByRole("button", { name: "Expand workspace" })).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: /redesign\.html/ }));
    let frame: HTMLIFrameElement | null = null;
    await waitFor(() => {
      frame = document.querySelector('iframe[title="redesign.html"]');
      expect(frame).toBeTruthy();
    });
    expect(frame!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame!.getAttribute("srcdoc")).toBe(htmlSource);

    // Directory toolbar is hidden while viewing a file so Copy / Expand are not duplicated.
    expect(screen.queryByRole("button", { name: "Expand workspace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy workspace path" })).toBeNull();
    expect(screen.getByRole("button", { name: "Expand workspace viewer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy file" })).toBeTruthy();

    // Switch to Code view.
    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    expect(document.querySelector('iframe[title="redesign.html"]')).toBeNull();
    expect(screen.getByText(/Redesign/)).toBeTruthy();

    // Returning to Files restores the directory toolbar.
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(await screen.findByRole("button", { name: "Expand workspace" })).toBeTruthy();
  });

  it("switches to the Memory tab and renders MEMORY.md", async () => {
    const listSpy = vi.spyOn(api, "listAgentMemory").mockResolvedValue({
      root_path: "/tmp/agents/a1/memory",
      path: "",
      entries: [
        { name: "notes", path: "notes", is_dir: true, size: 0, mtime_ms: Date.now() },
        { name: "MEMORY.md", path: "MEMORY.md", is_dir: false, size: 28, mtime_ms: Date.now() },
      ],
    });
    const readSpy = vi.spyOn(api, "readAgentMemoryFile").mockResolvedValue({
      path: "MEMORY.md",
      size: 28,
      mtime_ms: Date.now(),
      binary: false,
      encoding: "utf8",
      content: "# Long-term memory\n\nOwns API.",
    });

    renderAgent({});
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    await waitFor(() => expect(listSpy).toHaveBeenCalledWith("s", "a1", "", false));
    fireEvent.click(await screen.findByRole("button", { name: /MEMORY\.md/ }));
    await waitFor(() => expect(readSpy).toHaveBeenCalledWith("s", "a1", "MEMORY.md"));
    expect(await screen.findByText("Long-term memory")).toBeTruthy();
    expect(screen.getByText("Owns API.")).toBeTruthy();
  });

  it("shows a clear empty state when the agent has no memory files yet", async () => {
    const listSpy = vi.spyOn(api, "listAgentMemory").mockResolvedValue({
      root_path: "/tmp/agents/a1/memory",
      path: "",
      entries: [],
    });

    renderAgent({});
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    await waitFor(() => expect(listSpy).toHaveBeenCalledWith("s", "a1", "", false));
    expect(await screen.findByText("No memory yet")).toBeTruthy();
    expect(screen.getByText("Lin doesn't have any memory files yet.")).toBeTruthy();
  });

  it("opens directly to a targeted file in the Workspace tab when jumped from an agent message", async () => {
    const listSpy = vi.spyOn(api, "listAgentWorkspace").mockResolvedValue({
      root_path: "/tmp/agents/a1/workspace",
      path: "",
      entries: [],
    });
    const readSpy = vi.spyOn(api, "readAgentWorkspaceFile").mockResolvedValue({
      path: "docs/report.md",
      size: 16,
      mtime_ms: Date.now(),
      binary: false,
      encoding: "utf8",
      content: "# Sprint Report\n",
    });

    const member: Member = {
      id: "a1",
      space_id: "s",
      kind: "agent",
      display_name: "Lin",
      access_level: "member",
      agent: { role_text: "Backend engineer", driver_kind: "acp", runtime_state: "idle" },
      created_at: "",
    };
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane
          spaceSlug="s"
          boot={data}
          target={{ kind: "agent", memberID: "a1", tab: "workspace", filePath: "docs/report.md", openNonce: 1 }}
          onClose={() => {}}
          onSelectTarget={() => {}}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(readSpy).toHaveBeenCalledWith("s", "a1", "docs/report.md"));
    expect(listSpy).toHaveBeenCalledWith("s", "a1", "docs", false);
    expect(await screen.findByText("Sprint Report")).toBeTruthy();
  });

  it("copies an agent config and saves a template directly from AgentDetail", () => {
    const onCopyAgent = vi.fn();
    const member: Member = {
      id: "a1",
      space_id: "s",
      kind: "agent",
      display_name: "Lin",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Backend engineer",
        driver_kind: "acp",
        driver_config: { provider: "pi", pi_provider: "openai", pi_model: "gpt-5-mini" },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane
          spaceSlug="s"
          boot={data}
          target={{ kind: "agent", memberID: "a1" }}
          onClose={() => {}}
          onSelectTarget={() => {}}
          onCopyAgent={onCopyAgent}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Agent actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Copy to new agent/ }));
    expect(onCopyAgent).toHaveBeenCalledWith(member);

    fireEvent.click(screen.getByRole("button", { name: "Agent actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Save as template/ }));
    const input = screen.getByRole("textbox", { name: "Template name" }) as HTMLInputElement;
    expect(input.value).toBe("Lin");
    fireEvent.change(input, { target: { value: "Pi Backend" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const templates = listAgentTemplates();
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      name: "Pi Backend",
      role_text: "Backend engineer",
      computer_id: "c1",
      driver_kind: "acp",
      driver_config: { provider: "pi", pi_provider: "openai", pi_model: "gpt-5-mini" },
    });
  });

  it("applies a saved template when editing an agent driver, keeping blank fields and saving back to the agent", async () => {
    saveAgentTemplate({
      name: "Pi Anthropic",
      role_text: "Unused during driver edit",
      driver_kind: "acp",
      driver_config: { provider: "pi", pi_provider: "anthropic", pi_model: "claude-sonnet" },
    });
    const member: Member = {
      id: "a1",
      space_id: "s",
      kind: "agent",
      display_name: "Lin",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Backend engineer",
        driver_kind: "acp",
        driver_config: { provider: "pi", pi_provider: "openai", pi_model: "gpt-5-mini", context_window: 272000 },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const updateDriver = vi.spyOn(api, "updateAgentDriver").mockResolvedValue({ agent: member });
    const data = {
      ...boot,
      members: [member],
      computers: [
        { id: "c1", name: "mac", hostname: "mac.local", os: "macos", connection_status: "online", acp_providers: ["pi", "claude"], created_at: "" },
      ],
    } as unknown as BootstrapData;
    renderPane({ kind: "agent", memberID: "a1" }, data);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const group = screen.getByRole("group", { name: "Driver templates" });
    fireEvent.click(within(group).getByRole("button", { name: /Pi Anthropic/ }));

    expect((screen.getByLabelText(/pi provider/) as HTMLInputElement).value).toBe("anthropic");
    expect((screen.getByLabelText(/pi model/) as HTMLInputElement).value).toBe("claude-sonnet");
    // Blank context_window in the template preserves the agent's existing value.
    expect((screen.getByLabelText(/Context window/) as HTMLInputElement).value).toBe("272000");

    fireEvent.click(screen.getByRole("button", { name: "Save and restart" }));
    await waitFor(() =>
      expect(updateDriver).toHaveBeenCalledWith("s", "a1", "acp", {
        provider: "pi",
        pi_provider: "anthropic",
        pi_model: "claude-sonnet",
        context_window: 272000,
      }),
    );
  });

  it("never copies API keys from templates in edit mode, preserves typed keys, and supports reset", async () => {
    saveAgentTemplate({
      name: "New Gateway",
      role_text: "",
      driver_kind: "builtin",
      driver_config: { base_url: "http://127.0.0.1:4000/v1", model: "gpt-5" },
    });
    const member: Member = {
      id: "a2",
      space_id: "s",
      kind: "agent",
      display_name: "Kira",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Reviewer",
        driver_kind: "builtin",
        driver_config: { base_url: "http://127.0.0.1:3000/v1", model: "old-model", api_key_set: true },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const updateDriver = vi.spyOn(api, "updateAgentDriver").mockResolvedValue({ agent: member });
    const data = { ...boot, members: [member] } as unknown as BootstrapData;
    renderPane({ kind: "agent", memberID: "a2" }, data);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const group = screen.getByRole("group", { name: "Driver templates" });
    fireEvent.click(within(group).getByRole("button", { name: /New Gateway/ }));

    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe("http://127.0.0.1:4000/v1");
    expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("gpt-5");
    expect((screen.getByLabelText(/^API key/) as HTMLInputElement).value).toBe("");

    // Reset restores the agent's original driver fields.
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe("http://127.0.0.1:3000/v1");
    expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("old-model");

    // Re-applying after typing an API key keeps the typed key intact; omitting it leaves server key unchanged.
    fireEvent.click(within(group).getByRole("button", { name: /New Gateway/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save and restart" }));
    await waitFor(() =>
      expect(updateDriver).toHaveBeenCalledWith("s", "a2", "builtin", {
        base_url: "http://127.0.0.1:4000/v1",
        model: "gpt-5",
      }),
    );

    // Reopen and verify an explicitly typed API key is preserved across template application.
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText(/^API key/), { target: { value: "sk-typed-by-user" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Driver templates" })).getByRole("button", { name: /New Gateway/ }));
    expect((screen.getByLabelText(/^API key/) as HTMLInputElement).value).toBe("sk-typed-by-user");
  });

  it("copies driver settings from another agent in DriverEditor and saves a driver-only template", async () => {
    const linAgent: Member = {
      id: "a1",
      space_id: "s",
      kind: "agent",
      display_name: "Lin",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Backend engineer",
        driver_kind: "acp",
        driver_config: { provider: "pi", pi_provider: "openai", pi_model: "gpt-5-mini", context_window: 272000 },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const agyAgent: Member = {
      id: "a2",
      space_id: "s",
      kind: "agent",
      display_name: "Ink",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Sumi engineer",
        driver_kind: "acp",
        driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium" },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const updateDriver = vi.spyOn(api, "updateAgentDriver").mockResolvedValue({ agent: linAgent });
    const data = {
      ...boot,
      members: [linAgent, agyAgent],
      computers: [
        { id: "c1", name: "mac", hostname: "mac.local", os: "macos", connection_status: "online", acp_providers: ["pi", "agy", "codex"], created_at: "" },
      ],
    } as unknown as BootstrapData;
    renderPane({ kind: "agent", memberID: "a1" }, data);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy driver from agent" }));
    fireEvent.click(screen.getByRole("option", { name: /Ink/ }));

    expect((screen.getByLabelText(/agy model/) as HTMLInputElement).value).toBe("gemini-4-neon");
    // Exact agent copy clears old context_window that Ink does not set.
    expect((screen.getByLabelText(/Context window/) as HTMLInputElement).value).toBe("");

    // Save as a driver-only template (empty role).
    fireEvent.click(screen.getByRole("button", { name: /Save driver as template/ }));
    const tplInput = screen.getByRole("textbox", { name: "Driver template name" }) as HTMLInputElement;
    fireEvent.change(tplInput, { target: { value: "Neon Medium" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const saved = listAgentTemplates();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: "Neon Medium",
      role_text: "",
      driver_kind: "acp",
      driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save and restart" }));
    await waitFor(() =>
      expect(updateDriver).toHaveBeenCalledWith("s", "a1", "acp", {
        provider: "agy",
        agy_model: "gemini-4-neon",
        agy_effort: "medium",
      }),
    );
  });

  it("applies an agent's driver to multiple selected agents via Apply to… dialog", async () => {
    const sourceAgent: Member = {
      id: "a1",
      space_id: "s",
      kind: "agent",
      display_name: "Ink",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Sumi engineer",
        driver_kind: "acp",
        driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium", skill_dirs: ["~/skills/a"] },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const targetA: Member = {
      id: "a2",
      space_id: "s",
      kind: "agent",
      display_name: "Kitt",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "Systems engineer",
        driver_kind: "acp",
        driver_config: { provider: "codex", codex_model: "gpt-5.4", codex_effort: "high" },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const targetSame: Member = {
      id: "a3",
      space_id: "s",
      kind: "agent",
      display_name: "Scout",
      access_level: "member",
      agent: {
        computer_id: "c1",
        role_text: "QA engineer",
        driver_kind: "acp",
        driver_config: { provider: "agy", agy_model: "gemini-4-neon", agy_effort: "medium" },
        runtime_state: "idle",
      },
      created_at: "",
    };
    const updateDriver = vi.spyOn(api, "updateAgentDriver").mockResolvedValue({ agent: targetA });
    const data = { ...boot, members: [sourceAgent, targetA, targetSame] } as unknown as BootstrapData;
    renderPane({ kind: "agent", memberID: "a1" }, data);

    fireEvent.click(screen.getByRole("button", { name: /Apply to…/ }));
    const dialog = screen.getByRole("dialog", { name: "Apply driver to agents" });
    expect(within(dialog).getByText("Same")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /Select different/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply to 1 agent" }));

    await waitFor(() =>
      expect(updateDriver).toHaveBeenCalledWith("s", "a2", "acp", {
        provider: "agy",
        agy_model: "gemini-4-neon",
        agy_effort: "medium",
      }),
    );
    expect(updateDriver).toHaveBeenCalledTimes(1);
  });

  it("exposes Stop button for working agents to owners/admins and sends stop_turn", async () => {
    const ctrl = vi.spyOn(api, "controlAgent").mockResolvedValue({ ok: true });
    const workingLin: Member = {
      ...lin,
      agent: { ...lin.agent!, runtime_state: "working", focus_conversation_id: "c-eng" },
    };
    const data = {
      ...roster,
      members: [lisi, workingLin, sam],
      conversations: [{ id: "c-eng", space_id: "s", kind: "public", slug: "eng", unread_count: 0, notify_level: "mentions" }],
    } as unknown as BootstrapData;

    renderPane({ kind: "agent", memberID: lin.id }, data);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(ctrl).toHaveBeenCalledWith("s", lin.id, "stop_turn"));
  });

  it("hides Stop button when agent is idle or viewer is a regular member", () => {
    renderPane({ kind: "agent", memberID: lin.id }, roster);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();

    const workingLin: Member = {
      ...lin,
      agent: { ...lin.agent!, runtime_state: "working", focus_conversation_id: "c-eng" },
    };
    const memberView = { ...roster, members: [lisi, workingLin, sam], current_member: sam } as unknown as BootstrapData;
    renderPane({ kind: "agent", memberID: lin.id }, memberView);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("supports editing agent role, fresh start (reset_memory), and retiring an agent", async () => {
    const updateProfile = vi.spyOn(api, "updateAgentProfile").mockResolvedValue({ agent: lin });
    const ctrl = vi.spyOn(api, "controlAgent").mockResolvedValue({ ok: true });
    const retire = vi.spyOn(api, "retireAgent").mockResolvedValue({ ok: true });
    const onClose = vi.fn();

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={roster} target={{ kind: "agent", memberID: lin.id }} onClose={onClose} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit role" }));
    fireEvent.change(screen.getByLabelText("Role instructions"), { target: { value: "Release pipeline agent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateProfile).toHaveBeenCalledWith("s", lin.id, { display_name: "Lin", role_text: "Release pipeline agent" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Fresh start" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm fresh start" }));
    await waitFor(() => expect(ctrl).toHaveBeenCalledWith("s", lin.id, "reset_memory"));

    fireEvent.click(screen.getByRole("button", { name: "Retire" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm retire" }));
    await waitFor(() => expect(retire).toHaveBeenCalledWith("s", lin.id));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("shows the avatar shuffle dice only in edit mode and persists avatar_seed after saving", async () => {
    const updateProfile = vi.spyOn(api, "updateAgentProfile").mockResolvedValue({ agent: lin });
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={roster} target={{ kind: "agent", memberID: lin.id }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    // View mode must not show the shuffle dice badge on the avatar.
    expect(screen.queryByRole("button", { name: "Shuffle avatar" })).toBeNull();

    // Entering edit mode reveals the shuffle dice button.
    fireEvent.click(screen.getByRole("button", { name: "Edit role" }));
    fireEvent.click(screen.getByRole("button", { name: "Shuffle avatar" }));
    expect(updateProfile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save avatar" }));
    await waitFor(() =>
      expect(updateProfile).toHaveBeenCalledWith("s", lin.id, {
        avatar_seed: expect.stringMatching(/^preset:/),
      }),
    );
  });

  it("requires confirmation for Restart and Reset session", async () => {
    const ctrl = vi.spyOn(api, "controlAgent").mockResolvedValue({ ok: true });
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={roster} target={{ kind: "agent", memberID: lin.id }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(ctrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => expect(ctrl).toHaveBeenCalledWith("s", lin.id, "restart"));

    ctrl.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Reset session" }));
    expect(ctrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm reset" }));
    await waitFor(() => expect(ctrl).toHaveBeenCalledWith("s", lin.id, "reset_session"));
  });

  it("renders a retired agent's original grayed-out avatar and profile instead of a loading skeleton", () => {
    const retiredBoot = {
      ...roster,
      members: [lisi, sam],
      retired_members: [
        {
          id: lin.id,
          kind: "agent" as const,
          display_name: lin.display_name,
          role_text: "Go engineer",
          avatar_seed: "preset:mochi",
          retired_at: "2026-12-10T07:00:00Z",
        },
      ],
    } as BootstrapData;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={retiredBoot} target={{ kind: "agent", memberID: lin.id }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Lin")).toBeTruthy();
    expect(screen.getAllByText("Retired").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Go engineer")).toBeTruthy();
    const avatar = screen.getByRole("img", { name: "Lin (retired agent)" });
    expect(avatar.getAttribute("data-avatar-seed")).toBe("preset:mochi");
    expect(avatar.getAttribute("data-avatar-retired")).toBe("true");
  });
});

describe("HumanDetail and thread @mentions", () => {
  it("shows human profile, computers, tasks, and starts a DM", () => {
    const onSelectTarget = vi.fn();
    const onOpenDM = vi.fn();
    const data = {
      ...roster,
      computers: [
        { id: "c1", owner_member_id: sam.id, name: "Sam MacBook", hostname: "sam.local", os: "macos", connection_status: "online", created_at: "2026-11-19T10:00:00Z" },
      ],
      tasks: [{ ...task, assignee_member_id: sam.id }],
    } as unknown as BootstrapData;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <DetailPane spaceSlug="s" boot={data} target={{ kind: "human", memberID: sam.id }} onClose={() => {}} onSelectTarget={onSelectTarget} onOpenDM={onOpenDM} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Person")).toBeTruthy();
    expect(screen.getByText("@Sam")).toBeTruthy();
    expect(screen.getByText("Sam MacBook")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(onOpenDM).toHaveBeenCalledWith(sam.id);

    fireEvent.click(screen.getByRole("button", { name: /Unified read watermark/ }));
    expect(onSelectTarget).toHaveBeenCalledWith({ kind: "task", taskID: task.id });
  });

  it("opens mentioned member detail when clicking @mention in a thread reply", async () => {
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1, lisi, "ask @Lin and @Sam")], read_seq: 0, following: true });
    const onSelectTarget = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <DetailPane
          spaceSlug="s"
          boot={roster}
          target={{ kind: "thread", threadConvID: "th-1", rootMessageID: "m1", parentSlug: "general" }}
          onClose={() => {}}
          onSelectTarget={onSelectTarget}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "@Lin" }));
    expect(onSelectTarget).toHaveBeenCalledWith({ kind: "agent", memberID: lin.id });

    fireEvent.click(screen.getByRole("button", { name: "@Sam" }));
    expect(onSelectTarget).toHaveBeenCalledWith({ kind: "human", memberID: sam.id });
  });

  it("shows agent display name in AgentDetail header and navigates to task channel from TaskDetail", async () => {
    const onOpenConversation = vi.fn();
    vi.spyOn(api, "getTask").mockResolvedValue({ task });
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1, lisi, "copyable text")], read_seq: 0, following: true });

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = render(
      <QueryClientProvider client={qc1}>
        <DetailPane spaceSlug="s" boot={roster} target={{ kind: "agent", memberID: lin.id }} onClose={() => {}} onSelectTarget={() => {}} />
      </QueryClientProvider>,
    );
    const header = first.container.querySelector("header") as HTMLElement;
    expect(within(header).getByText("Agent")).toBeTruthy();
    expect(within(header).getByText("Lin")).toBeTruthy();
    first.unmount();

    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc2}>
        <DetailPane
          spaceSlug="s"
          boot={roster}
          target={{ kind: "task", taskID: task.id }}
          onClose={() => {}}
          onSelectTarget={() => {}}
          onOpenConversation={onOpenConversation}
        />
      </QueryClientProvider>,
    );
    const channelBtn = await screen.findByRole("button", { name: "#engineering" });
    fireEvent.click(channelBtn);
    expect(onOpenConversation).toHaveBeenCalledWith(task.channel_id);
    expect(await screen.findByRole("button", { name: "Copy message text" })).toBeTruthy();
  });

  it("lists channel artifacts, filters pinned items, opens artifact with back context, and exposes expand/shrink toggle", async () => {
    const onSelectTarget = vi.fn();
    const onToggleExpand = vi.fn();
    const conv = {
      id: "conv-eng",
      space_id: "s",
      kind: "public" as const,
      slug: "engineering",
      created_at: "2026-11-19T00:00:00Z",
    };
    const a1 = {
      id: "art-1",
      space_id: "s",
      slug: "m3-asset-survey",
      title: "M3 Asset Survey",
      summary: "Inventory of assets",
      channel_id: "conv-eng",
      channel_slug: "engineering",
      pinned: true,
      current_version: 2,
      creator_member_id: lisi.id,
      updated_by_member_id: lisi.id,
      message_count: 1,
      created_at: "2026-11-19T10:00:00Z",
      updated_at: "2026-11-19T11:00:00Z",
    };
    const a2 = {
      id: "art-2",
      space_id: "s",
      slug: "release-notes",
      title: "Release Notes",
      summary: "",
      channel_id: "conv-eng",
      channel_slug: "engineering",
      pinned: false,
      current_version: 1,
      creator_member_id: lisi.id,
      updated_by_member_id: lisi.id,
      message_count: 0,
      created_at: "2026-11-19T09:00:00Z",
      updated_at: "2026-11-19T09:30:00Z",
    };
    vi.spyOn(api, "listArtifacts").mockResolvedValue({ artifacts: [a1, a2] });
    const data = { ...roster, conversations: [conv], artifacts: [a1, a2] } as unknown as BootstrapData;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <DetailPane
          spaceSlug="s"
          boot={data}
          target={{ kind: "channel_artifacts", convID: "conv-eng" }}
          expanded={false}
          onToggleExpand={onToggleExpand}
          onClose={() => {}}
          onSelectTarget={onSelectTarget}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("M3 Asset Survey")).toBeTruthy();
    expect(screen.getByText("Release Notes")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Expand panel" }));
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={qc}>
        <DetailPane
          spaceSlug="s"
          boot={data}
          target={{ kind: "channel_artifacts", convID: "conv-eng" }}
          expanded={true}
          onToggleExpand={onToggleExpand}
          onClose={() => {}}
          onSelectTarget={onSelectTarget}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Shrink panel" })).toBeTruthy();

    fireEvent.click(screen.getByText("Pinned (1)"));
    expect(screen.getByText("M3 Asset Survey")).toBeTruthy();
    expect(screen.queryByText("Release Notes")).toBeNull();

    fireEvent.click(screen.getByText("M3 Asset Survey"));
    expect(onSelectTarget).toHaveBeenCalledWith({
      kind: "artifact",
      artifactID: "art-1",
      fromChannelID: "conv-eng",
    });
  });

  it("lets channel managers switch an agent's notification level in the Members panel", async () => {
    vi.spyOn(api, "listConversationMembers").mockResolvedValue({
      members: [
        { ...lisi, notify_level: "all" },
        { ...lin, notify_level: "all" },
      ],
    });
    const setMemberNotify = vi.spyOn(api, "setMemberNotifyLevel").mockResolvedValue({ ok: true });
    const data = {
      ...roster,
      conversations: [{ id: "conv-eng", space_id: "s", kind: "private", slug: "eng", unread_count: 0, notify_level: "all" }],
    } as unknown as BootstrapData;

    renderPane({ kind: "members", convID: "conv-eng" }, data);

    const notifyBtn = await screen.findByRole("button", { name: "Notification level for Lin: All" });
    fireEvent.click(notifyBtn);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Mentions only" }));
    await waitFor(() => expect(setMemberNotify).toHaveBeenCalledWith("s", "conv-eng", lin.id, "mentions"));
  });

  it("groups Agents and People and lets managers remove an agent from the notify menu", async () => {
    vi.spyOn(api, "listConversationMembers").mockResolvedValue({
      members: [
        { ...lisi, notify_level: "all" },
        { ...lin, notify_level: "all" },
      ],
    });
    const removeMember = vi.spyOn(api, "removeFromChannel").mockResolvedValue({ ok: true });
    const data = {
      ...roster,
      conversations: [{ id: "conv-eng", space_id: "s", kind: "private", slug: "eng", unread_count: 0, notify_level: "all" }],
    } as unknown as BootstrapData;

    renderPane({ kind: "members", convID: "conv-eng" }, data);

    expect(await screen.findByText("Agents")).toBeTruthy();
    expect(screen.getByText("People")).toBeTruthy();
    expect(screen.getByText("Owner")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Notification level for Lin: All" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from channel" }));
    await waitFor(() => expect(removeMember).toHaveBeenCalledWith("s", "conv-eng", lin.id));
  });

  it("classifies lightweight drawers as compact detail targets", () => {
    expect(isCompactDetailTarget({ kind: "members", convID: "c1" })).toBe(true);
    expect(isCompactDetailTarget({ kind: "human", memberID: "m1" })).toBe(true);
    expect(isCompactDetailTarget({ kind: "channel_threads", convID: "c1" })).toBe(true);
    expect(isCompactDetailTarget({ kind: "channel_tasks", convID: "c1" })).toBe(true);
    expect(isCompactDetailTarget({ kind: "channel_artifacts", convID: "c1" })).toBe(true);
    expect(isCompactDetailTarget({ kind: "agent", memberID: "a1" })).toBe(false);
    expect(isCompactDetailTarget({ kind: "artifact", artifactID: "art1" })).toBe(false);
    expect(isCompactDetailTarget({ kind: "task", taskID: "t1" })).toBe(false);
    expect(isCompactDetailTarget({ kind: "thread", threadConvID: "th1", rootMessageID: "msg1", parentSlug: "eng" })).toBe(false);
  });

  it("renders ChannelThreadsDetail with Active/All filtering and mark-done toggle", async () => {
    vi.spyOn(api, "listChannelThreads").mockResolvedValue({
      threads: [
        {
          thread_conversation_id: "th-active",
          root_message_id: "msg-1",
          root_author_id: lisi.id,
          root_author_name: lisi.display_name,
          root_preview: "Active thread topic",
          reply_count: 3,
          latest_seq: 3,
          read_seq: 1,
          done_seq: 0,
          unread_count: 2,
          following: true,
          done: false,
          active: true,
          last_reply_at: new Date().toISOString(),
          last_reply_author: lin.display_name,
          last_reply_preview: "Latest reply preview",
        },
        {
          thread_conversation_id: "th-done",
          root_message_id: "msg-2",
          root_author_id: lisi.id,
          root_author_name: lisi.display_name,
          root_preview: "Done thread topic",
          reply_count: 1,
          latest_seq: 1,
          read_seq: 1,
          done_seq: 1,
          unread_count: 0,
          following: true,
          done: true,
          active: false,
          last_reply_at: new Date(Date.now() - 60_000).toISOString(),
          last_reply_author: lin.display_name,
          last_reply_preview: "Finished earlier",
        },
      ],
    });
    const markDone = vi.spyOn(api, "markDone").mockResolvedValue({ ok: true });
    const data = {
      ...roster,
      conversations: [{ id: "conv-eng", space_id: "s", kind: "private", slug: "eng", unread_count: 0, notify_level: "all" }],
    } as unknown as BootstrapData;

    renderPane({ kind: "channel_threads", convID: "conv-eng" }, data);

    expect(await screen.findByText("Active thread topic")).toBeTruthy();
    expect(screen.getByText("Latest reply preview")).toBeTruthy();
    expect(screen.queryByText("Done thread topic")).toBeNull();

    // Switch to All tab shows done thread too.
    fireEvent.click(screen.getByText("All"));
    expect(await screen.findByText("Done thread topic")).toBeTruthy();

    // Mark active thread done.
    fireEvent.click(screen.getByRole("button", { name: "Mark thread done" }));
    await waitFor(() => expect(markDone).toHaveBeenCalledWith("s", "th-active"));
  });
});

describe("detailFitsView", () => {
  const task = { kind: "task", taskID: "t1" } as const;
  const artifact = { kind: "artifact", artifactID: "a1" } as const;
  const agent = { kind: "agent", memberID: "m1" } as const;
  const thread = { kind: "thread", threadConvID: "th1", rootMessageID: "r1", parentSlug: "eng" } as const;

  it("keeps each detail only next to the view it belongs to", () => {
    expect(detailFitsView(task, { kind: "tasks" })).toBe(true);
    expect(detailFitsView(task, { kind: "artifacts" })).toBe(false);
    expect(detailFitsView(artifact, { kind: "artifacts" })).toBe(true);
    expect(detailFitsView(artifact, { kind: "tasks" })).toBe(false);
    expect(detailFitsView(task, { kind: "inbox" })).toBe(false);
  });

  it("lets member profiles follow every view", () => {
    for (const next of [{ kind: "tasks" }, { kind: "artifacts" }, { kind: "inbox" }, { kind: "conversation", convID: "c2" }] as const) {
      expect(detailFitsView(agent, next)).toBe(true);
    }
  });

  it("keeps channel panels only on their own channel", () => {
    expect(detailFitsView({ kind: "channel_threads", convID: "c1" }, { kind: "conversation", convID: "c1" })).toBe(true);
    expect(detailFitsView({ kind: "channel_threads", convID: "c1" }, { kind: "conversation", convID: "c2" })).toBe(false);
    expect(detailFitsView(thread, { kind: "conversation", convID: "c1" }, "c1")).toBe(true);
    expect(detailFitsView(thread, { kind: "conversation", convID: "c2" }, "c1")).toBe(false);
    expect(detailFitsView({ ...thread, fromChannelID: "c1" }, { kind: "conversation", convID: "c1" })).toBe(true);
  });
});

describe("submitted replies", () => {
  it("keeps new text when a pending reply fails, even across a close and retry", async () => {
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [reply(1)], read_seq: 0, following: true });
    let reject!: (e: Error) => void;
    const send = vi.mocked(api.sendMessage).mockReturnValueOnce(new Promise((_r, fail) => { reject = fail; }));
    const target = { kind: "thread" as const, threadConvID: "retry-thread", rootMessageID: "mr", parentSlug: "general" };
    const panel = renderPane(target);
    const box = screen.getByRole("textbox", { name: "Reply in thread…" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "submitted" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(box.value).toBe("");
    fireEvent.change(box, { target: { value: "not submitted" } });
    await act(async () => reject(new Error("offline")));
    expect(box.value).toBe("not submitted");
    panel.unmount();
    renderPane(target);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Not sent")).toBeNull());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
    expect(send.mock.calls[1][6]).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Reply in thread…" }) as HTMLTextAreaElement).value).toBe("not submitted");
  });

  it("fetches and highlights a search hit before the live thread tail", async () => {
    const older = reply(3);
    const list = vi.spyOn(api, "listMessages").mockImplementation(async (_slug, _id, _mark, opts) => ({
      messages: opts?.beforeSeq ? [older] : [reply(105)], read_seq: 0, following: true, has_more: !opts?.beforeSeq,
    }));
    const { container } = renderPane({ kind: "thread", threadConvID: "th-search", rootMessageID: "m0", parentSlug: "general",
      focus: { id: older.id, seq: older.seq } });
    await waitFor(() => expect(container.querySelector('[data-thread-msg-id="tr-3"]')?.classList.contains("bg-accent-soft")).toBe(true));
    expect(list).toHaveBeenCalledWith("s", "th-search", false, expect.objectContaining({ beforeSeq: 105 }));
  });
});
