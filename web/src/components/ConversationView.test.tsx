import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, formatClock, formatDay, type BootstrapData, type Conversation, type Member, type Message } from "../api";
import { clearAllDraftsForTests, readAllDrafts, restoreDrafts } from "../drafts";
import { clearOutboxForTests, listOutboxMessages } from "../outbox";
import { applySpellCheck, clearPreferencesForTests, writeSpellCheck } from "../preferences";
import { ConversationView } from "./ConversationView";

const lisi: Member = { id: "m-lisi", space_id: "s", kind: "human", display_name: "Lisi", access_level: "owner", created_at: "2026-11-19T10:00:00Z" };
const sam: Member = { id: "m-sam", space_id: "s", kind: "human", display_name: "Sam", access_level: "member", created_at: "2026-11-19T10:00:00Z" };
const lin: Member = {
  id: "m-lin",
  space_id: "s",
  kind: "agent",
  display_name: "Lin",
  access_level: "member",
  agent: { role_text: "Backend engineer", driver_kind: "acp", runtime_state: "idle" },
  created_at: "2026-11-19T10:00:00Z",
};

function channel(id: string, slug: string): Conversation {
  return {
    id,
    space_id: "s",
    kind: "public",
    slug,
    next_seq: 1,
    read_seq: 0,
    unread_count: 0,
    mention_count: 0,
    notify_level: "mentions",
    following: false,
  };
}

const conv = channel("conv-eng", "engineering");

const boot: BootstrapData = {
  space: { id: "s", slug: "studio", name: "Studio", accent: "flame", owner_member_id: lisi.id, event_seq: 1, created_at: "2026-11-19T10:00:00Z" },
  current_member: lisi,
  members: [lisi, lin, sam],
  conversations: [conv],
  inbox: [],
  tasks: [],
  computers: [],
};

function msg(seq: number, author: Member = sam, body = `message ${seq}`): Message {
  return {
    id: `msg-${seq}`,
    space_id: "s",
    conversation_id: conv.id,
    seq,
    author_member_id: author.id,
    author_display_name: author.display_name,
    author_kind: author.kind,
    kind: "text",
    body_markdown: body,
    created_at: new Date(Date.UTC(2026, 10, 19, 10, seq)).toISOString(),
  };
}

let messages: Message[] = [];
let readSeq = 0;

function sizeStream(el: HTMLElement, height: number) {
  Object.defineProperty(el, "scrollHeight", { value: height, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: 100, configurable: true });
}

function stream(container: HTMLElement) {
  const el = container.querySelector("div.overflow-y-auto.scroll-thin");
  if (!el) throw new Error("message stream not found");
  return el as HTMLElement;
}

function renderView(conversation: Conversation = conv, data: BootstrapData = boot) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenDetail = vi.fn();
  const onOpenConversation = vi.fn();
  const view = render(
    <QueryClientProvider client={qc}>
      <ConversationView spaceSlug="studio" boot={data} conv={conversation} onOpenDetail={onOpenDetail} onOpenConversation={onOpenConversation} />
    </QueryClientProvider>,
  );
  return { ...view, qc, onOpenDetail, onOpenConversation, box: stream(view.container) };
}

/** Delivers messages the way an SSE-driven refetch would. */
async function arrive(qc: QueryClient, el: HTMLElement, next: Message[], height: number) {
  messages = next;
  sizeStream(el, height);
  await act(async () => {
    await qc.invalidateQueries({ queryKey: ["messages", "studio", conv.id] });
  });
}

beforeEach(() => {
  clearAllDraftsForTests();
  clearOutboxForTests();
  messages = [msg(1), msg(2)];
  readSeq = 0;
  vi.spyOn(api, "listMessages").mockImplementation(async () => ({ messages, read_seq: readSeq, following: false }));
  vi.spyOn(api, "listConversationMembers").mockResolvedValue({ members: [lin, sam] });
  vi.spyOn(api, "sendMessage").mockImplementation(async (_s, _c, body) => ({
    message: { ...msg(messages.length + 1, lisi, body), id: "msg-sent" },
  }));
});

afterEach(() => {
  clearPreferencesForTests();
  applySpellCheck("on");
  vi.restoreAllMocks();
});

describe("message stream", () => {
  it("places the quoted message before the reply and the task link after it", async () => {
    messages[1].refs = [
      { kind: "task", id: "t-7", number: 7, title: "Review", status: "done" },
      { kind: "message", id: "msg-1", author_display_name: "Sam", excerpt: "Earlier message" },
    ];
    const { onOpenDetail } = renderView();
    const body = await screen.findByText("message 2");
    const quote = screen.getByText("Earlier message");
    const link = screen.getByRole("button", { name: /Task #7/ });
    expect(quote.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(link);
    expect(onOpenDetail).toHaveBeenCalledWith({ kind: "task", taskID: "t-7" });
  });

  it("edits the viewer's own text message inline without offering edit on others", async () => {
    messages = [msg(1, sam, "Sam's message"), msg(2, lisi, "my typo")];
    vi.spyOn(api, "updateMessage").mockImplementation(async (_s, id, body) => ({
      message: { ...msg(2, lisi, body), id, edited_at: "2026-11-19T10:30:00.000Z" },
    }));
    renderView();

    const ownRow = (await screen.findByText("my typo")).closest("[data-message-id]") as HTMLElement;
    fireEvent.click(within(ownRow).getByRole("button", { name: "More message actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit message" }));
    const editor = await screen.findByRole("textbox", { name: "Edit message" });
    fireEvent.change(editor, { target: { value: "my typo fixed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(api.updateMessage).toHaveBeenCalledWith("studio", "msg-2", "my typo fixed"));
    expect(await screen.findByText("my typo fixed")).toBeTruthy();
    expect(screen.getByText("edited")).toBeTruthy();

    const otherRow = screen.getByText("Sam's message").closest("[data-message-id]") as HTMLElement;
    fireEvent.click(within(otherRow).getByRole("button", { name: "More message actions" }));
    await screen.findByRole("menuitem", { name: "Quote in reply" });
    expect(screen.queryByRole("menuitem", { name: "Edit message" })).toBeNull();
  });

  it("opens at the end and follows new messages", async () => {
    const { box, qc } = renderView();
    sizeStream(box, 600);
    await screen.findByText("message 2");
    expect(box.scrollTop).toBe(600);

    await arrive(qc, box, [msg(1), msg(2), msg(3)], 700);
    expect(await screen.findByText("message 3")).toBeTruthy();
    expect(box.scrollTop).toBe(700);
    expect(screen.queryByRole("button", { name: /new message/ })).toBeNull();
  });

  it("offers a jump pill instead of yanking a reader who scrolled up", async () => {
    const { box, qc } = renderView();
    sizeStream(box, 600);
    await screen.findByText("message 2");

    box.scrollTop = 80;
    fireEvent.scroll(box);
    await arrive(qc, box, [msg(1), msg(2), msg(3)], 700);

    expect(box.scrollTop).toBe(80);
    const pill = await screen.findByRole("button", { name: /1 new message/ });
    fireEvent.click(pill);
    expect(box.scrollTop).toBe(700);
    await waitFor(() => expect(screen.queryByRole("button", { name: /new message/ })).toBeNull());
  });

  it("always follows the message the viewer just sent", async () => {
    const { box, qc } = renderView();
    sizeStream(box, 600);
    await screen.findByText("message 2");

    box.scrollTop = 80;
    fireEvent.scroll(box);
    fireEvent.change(screen.getByRole("textbox", { name: "Message #engineering" }), { target: { value: "on it" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message #engineering" }), { key: "Enter", metaKey: true });

    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled());
    await arrive(qc, box, [msg(1), msg(2), msg(3, lisi, "on it")], 700);
    expect(box.scrollTop).toBe(700);
    expect(screen.queryByRole("button", { name: /new message/ })).toBeNull();
  });

  it("opens a conversation with unread messages on the persisted divider", async () => {
    readSeq = 1;
    const { box } = renderView();
    sizeStream(box, 600);
    await screen.findByText("message 2");
    expect(screen.getByText("New messages")).toBeTruthy();
    expect(box.scrollTop).toBe(0);
  });

  it("keeps the divider when a later fetch advances the watermark", async () => {
    readSeq = 1;
    const { box, qc } = renderView();
    sizeStream(box, 600);
    await screen.findByText("message 2");
    expect(screen.getByText("New messages")).toBeTruthy();

    // Opening marked everything read; the divider of this visit must not vanish.
    readSeq = 2;
    await arrive(qc, box, [msg(1), msg(2), msg(3)], 700);
    expect(await screen.findByText("message 3")).toBeTruthy();
    expect(screen.getByText("New messages")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /1 new message/ })).toBeTruthy();
  });

  it("loads earlier messages when has_more is true without triggering the new-messages pill", async () => {
    vi.spyOn(api, "listMessages").mockImplementation(async (_s, _c, _m, opts) => {
      if (opts?.beforeSeq === 3) {
        return { messages: [msg(1), msg(2)], read_seq: 0, following: false, has_more: false };
      }
      return { messages: [msg(3), msg(4)], read_seq: 0, following: false, has_more: true };
    });
    const { box } = renderView();
    sizeStream(box, 600);
    await screen.findByText("message 4");

    const loadBtn = screen.getByRole("button", { name: "Load earlier messages" });
    fireEvent.click(loadBtn);
    expect(await screen.findByText("message 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
    expect(screen.queryByRole("button", { name: /new message/ })).toBeNull();
  });

  it("groups consecutive action messages into an expandable disclosure and shows Jump to latest when scrolled far up", async () => {
    messages = [
      msg(1, sam, "hello"),
      { ...msg(2, lin, ""), kind: "action", action_kind: "task_event", payload_json: JSON.stringify({ op: "claimed", task_number: 3 }) },
      { ...msg(3, sam, ""), kind: "action", action_kind: "task_event", payload_json: JSON.stringify({ op: "status_changed", task_number: 3, from: "todo", to: "in_progress" }) },
      msg(4, sam, "done"),
    ];
    const { box } = renderView();
    sizeStream(box, 1200);
    await screen.findByText("done");

    const toggle = screen.getByRole("button", { name: /2 updates/ });
    expect(screen.queryByText(/claimed #3/)).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText(/claimed #3/)).toBeTruthy();

    box.scrollTop = 100;
    fireEvent.scroll(box);
    const jump = await screen.findByRole("button", { name: "Jump to latest" });
    fireEvent.click(jump);
    expect(box.scrollTop).toBe(1200);
  });

  it("folds consecutive firings of one schedule into a single line and keeps them out of the unread section", async () => {
    const fired = (seq: number, id = "sc-1", name = "hourly-check"): Message => ({
      ...msg(seq, lin, `**[Schedule: ${name}]**`),
      kind: "system",
      action_kind: "schedule_fired",
      payload_json: JSON.stringify({ schedule_id: id, name }),
    });
    messages = [msg(1, sam, "hello"), fired(2), fired(3), fired(4), fired(5), msg(6, sam, "after")];
    readSeq = 3;
    renderView();
    await screen.findByText("after");

    expect(screen.queryByRole("button", { name: /updates/ })).toBeNull();
    const toggle = screen.getByRole("button", { name: /ran schedule hourly-check/ });
    const summary = screen.getByText("Lin ran schedule hourly-check");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(`4\u00d7 \u00b7 ${formatClock(messages[1].created_at)}\u2013${formatClock(messages[4].created_at)}`)).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByText(/ran schedule hourly-check/)).toHaveLength(5);
    const divider = screen.getByText("New messages");
    expect(divider.compareDocumentPosition(screen.getByText("after")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it("groups consecutive schedule firings across days into one disclosure with per-day detail", async () => {
    const year = new Date().getFullYear();
    const fired = (seq: number, day: number, hour: number): Message => ({
      ...msg(seq, lin, ""),
      kind: "system",
      action_kind: "schedule_fired",
      payload_json: JSON.stringify({ schedule_id: "sc-1", name: "hourly-check" }),
      created_at: new Date(year, 10, day, hour).toISOString(),
    });
    messages = [
      { ...msg(1, sam, "hello"), created_at: new Date(year, 10, 18, 10).toISOString() },
      fired(2, 19, 9),
      fired(3, 19, 10),
      fired(4, 20, 9),
      fired(5, 20, 10),
      { ...msg(6, sam, "after"), created_at: new Date(year, 10, 20, 11).toISOString() },
    ];
    renderView();
    await screen.findByText("after");

    const toggle = screen.getByRole("button", { name: /4×/ });
    expect(screen.getAllByRole("button", { name: /ran schedule/ })).toHaveLength(1);
    expect(screen.getByText(/Nov 19–Nov 20/)).toBeTruthy();
    // The collapsed group hides its last day label, so the following message restores it.
    expect(screen.getByText(formatDay(messages[5].created_at))).toBeTruthy();
    fireEvent.click(toggle);

    expect(screen.getByText(formatDay(messages[1].created_at))).toBeTruthy();
    expect(screen.getByText(formatDay(messages[3].created_at))).toBeTruthy();
    expect(screen.getAllByText(/^2× · /)).toHaveLength(2);
  });

  it("centers standalone system messages and collapsed activity groups without left stream indentation", async () => {
    messages = [
      msg(1, sam, "hello"),
      { ...msg(2, lisi, ""), kind: "system", action_kind: "channel_member_joined", payload_json: JSON.stringify({ display_name: "F" }) },
      msg(3, sam, "middle"),
      { ...msg(4, lin, ""), kind: "action", action_kind: "task_event", payload_json: JSON.stringify({ op: "claimed", task_number: 3 }) },
      { ...msg(5, sam, ""), kind: "action", action_kind: "task_event", payload_json: JSON.stringify({ op: "status_changed", task_number: 3, from: "todo", to: "in_progress" }) },
    ];
    renderView();
    await screen.findByText("middle");

    const singleRow = screen.getByText("Lisi added F").closest(".msg-row") as HTMLElement;
    expect(singleRow.className).toContain("justify-center");
    expect(singleRow.innerHTML).not.toContain("ml-[47px]");

    const groupBtn = screen.getByRole("button", { name: /2 updates/ });
    const groupWrap = groupBtn.parentElement as HTMLElement;
    expect(groupWrap.className).toContain("items-center");
    expect(groupWrap.className).not.toContain("ml-[47px]");
    fireEvent.click(groupBtn);
    const detail = screen.getByText(/claimed #3/).parentElement?.parentElement?.parentElement as HTMLElement;
    expect(detail.className).toContain("items-center");
    expect(detail.className).not.toContain("border-l");
  });

  it("lists different schedules as separate lines inside the updates disclosure", async () => {
    const fired = (seq: number, id: string, name: string): Message => ({
      ...msg(seq, lin, ""),
      kind: "system",
      action_kind: "schedule_fired",
      payload_json: JSON.stringify({ schedule_id: id, name }),
    });
    messages = [msg(1, sam, "hello"), fired(2, "a", "alpha"), fired(3, "a", "alpha"), fired(4, "b", "beta"), msg(5, sam, "after")];
    renderView();
    await screen.findByText("after");

    fireEvent.click(screen.getByRole("button", { name: /2 updates/ }));
    expect(screen.getByText(/ran schedule alpha$/)).toBeTruthy();
    expect(screen.getByText(/^2\u00d7 \u00b7 /)).toBeTruthy();
    expect(screen.getByText(/ran schedule beta$/)).toBeTruthy();
  });
});

describe("composer", () => {
  it("keeps focus after sending and clears the composer", async () => {
    const view = renderView();
    const box = await screen.findByRole("textbox", { name: "Message #engineering" });
    fireEvent.change(box, { target: { value: "shipping it" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled());
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(""));
    expect(document.activeElement).toBe(box);
    view.unmount();
  });

  it("keeps a draft per conversation", async () => {
    const first = renderView();
    const firstBox = await screen.findByRole("textbox", { name: "Message #engineering" });
    fireEvent.change(firstBox, { target: { value: "half-written" } });
    first.unmount();

    const other = renderView(channel("conv-design", "design"));
    expect((await screen.findByRole("textbox", { name: "Message #design" }) as HTMLTextAreaElement).value).toBe("");
    other.unmount();

    renderView();
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Message #engineering" }) as HTMLTextAreaElement).value).toBe("half-written"),
    );
  });

  it("keeps a selection across Markdown formatting linked to the source", async () => {
    const prefix = "🌊 Formats\n\n- ";
    const passage = "**漫画格式**：图片型 `.epub`/[.mobi](https://example.org) 漫画";
    messages[0] = msg(1, sam, prefix + passage + "\n- Next");
    renderView();
    const item = (await screen.findByText("漫画格式")).closest("li")!;
    const range = document.createRange();
    range.selectNodeContents(item);
    range.getBoundingClientRect = () => new DOMRect(80, 80, 200, 20);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const box = screen.getByRole("textbox", { name: "Message #engineering" });
    fireEvent.change(box, { target: { value: "draft" } });
    fireEvent.mouseUp(document);
    fireEvent.click(await screen.findByRole("button", { name: "Quote selection" }));
    const saved = readAllDrafts()[conv.id];
    expect(saved.quotes?.[0].quote_range).toEqual([Array.from(prefix).length, Array.from(prefix + passage).length]);
    expect(saved.quotes?.[0].excerpt).toBe("漫画格式：图片型 .epub/.mobi 漫画");
    expect(saved.text).toBe("draft");
  });

  it("quotes a selected passage across a restart and retries the same reference offline", async () => {
    messages[0] = msg(1, sam, "一🌊二三四");
    const view = renderView();
    const text = (await screen.findByText("一🌊二三四")).firstChild!;
    const range = document.createRange();
    range.setStart(text, 3);
    range.setEnd(text, 5);
    range.getBoundingClientRect = () => new DOMRect(80, 80, 20, 20);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(document);
    fireEvent.click(await screen.findByRole("button", { name: "Quote selection" }));
    expect(await screen.findByText("…二三")).toBeTruthy();
    const drafts = readAllDrafts();
    expect(drafts[conv.id].quotes?.[0].quote_range).toEqual([2, 4]);
    expect(drafts[conv.id].text).toBe("");
    view.unmount();
    clearAllDraftsForTests();
    restoreDrafts(drafts);
    renderView();
    expect(await screen.findByText("…二三")).toBeTruthy();
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.change(screen.getByRole("textbox", { name: "Message #engineering" }), { target: { value: "reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(/will send on reconnect/);
    expect(listOutboxMessages("studio", conv.id)[0].refs).toEqual(["msg:1@2:4"]);
    expect(screen.queryByLabelText("Remove quote from Sam")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(listOutboxMessages("studio", conv.id)).toHaveLength(0));
    expect(api.sendMessage).toHaveBeenLastCalledWith("studio", conv.id, "reply", undefined, [], ["msg:1@2:4"], expect.any(String));
  });

  it("quotes a whole message from the menu and removes it without changing the draft", async () => {
    renderView();
    const row = (await screen.findByText("message 1")).closest("article")!;
    const box = screen.getByRole("textbox", { name: "Message #engineering" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "my draft" } });
    for (let i = 0; i < 2; i++) {
      fireEvent.click(within(row).getByRole("button", { name: "More message actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Quote in reply" }));
    }
    expect(readAllDrafts()[conv.id].quotes).toHaveLength(1);
    expect(box.value).toBe("my draft");
    fireEvent.click(screen.getByLabelText("Remove quote from Sam"));
    expect(box.value).toBe("my draft");
    expect(readAllDrafts()[conv.id].quotes).toBeUndefined();
  });

  it("opens the thread pane on reply instead of a composer reply bar", async () => {
    const { onOpenDetail } = renderView();
    await screen.findByText("message 2");
    const row = screen.getByText("message 2").closest("article")!;
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Reply" }));
    expect(onOpenDetail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "thread", threadConvID: "", pendingRoot: expect.objectContaining({ body_markdown: "message 2" }) }),
    );
    expect(screen.queryByText("Replying in thread to")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message #engineering" })).toBeTruthy();
  });
});

describe("@mention autocomplete", () => {
  it("offers agents first and inserts the picked name without sending", async () => {
    renderView();
    await screen.findByText("message 2");
    const box = screen.getByRole("textbox", { name: "Message #engineering" });
    fireEvent.change(box, { target: { value: "@" } });

    const list = await screen.findByRole("listbox", { name: "Mention candidates" });
    const options = within(list).getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0].textContent).toContain("Lin");
    expect(options[0].textContent).toContain("Agent");
    expect(options[1].textContent).toContain("Sam");
    expect(options[1].textContent).toContain("member");

    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(within(list).getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });

    expect((box as HTMLTextAreaElement).value).toBe("@Sam ");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);
  });

  it("filters as you type and disappears without a match", async () => {
    renderView();
    await screen.findByText("message 2");
    const box = screen.getByRole("textbox", { name: "Message #engineering" });

    fireEvent.change(box, { target: { value: "@n" } });
    const list = await screen.findByRole("listbox", { name: "Mention candidates" });
    const options = within(list).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("Lin");

    fireEvent.change(box, { target: { value: "@zzz" } });
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "Mention candidates" })).toBeNull());
    fireEvent.keyDown(box, { key: "Escape" });
  });

  it("defers composer state sync during IME composition and commits only the final composed text", async () => {
    renderView();
    await screen.findByText("message 2");
    const box = screen.getByRole("textbox", { name: "Message #engineering" }) as HTMLTextAreaElement;

    fireEvent.compositionStart(box);
    box.value = "you'shi'hou";
    fireEvent.change(box, { target: { value: "you'shi'hou" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(api.sendMessage).not.toHaveBeenCalled();

    box.value = "有时候";
    fireEvent.compositionEnd(box);
    expect(box.value).toBe("有时候");

    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("studio", conv.id, "有时候", undefined, [], undefined, expect.any(String)));
  });
});

describe("channel header", () => {
  it("keeps a compact members entry with the channel size", async () => {
    const { onOpenDetail } = renderView();
    await screen.findByText("message 2");
    const entry = await screen.findByRole("button", { name: "Members" });
    expect(entry.getAttribute("title")).toBe("Members");
    expect(within(entry).getByText("2")).toBeTruthy();
    expect(entry.querySelectorAll("svg")).toHaveLength(1);
    fireEvent.click(entry);
    expect(onOpenDetail).toHaveBeenCalledWith({ kind: "members", convID: conv.id });
  });
});

describe("@mention highlights in messages", () => {
  it("opens agent or human detail when clicking a highlighted @mention", async () => {
    messages = [msg(1, lisi, "cc @Lin and @Sam for review")];
    const { onOpenDetail } = renderView();

    const agentMention = await screen.findByRole("button", { name: "@Lin" });
    fireEvent.click(agentMention);
    expect(onOpenDetail).toHaveBeenCalledWith({ kind: "agent", memberID: lin.id });

    const humanMention = screen.getByRole("button", { name: "@Sam" });
    fireEvent.click(humanMention);
    expect(onOpenDetail).toHaveBeenCalledWith({ kind: "human", memberID: sam.id });
  });
});

describe("thread reply summary", () => {
  it("shows the newest replies under the root message and opens the thread", async () => {
    messages = [
      {
        ...msg(1, lisi, "rollout plan?"),
        reply_count: 7,
        thread_conversation_id: "th-1",
        last_reply_at: new Date(Date.UTC(2026, 10, 19, 10, 9)).toISOString(),
        latest_replies: [
          {
            message_id: "r-1",
            seq: 2,
            author_member_id: lin.id,
            author_display_name: lin.display_name,
            author_kind: "agent",
            preview: "canary first",
            created_at: new Date(Date.UTC(2026, 10, 19, 10, 5)).toISOString(),
          },
          {
            message_id: "r-2",
            seq: 3,
            author_member_id: sam.id,
            author_display_name: sam.display_name,
            author_kind: "human",
            preview: "then the rest",
            created_at: new Date(Date.UTC(2026, 10, 19, 10, 9)).toISOString(),
          },
        ],
      },
    ];
    const { onOpenDetail } = renderView();

    const summary = await screen.findByRole("button", { name: /7 replies/ });
    expect(within(summary).getByText("canary first")).toBeTruthy();
    expect(within(summary).getByText("then the rest")).toBeTruthy();
    expect(within(summary).getByText("Lin")).toBeTruthy();
    expect(within(summary).getByText(formatClock(new Date(Date.UTC(2026, 10, 19, 10, 9)).toISOString()))).toBeTruthy();
    expect(within(summary).queryByText(/^Last /)).toBeNull();

    fireEvent.click(within(summary).getByText("then the rest"));
    expect(onOpenDetail).toHaveBeenCalledWith({
      kind: "thread",
      threadConvID: "th-1",
      rootMessageID: "msg-1",
      parentSlug: "engineering",
      fromChannelID: "conv-eng",
    });
  });

  it("keeps the count and fallback time when a thread has no text replies to preview", async () => {
    const lastAt = new Date(Date.UTC(2026, 10, 19, 10, 9)).toISOString();
    messages = [{ ...msg(1, lisi, "see thread"), reply_count: 2, last_reply_at: lastAt, thread_conversation_id: "th-2" }];
    renderView();
    const summary = await screen.findByRole("button", { name: /2 replies/ });
    expect(within(summary).queryAllByRole("img")).toHaveLength(0);
    expect(within(summary).getByText(`Last ${formatClock(lastAt)}`)).toBeTruthy();
  });
});

describe("message author header", () => {
  it("omits the Agent tag next to agent author names", async () => {
    messages = [msg(1, lin, "ready to ship")];
    renderView();
    await screen.findByText("ready to ship");
    const row = screen.getByText("ready to ship").closest("article") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Lin" })).toBeTruthy();
    expect(within(row).queryByText("Agent")).toBeNull();
  });
});

describe("error resilience", () => {
  it("shows an inline retry state when messages fail to load instead of an empty welcome", async () => {
    vi.spyOn(api, "listMessages").mockRejectedValueOnce(new Error("server unavailable"));
    renderView();

    expect(await screen.findByText("Couldn't load messages")).toBeTruthy();
    expect(screen.getByText("server unavailable")).toBeTruthy();
    expect(screen.queryByText(/Welcome to #engineering/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("message 2")).toBeTruthy();
  });
});

describe("channel workflow and out-of-channel mentions", () => {
  it("opens channel tasks panel from the header button", async () => {
    const { onOpenDetail } = renderView();
    await screen.findByText("message 2");
    fireEvent.click(screen.getByRole("button", { name: "Channel tasks" }));
    expect(onOpenDetail).toHaveBeenCalledWith({ kind: "channel_tasks", convID: conv.id });
  });

  it("warns and offers one-click invite when mentioning an agent outside the channel", async () => {
    const kira: Member = {
      id: "m-kira",
      space_id: "s",
      kind: "agent",
      display_name: "Kira",
      access_level: "member",
      agent: { role_text: "Reviewer", driver_kind: "acp", runtime_state: "idle" },
      created_at: "2026-11-19T10:00:00Z",
    };
    const inviteSpy = vi.spyOn(api, "inviteToChannel").mockResolvedValue({ ok: true });
    renderView(conv, { ...boot, members: [lisi, lin, sam, kira] });
    await screen.findByText("message 2");

    const box = screen.getByRole("textbox", { name: "Message #engineering" });
    fireEvent.change(box, { target: { value: "Hey @Kira please check" } });

    expect(await screen.findByText(/isn't in #engineering/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
    await waitFor(() => expect(inviteSpy).toHaveBeenCalledWith("studio", conv.id, kira.id));
  });

  it("sets spellcheck=false on the composer textarea when spell check is disabled", async () => {
    renderView();
    await screen.findByText("message 2");
    const box = screen.getByRole("textbox", { name: "Message #engineering" });
    expect(box.getAttribute("spellcheck")).toBeNull();

    act(() => writeSpellCheck("off"));
    await waitFor(() => expect(box.getAttribute("spellcheck")).toBe("false"));

    act(() => writeSpellCheck("on"));
    await waitFor(() => expect(box.getAttribute("spellcheck")).toBeNull());
  });
});

describe("live agent status and DM header details", () => {
  it("keeps the composer status line to who is working, with live activity only in the tooltip", async () => {
    const busyLin: Member = {
      ...lin,
      agent: {
        ...lin.agent!,
        runtime_state: "working",
        focus_conversation_id: conv.id,
        activity: { tool: "bash" },
      },
    };
    renderView(conv, { ...boot, members: [lisi, busyLin, sam] });
    await screen.findByText("message 2");
    const status = screen.getByRole("button", { name: /Lin is working/ });
    expect(status.textContent).toBe("Lin is working");
    expect(status.getAttribute("title")).toMatch(/Running bash/);
    expect(screen.queryByText(/working on a reply/)).toBeNull();
  });

  it("offers inline Restart on DM agent error and opens agent detail from the DM header", async () => {
    const errLin: Member = {
      ...lin,
      agent: {
        ...lin.agent!,
        runtime_state: "error",
        last_error_code: "model_unreachable",
        last_error_detail: "ENOTFOUND api.example.com",
      },
    };
    const dmConv: Conversation = {
      id: "dm-lin",
      space_id: "s",
      kind: "dm",
      peer_member_id: errLin.id,
      peer_display_name: errLin.display_name,
      peer_kind: "agent",
      next_seq: 1,
      read_seq: 0,
      unread_count: 0,
      mention_count: 0,
      following: false,
    };
    const ctrlSpy = vi.spyOn(api, "controlAgent").mockResolvedValue({ ok: true });
    const { onOpenDetail } = renderView(dmConv, { ...boot, members: [lisi, errLin, sam], conversations: [conv, dmConv] });
    await screen.findByText("message 2");

    const restartBtn = screen.getByRole("button", { name: "Restart Lin" });
    fireEvent.click(restartBtn);
    await waitFor(() => expect(ctrlSpy).toHaveBeenCalledWith("studio", errLin.id, "restart"));

    const heading = screen.getByRole("heading", { name: "Lin" });
    fireEvent.click(within(heading).getByRole("button", { name: "Lin" }));
    expect(onOpenDetail).toHaveBeenCalledWith({ kind: "agent", memberID: errLin.id });
  });

  it("renders channel_member_joined as a compact system divider bar", async () => {
    messages = [
      msg(1),
      {
        ...msg(2, lisi, ""),
        kind: "action",
        action_kind: "channel_member_joined",
        payload_json: JSON.stringify({ channel_id: conv.id, slug: "eng", member_id: sam.id, display_name: "Sam", self: false }),
      },
    ];
    renderView();
    expect(await screen.findByText(/Lisi added Sam/)).toBeTruthy();
  });

  it("renders channel_renamed as a compact system divider bar", async () => {
    messages = [
      msg(1),
      {
        ...msg(2, lisi, ""),
        kind: "action",
        action_kind: "channel_renamed",
        payload_json: JSON.stringify({ channel_id: conv.id, from_slug: "eng", to_slug: "eng_core" }),
      },
    ];
    renderView();
    expect(await screen.findByText(/Lisi renamed #eng to #eng_core/)).toBeTruthy();
  });

  it("shows a Hide keyboard button in mobile composer only while focused and blurs on click", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes("max-width"),
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      renderView();
      await screen.findByText("message 2");
      const box = screen.getByRole("textbox", { name: "Message #engineering" });
      expect(screen.queryByRole("button", { name: "Hide keyboard" })).toBeNull();

      fireEvent.focus(box);
      const hideBtn = screen.getByRole("button", { name: "Hide keyboard" });
      expect(hideBtn).toBeTruthy();
      expect(hideBtn.className).toContain("bg-accent-soft");

      const blurSpy = vi.spyOn(box, "blur");
      fireEvent.click(hideBtn);
      expect(blurSpy).toHaveBeenCalledTimes(1);

      fireEvent.blur(box);
      expect(screen.queryByRole("button", { name: "Hide keyboard" })).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("prevents pre-click blur on Send mousedown and blurs after sending on mobile", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes("max-width"),
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const sendSpy = vi.spyOn(api, "sendMessage").mockResolvedValue({
        message: msg(3, lisi, "Hello mobile"),
      });
      renderView();
      await screen.findByText("message 2");

      const box = screen.getByRole("textbox", { name: "Message #engineering" });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: "Hello mobile" } });

      const sendBtn = screen.getByRole("button", { name: "Send" });
      const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      sendBtn.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);

      const blurSpy = vi.spyOn(box, "blur");
      fireEvent.click(sendBtn);

      await waitFor(() => expect(sendSpy).toHaveBeenCalledWith("studio", "conv-eng", "Hello mobile", undefined, [], undefined, expect.any(String)));
      expect(blurSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("collapses channel header actions into overflow menu and supports inline channel switching on mobile", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes("max-width"),
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const design = channel("conv-design", "design");
      const { onOpenDetail, onOpenConversation } = renderView(conv, {
        ...boot,
        conversations: [conv, design],
      });
      await screen.findByText("message 2");

      // Standalone channel action buttons are collapsed on mobile
      expect(screen.queryByRole("button", { name: "Members" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Channel artifacts" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Channel tasks" })).toBeNull();

      // Overflow menu exposes Search, Artifacts, Tasks, Members
      fireEvent.click(screen.getByRole("button", { name: "Channel actions" }));
      const membersItem = await screen.findByRole("menuitem", { name: /Members/ });
      fireEvent.click(membersItem);
      expect(onOpenDetail).toHaveBeenCalledWith({ kind: "members", convID: conv.id });

      // Inline channel switcher switches channels
      fireEvent.click(screen.getByRole("button", { name: "Switch channel" }));
      const designItem = await screen.findByRole("menuitemradio", { name: /design/ });
      fireEvent.click(designItem);
      expect(onOpenConversation).toHaveBeenCalledWith("conv-design");
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("refetches fresh messages on mount even within staleTime and never marks unread messages read before fetching them", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
    // Seed a "fresh" cached page with only messages 1..2 (e.g. from recent visit or sidebar hover prefetch).
    qc.setQueryData(["messages", "studio", conv.id], {
      messages: [msg(1), msg(2)],
      read_seq: 2,
      following: false,
    });

    // Server now has message 3, and Inbox reports 1 unread message.
    messages = [msg(1), msg(2), msg(3, sam, "fresh from inbox")];
    readSeq = 2;
    let resolveFetch!: (v: { messages: Message[]; read_seq: number; following: boolean }) => void;
    const listSpy = vi.spyOn(api, "listMessages").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const markReadSpy = vi.spyOn(api, "markRead").mockResolvedValue({ ok: true });

    const unreadConv: Conversation = { ...conv, next_seq: 4, read_seq: 2, unread_count: 1 };
    const bootWithInbox: BootstrapData = {
      ...boot,
      conversations: [unreadConv],
      inbox: [
        {
          conversation_id: conv.id,
          kind: "public",
          title: "#engineering",
          unread_count: 1,
          mention_count: 0,
          needs_attention: true,
          reason: "channel",
          latest_seq: 3,
          latest_at: "2026-11-19T10:03:00Z",
          notify_level: "all",
          following: false,
        },
      ],
    };

    render(
      <QueryClientProvider client={qc}>
        <ConversationView spaceSlug="studio" boot={bootWithInbox} conv={unreadConv} onOpenDetail={vi.fn()} onOpenConversation={vi.fn()} />
      </QueryClientProvider>,
    );

    // Must immediately refetch despite 10s staleTime, and must NOT call markRead while only stale cache is loaded.
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1));
    expect(markReadSpy).not.toHaveBeenCalled();

    // Deliver fresh server response containing message 3.
    await act(async () => {
      resolveFetch({ messages, read_seq: 2, following: false });
    });

    expect(await screen.findByText("fresh from inbox")).toBeTruthy();
    await waitFor(() => expect(markReadSpy).toHaveBeenCalledWith("studio", conv.id, 3));
  });

  it("does not auto-jump or re-render inline marks while typing search, and jumps on explicit selection", async () => {
    messages = [
      msg(1, sam, "Deploy the lightbox zoom patch"),
      msg(2, sam, "Another unrelated note"),
    ];
    vi.spyOn(api, "searchMessages").mockResolvedValue({
      hits: [
        {
          message_id: "msg-1",
          conversation_id: conv.id,
          conversation_kind: "public",
          conversation_title: "#engineering",
          author_member_id: sam.id,
          author_display_name: "Sam",
          author_kind: "human",
          snippet: "Deploy the lightbox zoom patch",
          seq: 1,
          created_at: "2026-11-19T10:01:00Z",
        },
      ],
    });

    const scrollSpy = vi.fn();
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { container } = render(
        <QueryClientProvider client={qc}>
          <ConversationView
            spaceSlug="studio"
            boot={boot}
            conv={conv}
            onOpenDetail={vi.fn()}
            onOpenConversation={vi.fn()}
          />
        </QueryClientProvider>,
      );

      await screen.findByText("Deploy the lightbox zoom patch");

      fireEvent.click(screen.getByRole("button", { name: /Search in conversation/ }));
      const searchInput = screen.getByPlaceholderText("Search in #engineering…");
      fireEvent.change(searchInput, { target: { value: "lightbox" } });

      await waitFor(() => {
        expect(screen.getByRole("option")).toBeTruthy();
      });
      // Typing shows the match list without auto-jumping or injecting inline marks into the message stream.
      expect(scrollSpy).not.toHaveBeenCalled();
      expect(container.querySelectorAll('[data-message-stream="true"] mark[data-doc-search-match]').length).toBe(0);

      // Explicitly selecting a match jumps immediately with behavior: "auto".
      fireEvent.click(screen.getByRole("option"));
      await waitFor(() => {
        expect(scrollSpy).toHaveBeenCalledWith({ block: "center", behavior: "auto" });
      });

      // Clearing search keeps the message stream visible and does not trigger another jump.
      scrollSpy.mockClear();
      fireEvent.change(searchInput, { target: { value: "" } });
      expect(screen.getByText("Deploy the lightbox zoom patch")).toBeTruthy();
      expect(scrollSpy).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});

it("only clears the submitted attachments and text, even if the response is delayed", async () => {
  let finish!: (value: { message: Message }) => void;
  const sent = vi.mocked(api.sendMessage).mockReturnValueOnce(new Promise((r) => { finish = r; }));
  restoreDrafts({ [conv.id]: { text: "send with file", replyTo: null, attachments: [{
    id: "attachment", space_id: "s", name: "sample.zip", media_type: "application/zip", size_bytes: 24, created_at: "", uploader_member_id: lisi.id,
  }] } });
  renderView();
  const box = await screen.findByRole("textbox", { name: "Message #engineering" }) as HTMLTextAreaElement;
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(box.value).toBe("");
  fireEvent.change(box, { target: { value: "second" } });
  await act(async () => finish({ message: msg(3, lisi) }));
  expect(box.value).toBe("second");
  expect(readAllDrafts()[conv.id].text).toBe("second");
  expect(sent.mock.calls[0][4]).toEqual(["attachment"]);
});

it("loads the older page for a global search hit and highlights it", async () => {
  vi.mocked(api.listMessages).mockImplementation(async (_s, _id, _mark, opts) => ({
    messages: opts?.beforeSeq ? [msg(1)] : [msg(101)], read_seq: 101, following: true, has_more: !opts?.beforeSeq,
  }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={qc}>
      <ConversationView spaceSlug="studio" boot={boot} conv={conv} onOpenDetail={vi.fn()} focus={{ id: "msg-1", seq: 1 }} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(container.querySelector('[data-message-id="msg-1"] article.bg-accent-soft')).toBeTruthy());
  expect(api.listMessages).toHaveBeenCalledWith("studio", conv.id, false, expect.objectContaining({ beforeSeq: 101 }));
});

it("collapses secondary tools based on the chat column, leaving search in reach", async () => {
  let resize: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private cb: () => void) {}
    observe(el: HTMLElement) { if (el.tagName === "HEADER") resize = this.cb; }
    unobserve() {}
    disconnect() {}
  });
  try {
    const { container } = renderView();
    await screen.findByText("message 2");
    const header = container.querySelector("header")!;
    Object.defineProperty(header, "clientWidth", { value: 360, configurable: true });
    act(() => resize?.());
    expect(screen.getByRole("heading", { name: "engineering" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Search in conversation/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Channel threads" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Channel actions" }));
    expect(await screen.findByRole("menuitem", { name: /Threads/ })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    Object.defineProperty(header, "clientWidth", { value: 750 });
    act(() => resize?.());
    expect(screen.getByRole("button", { name: "Channel threads" })).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});
