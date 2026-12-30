import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Member, type Task } from "../api";
import { clearFileResolveCache } from "../fileResolve";
import { MessageBody, parseCopyablePath, parseLocalFilePath, parseWorkspaceFilePath } from "./MessageBody";

afterEach(() => {
  cleanup();
  clearFileResolveCache();
  vi.restoreAllMocks();
});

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
const lin2: Member = {
  id: "m-lin2",
  space_id: "s",
  kind: "agent",
  display_name: "Lin_2",
  access_level: "member",
  agent: { role_text: "Reviewer", driver_kind: "acp", runtime_state: "idle" },
  created_at: "2026-11-19T10:00:00Z",
};
const members = [lisi, sam, lin, lin2];

describe("MessageBody @mentions", () => {
  it("highlights known mentions case-insensitively and dispatches clicks", () => {
    const onSelect = vi.fn();
    render(<MessageBody body="Hey @lin and @SAM, please check with @Lin_2 and @lisi." members={members} selfID={lisi.id} onSelectMember={onSelect} />);

    const linBtn = screen.getByRole("button", { name: "@lin" });
    const samBtn = screen.getByRole("button", { name: "@SAM" });
    const lin2Btn = screen.getByRole("button", { name: "@Lin_2" });
    const lisiBtn = screen.getByRole("button", { name: "@lisi" });

    // Other members use the subtle link tint; mentions of the viewer carry the warm accent.
    expect(linBtn.className).toContain("bg-link/12");
    expect(linBtn.className).toContain("text-link");
    expect(linBtn.className).not.toContain("accent");
    expect(lisiBtn.className).toContain("bg-accent-soft");
    expect(lisiBtn.className).toContain("text-accent-text");

    fireEvent.click(linBtn);
    expect(onSelect).toHaveBeenCalledWith(lin);

    fireEvent.click(samBtn);
    expect(onSelect).toHaveBeenCalledWith(sam);

    fireEvent.click(lin2Btn);
    expect(onSelect).toHaveBeenCalledWith(lin2);
  });

  it("ignores code blocks, inline code, links, emails, prefixes and unknown handles", () => {
    const onSelect = vi.fn();
    const md = [
      "Plain @unknown and @linear and email foo@lin.dev.",
      "Inline `@lin` and link [ping @lin](https://example.com/@lin).",
      "```",
      "@lin inside fence",
      "```",
      "Chinese boundary: 请@lin看一下。",
    ].join("\n\n");

    const { container } = render(<MessageBody body={md} members={members} selfID={lisi.id} onSelectMember={onSelect} />);

    const mentions = container.querySelectorAll("[data-mention]");
    expect(mentions).toHaveLength(1);
    expect(mentions[0].textContent).toBe("@lin");
    fireEvent.click(mentions[0]);
    expect(onSelect).toHaveBeenCalledWith(lin);
  });

  it("highlights @all as a non-clickable badge", () => {
    const onSelect = vi.fn();
    const { container } = render(<MessageBody body="Heads up @all" members={members} selfID={lisi.id} onSelectMember={onSelect} />);

    expect(screen.queryByRole("button")).toBeNull();
    const allChip = container.querySelector('[data-mention="all"]');
    expect(allChip?.textContent).toBe("@all");
    expect(allChip?.className).toContain("bg-accent-soft");
    expect(allChip?.className).toContain("text-accent-text");
    expect(allChip?.className).toContain("ring-accent/25");
  });

  it("highlights known #N task refs, skips code/unknown refs, and copies fenced code blocks", async () => {
    const task14: Task = {
      id: "t-14",
      space_id: "s",
      number: 14,
      channel_id: "c1",
      title: "Fix pagination",
      description: "",
      status: "in_progress",
      creator_member_id: lisi.id,
      revision: 1,
      message_count: 0,
      created_at: "2026-11-19T10:00:00Z",
      updated_at: "2026-11-19T10:00:00Z",
    };
    const onSelectTask = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const md = "See #14 and ignore #999 and `#14`.\n\n```sh\nsumi task show t-14\n```";
    render(<MessageBody body={md} members={members} tasks={[task14]} selfID={lisi.id} onSelectTask={onSelectTask} />);

    const taskBtn = screen.getByRole("button", { name: "#14" });
    expect(taskBtn.getAttribute("title")).toBe("#14 Fix pagination · Doing");
    expect(taskBtn.dataset.status).toBe("in_progress");
    fireEvent.click(taskBtn);
    expect(onSelectTask).toHaveBeenCalledWith(task14);

    const copyBtn = screen.getByRole("button", { name: "Copy code" });
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("sumi task show t-14\n"));
  });

  it("renders CJK bold emphasis adjacent to Chinese punctuation", () => {
    const { container } = render(<MessageBody body="这是**重要（加粗）**说明。" members={members} selfID={lisi.id} />);
    const strong = container.querySelector("strong");
    expect(strong?.textContent).toBe("重要（加粗）");
  });

  it("parses safe workspace file paths and rejects URLs, traversal, secrets, and shell snippets", () => {
    expect(parseWorkspaceFilePath("notes.md")).toBe("notes.md");
    expect(parseWorkspaceFilePath("./docs/plan.md")).toBe("docs/plan.md");
    expect(parseWorkspaceFilePath("src/api.ts:42-50")).toBe("src/api.ts");
    expect(parseWorkspaceFilePath("src/api.ts#L12-L20")).toBe("src/api.ts");
    expect(parseWorkspaceFilePath("/Users/alice/.sumi/agents/a1/workspace/reports/out.md")).toBe("reports/out.md");
    expect(parseWorkspaceFilePath("Makefile")).toBe("Makefile");

    expect(parseWorkspaceFilePath("https://example.com/readme.md")).toBeNull();
    expect(parseWorkspaceFilePath("../secret.txt")).toBeNull();
    expect(parseWorkspaceFilePath(".env")).toBeNull();
    expect(parseWorkspaceFilePath(".ssh/id_rsa")).toBeNull();
    expect(parseWorkspaceFilePath("/etc/hosts")).toBeNull();
    expect(parseWorkspaceFilePath("console.log")).toBeNull();
    expect(parseWorkspaceFilePath("go test ./...")).toBeNull();
  });

  it("turns workspace file paths in agent messages into clickable triggers and leaves human messages plain", () => {
    const onOpen = vi.fn();
    const md = [
      "Updated `docs/plan.md:12`, wrote reports/summary.md, and linked [notes](./notes.md).",
      "External [site](https://example.com/a.md) and `console.log` stay normal.",
      "```ts",
      "import './ignored.ts';",
      "```",
    ].join("\n\n");

    const { rerender } = render(<MessageBody body={md} members={members} selfID={lisi.id} onOpenWorkspaceFile={onOpen} />);

    const codeLink = screen.getByRole("link", { name: "docs/plan.md:12" });
    expect(codeLink.className).toContain("md-file-link");
    expect(codeLink.closest(".md-file-ref")).toBeNull();
    expect(codeLink.className).not.toContain("inline-flex");
    fireEvent.click(codeLink);
    expect(onOpen).toHaveBeenLastCalledWith("docs/plan.md");

    fireEvent.click(screen.getByRole("link", { name: "reports/summary.md" }));
    expect(onOpen).toHaveBeenLastCalledWith("reports/summary.md");

    fireEvent.click(screen.getByRole("link", { name: "notes" }));
    expect(onOpen).toHaveBeenLastCalledWith("notes.md");

    expect(screen.queryByRole("link", { name: "console.log" })).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(3);

    rerender(<MessageBody body="Check `docs/plan.md` and reports/summary.md" members={members} selfID={lisi.id} />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("opens local ~/ paths and associates bare filenames in the same message to the standalone local previewer", () => {
    const onWorkspace = vi.fn();
    const onLocal = vi.fn();
    const md = [
      "Read `~/Workspace/gh/abcdlsj/ryn/DESIGN.md` and `AGENTS.md`, then review DESIGN.md.",
      "Ignore `~/.ssh/config` and `~/Workspace/gh/abcdlsj/ryn/.env`.",
    ].join("\n\n");

    render(
      <MessageBody
        body={md}
        members={members}
        selfID={lisi.id}
        onOpenWorkspaceFile={onWorkspace}
        onOpenLocalFile={onLocal}
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "~/Workspace/gh/abcdlsj/ryn/DESIGN.md" }));
    expect(onLocal).toHaveBeenLastCalledWith("~/Workspace/gh/abcdlsj/ryn/DESIGN.md");

    fireEvent.click(screen.getByRole("link", { name: "AGENTS.md" }));
    expect(onLocal).toHaveBeenLastCalledWith("~/Workspace/gh/abcdlsj/ryn/AGENTS.md");

    fireEvent.click(screen.getByRole("link", { name: "DESIGN.md" }));
    expect(onLocal).toHaveBeenLastCalledWith("~/Workspace/gh/abcdlsj/ryn/DESIGN.md");

    expect(screen.queryByRole("link", { name: "~/.ssh/config" })).toBeNull();
    expect(screen.queryByRole("link", { name: "~/Workspace/gh/abcdlsj/ryn/.env" })).toBeNull();
    expect(onWorkspace).not.toHaveBeenCalled();
  });

  it("renders inline attachment placeholders as clickable chips without colliding with task refs", () => {
    const onSelectAttachment = vi.fn();
    const onSelectTask = vi.fn();
    const task1: Task = {
      id: "t-1",
      space_id: "s",
      number: 1,
      channel_id: "c1",
      title: "First task",
      description: "",
      status: "todo",
      creator_member_id: lisi.id,
      revision: 1,
      message_count: 0,
      created_at: "2026-11-20T00:00:00Z",
      updated_at: "2026-11-20T00:00:00Z",
    };
    const att1 = {
      id: "att-1",
      index: 1,
      space_id: "s",
      uploader_member_id: lisi.id,
      name: "image.png",
      media_type: "image/png",
      size_bytes: 1024,
      created_at: "2026-11-20T00:00:00Z",
    };
    const att2 = {
      id: "att-2",
      index: 2,
      space_id: "s",
      uploader_member_id: lisi.id,
      name: "report.pdf",
      media_type: "application/pdf",
      size_bytes: 4096,
      created_at: "2026-11-20T00:00:00Z",
    };

    render(
      <MessageBody
        body="See [Image #1], [File #2: report.pdf], and task #1."
        members={members}
        tasks={[task1]}
        attachments={[att1, att2]}
        selfID={lisi.id}
        onSelectTask={onSelectTask}
        onSelectAttachment={onSelectAttachment}
      />,
    );

    const imgBtn = screen.getByRole("button", { name: "[Image #1]" });
    const fileBtn = screen.getByRole("button", { name: "[File #2: report.pdf]" });
    const taskBtn = screen.getByRole("button", { name: "#1" });

    fireEvent.click(imgBtn);
    expect(onSelectAttachment).toHaveBeenLastCalledWith(att1);
    fireEvent.click(fileBtn);
    expect(onSelectAttachment).toHaveBeenLastCalledWith(att2);
    fireEvent.click(taskBtn);
    expect(onSelectTask).toHaveBeenLastCalledWith(task1);
  });

  it("renders artifact:<slug> references in prose, inline code, and links as clickable openers", () => {
    const onSelectArtifact = vi.fn();
    const art = {
      id: "art-1",
      space_id: "s",
      slug: "midnight-teppan-m3-asset-survey",
      title: "Midnight Teppan M3 Asset Survey",
      summary: "Asset inventory",
      pinned: true,
      current_version: 3,
      creator_member_id: lisi.id,
      updated_by_member_id: lisi.id,
      message_count: 2,
      created_at: "2026-11-20T00:00:00Z",
      updated_at: "2026-11-20T01:00:00Z",
    };

    render(
      <MessageBody
        body="See artifact:midnight-teppan-m3-asset-survey, `artifact:unloaded-spec`, and [Survey Link](artifact:midnight-teppan-m3-asset-survey)."
        members={members}
        artifacts={[art]}
        selfID={lisi.id}
        onSelectArtifact={onSelectArtifact}
      />,
    );

    const knownBtn = screen.getByRole("button", { name: /Midnight Teppan M3 Asset Survey/i });
    expect(knownBtn.getAttribute("data-artifact-ref")).toBe("midnight-teppan-m3-asset-survey");
    fireEvent.click(knownBtn);
    expect(onSelectArtifact).toHaveBeenLastCalledWith("art-1");

    const unknownBtn = screen.getByRole("button", { name: /artifact:unloaded-spec/i });
    expect(unknownBtn.getAttribute("data-artifact-ref")).toBe("unloaded-spec");
    fireEvent.click(unknownBtn);
    expect(onSelectArtifact).toHaveBeenLastCalledWith("unloaded-spec");

    const link = screen.getByRole("link", { name: "Survey Link" });
    fireEvent.click(link);
    expect(onSelectArtifact).toHaveBeenLastCalledWith("art-1");
  });
});

describe("MessageBody <details> collapsible blocks", () => {
  it("renders tight <details><summary> blocks with markdown body, local paths, and trailing content", () => {
    const onOpenLocalFile = vi.fn();
    const md = [
      "<details><summary>频率怎么定的 + 护栏 + 发现问题</summary>",
      "每轮 = 一次失败请求本身已阻塞 ~32s。",
      "脚本 ~/work/a100_hunt.sh，请 @lin 一起看。",
      "</details>",
      "----",
      "这种是啥文本格式，我们需要做特殊 ui 吗？",
    ].join("\n");

    const { container } = render(
      <MessageBody body={md} members={members} selfID={lisi.id} onOpenLocalFile={onOpenLocalFile} onSelectMember={vi.fn()} />,
    );

    const details = container.querySelector("details.md-details");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(false);

    const summary = details?.querySelector("summary.md-details-summary");
    expect(summary?.textContent).toBe("频率怎么定的 + 护栏 + 发现问题");

    const body = details?.querySelector(".md-details-body");
    expect(body?.textContent).toContain("每轮 = 一次失败请求本身已阻塞 ~32s");
    expect(body?.querySelector('[data-mention="Lin"]')).not.toBeNull();

    const fileLink = body?.querySelector('a[data-local-file="~/work/a100_hunt.sh"]');
    expect(fileLink).not.toBeNull();
    fireEvent.click(fileLink!);
    expect(onOpenLocalFile).toHaveBeenCalledWith("~/work/a100_hunt.sh");

    expect(container.querySelector("hr")).not.toBeNull();
    expect(container.textContent).toContain("这种是啥文本格式，我们需要做特殊 ui 吗？");
  });

  it("supports open attribute, inline formatting in summary, nested details, and default summary", () => {
    const md = [
      '<details open onclick="alert(1)">',
      "<summary><b>Outer</b> <code>v2</code></summary>",
      "",
      "Outer **bold** body.",
      "",
      "<details>",
      "Inner body without summary.",
      "</details>",
      "</details>",
    ].join("\n");

    const { container } = render(<MessageBody body={md} members={members} selfID={lisi.id} />);

    const allDetails = container.querySelectorAll("details.md-details");
    expect(allDetails).toHaveLength(2);

    const outer = allDetails[0];
    expect(outer.hasAttribute("open")).toBe(true);
    expect(outer.getAttribute("onclick")).toBeNull();
    expect(outer.querySelector("summary strong")?.textContent).toBe("Outer");
    expect(outer.querySelector("summary code")?.textContent).toBe("v2");

    const inner = allDetails[1];
    expect(inner.hasAttribute("open")).toBe(false);
    expect(inner.querySelector("summary")?.textContent).toBe("Details");
    expect(inner.querySelector(".md-details-body")?.textContent).toContain("Inner body without summary.");
  });

  it("does not parse details inside fenced code blocks, unclosed tags, or arbitrary raw HTML", () => {
    const md = [
      "```html",
      "<details><summary>Inside fence</summary>raw</details>",
      "```",
      "",
      "<details><summary>Unclosed</summary>",
      "still plain text",
      "",
      "<script>alert(1)</script>",
    ].join("\n");

    const { container } = render(<MessageBody body={md} members={members} selfID={lisi.id} />);

    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("<details><summary>Inside fence</summary>raw</details>");
  });
});

describe("MessageBody verified file resolution and copy-path interaction", () => {
  it("parses local/copyable paths strictly without misclassifying non-home paths or prose", () => {
    expect(parseLocalFilePath("~/Workspace/gh/abcdlsj/sumi/web/src/App.tsx")).toBe("~/Workspace/gh/abcdlsj/sumi/web/src/App.tsx");
    expect(parseLocalFilePath("/Users/alice/workspace/notes.md")).toBe("/Users/alice/workspace/notes.md");
    expect(parseLocalFilePath("/Applications/Sumi.app/Contents/MacOS/Sumi")).toBeNull();
    expect(parseLocalFilePath("/tmp/debug.log")).toBeNull();

    expect(parseCopyablePath("/Applications/Sumi.app/Contents/MacOS/Sumi")).toBe("/Applications/Sumi.app/Contents/MacOS/Sumi");
    expect(parseCopyablePath("~/Workspace/gh/abcdlsj/sumi")).toBe("~/Workspace/gh/abcdlsj/sumi");
    expect(parseCopyablePath("web/src/components/MessageBody.tsx:42")).toBeNull();
    expect(parseCopyablePath("memory.md")).toBeNull();
    expect(parseCopyablePath("memory/notes/")).toBeNull();
    expect(parseCopyablePath("./local.txt")).toBeNull();
    expect(parseCopyablePath("console.log")).toBeNull();
    expect(parseCopyablePath("v6.16.0")).toBeNull();
    expect(parseCopyablePath("go test ./...")).toBeNull();
    expect(parseCopyablePath("/Applications/...")).toBeNull();
    expect(parseCopyablePath("memory/notes/...")).toBeNull();
    expect(parseCopyablePath("../secret.txt")).toBeNull();
  });

  it("only highlights backend-verified workspace, memory, and local files and leaves missing paths plain", async () => {
    const resolveSpy = vi.spyOn(api, "resolveAgentFiles").mockResolvedValue({
      results: [
        { input: "docs/plan.md", scope: "workspace", path: "docs/plan.md" },
        { input: "MEMORY.md", scope: "memory", path: "MEMORY.md" },
        { input: "web/src/App.tsx", scope: "local", path: "~/Workspace/gh/abcdlsj/sumi/web/src/App.tsx" },
        { input: "missing/ghost.ts", scope: "" },
      ],
    });
    const onWorkspace = vi.fn();
    const onMemory = vi.fn();
    const onLocal = vi.fn();

    const md = [
      "Repo `~/Workspace/gh/abcdlsj/sumi`: updated `web/src/App.tsx`, `docs/plan.md`, `MEMORY.md`, and `missing/ghost.ts`.",
      "Binary `/Applications/Sumi.app/Contents/MacOS/Sumi` and `v6.16.0`.",
    ].join("\n\n");

    const { container } = render(
      <MessageBody
        body={md}
        members={members}
        selfID={lisi.id}
        fileResolveContext={{ spaceSlug: "main", agentID: "m-agent" }}
        onOpenWorkspaceFile={onWorkspace}
        onOpenMemoryFile={onMemory}
        onOpenLocalFile={onLocal}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "web/src/App.tsx" })).toBeTruthy();
    });

    expect(resolveSpy).toHaveBeenCalledWith(
      "main",
      "m-agent",
      expect.arrayContaining(["web/src/App.tsx", "docs/plan.md", "MEMORY.md", "missing/ghost.ts"]),
      ["~/Workspace/gh/abcdlsj/sumi"],
    );

    const wsLink = screen.getByRole("link", { name: "docs/plan.md" });
    expect(wsLink.closest(".md-file-ref")).toBeNull();
    fireEvent.click(wsLink);
    expect(onWorkspace).toHaveBeenCalledWith("docs/plan.md");

    const memLink = screen.getByRole("link", { name: "MEMORY.md" });
    expect(memLink.closest(".md-file-ref")).toBeNull();
    fireEvent.click(memLink);
    expect(onMemory).toHaveBeenCalledWith("MEMORY.md");

    const localLink = screen.getByRole("link", { name: "web/src/App.tsx" });
    expect(localLink.closest(".md-file-ref")).toBeNull();
    fireEvent.click(localLink);
    expect(onLocal).toHaveBeenCalledWith("~/Workspace/gh/abcdlsj/sumi/web/src/App.tsx");

    // Non-existent relative paths stay plain code with no copy button; absolute paths remain copyable.
    expect(screen.queryByRole("link", { name: "missing/ghost.ts" })).toBeNull();
    expect(screen.queryByRole("link", { name: "/Applications/Sumi.app/Contents/MacOS/Sumi" })).toBeNull();
    expect(container.querySelector('code[data-copyable-path="missing/ghost.ts"]')).toBeNull();
    expect(container.querySelector('code[data-copyable-path="/Applications/Sumi.app/Contents/MacOS/Sumi"]')).not.toBeNull();
    expect(container.querySelector('code[data-copyable-path="v6.16.0"]')).toBeNull();
  });

  it("shows hover copy buttons only for absolute paths, never for relative file links or bare relative paths", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onWorkspace = vi.fn();
    const onMemory = vi.fn();
    const onLocal = vi.fn();

    // Relative workspace file links stay clickable to open, without a hover copy button.
    const { rerender } = render(
      <MessageBody
        body="Open `docs/plan.md` and read [the plan](docs/plan.md)."
        members={members}
        selfID={lisi.id}
        onOpenWorkspaceFile={onWorkspace}
        onOpenMemoryFile={onMemory}
      />,
    );
    const relLink = screen.getByRole("link", { name: "docs/plan.md" });
    expect(relLink.getAttribute("title")).toBe("Click to open");
    expect(relLink.closest(".md-file-ref")).toBeNull();
    expect(relLink.parentElement?.querySelector("button.md-file-copy-btn")).toBeNull();
    fireEvent.click(relLink);
    expect(onWorkspace).toHaveBeenCalledWith("docs/plan.md");

    // Markdown links with custom labels reveal the target path on a second line, still without hover copy for relative paths.
    const labeledLink = screen.getByRole("link", { name: "the plan" });
    expect(labeledLink.getAttribute("title")).toBe("Click to open\ndocs/plan.md");
    expect(labeledLink.closest(".md-file-ref")).toBeNull();

    // Absolute local file links get a hover copy button that copies without opening; relative tokens resolved via dir hint stay copy-free.
    rerender(
      <MessageBody
        body="Inspect `~/Workspace/gh/abcdlsj/sumi/README.md`, `docs/plan.md`, or `/Applications/Sumi.app/Contents/MacOS/Sumi`."
        members={members}
        selfID={lisi.id}
        onOpenLocalFile={onLocal}
      />,
    );
    const absLink = screen.getByRole("link", { name: "~/Workspace/gh/abcdlsj/sumi/README.md" });
    expect(absLink.getAttribute("title")).toBe("Click to open");
    const absLinkCopyBtn = absLink.parentElement?.querySelector("button.md-file-copy-btn") as HTMLButtonElement | null;
    expect(absLinkCopyBtn).not.toBeNull();
    expect(absLinkCopyBtn?.getAttribute("title")).toBe("Copy path");
    fireEvent.click(absLinkCopyBtn!);
    expect(writeText).toHaveBeenLastCalledWith("~/Workspace/gh/abcdlsj/sumi/README.md");
    expect(onLocal).not.toHaveBeenCalled();
    expect(absLinkCopyBtn?.getAttribute("data-copied")).toBe("true");
    expect(absLinkCopyBtn?.getAttribute("title")).toBe("Copied");

    const dirHintRelLink = screen.getByRole("link", { name: "docs/plan.md" });
    expect(dirHintRelLink.closest(".md-file-ref")).toBeNull();

    // Bare relative filenames that are not clickable links (e.g. in human messages) do not get a copy button.
    render(
      <MessageBody
        body="Check `memory.md` and `docs/DESIGN.md`, or `/Applications/Sumi.app`."
        members={members}
        selfID={lisi.id}
      />,
    );
    expect(screen.getByText("memory.md").closest(".md-file-ref")).toBeNull();
    expect(screen.getByText("docs/DESIGN.md").closest(".md-file-ref")).toBeNull();
    expect(screen.getByText("/Applications/Sumi.app").closest(".md-file-ref")).not.toBeNull();

    // Non-clickable absolute paths get a hover copy button without redundant tooltip on the code element.
    const absCode = screen.getByText("/Applications/Sumi.app/Contents/MacOS/Sumi");
    expect(absCode.getAttribute("title")).toBeNull();
    const absCopyBtn = absCode.parentElement?.querySelector("button.md-file-copy-btn") as HTMLButtonElement | null;
    expect(absCopyBtn).not.toBeNull();
    fireEvent.click(absCopyBtn!);
    expect(writeText).toHaveBeenLastCalledWith("/Applications/Sumi.app/Contents/MacOS/Sumi");
    expect(absCopyBtn?.getAttribute("data-copied")).toBe("true");
  });

  it("renders unlinked quotes in place with no-fill blockquote markup across chat and documents", () => {
    const body = "First\n\n> **One**\n>\n> Two\n\nLast";
    const { container, rerender } = render(<MessageBody body={body} members={members} />);
    const quote = container.querySelector("blockquote")!;
    expect(quote).toBeTruthy();
    expect(container.querySelector(".quote-surface")).toBeNull();
    expect(quote.querySelectorAll("p")).toHaveLength(2);
    expect(quote.querySelector("strong")).toBeTruthy();
    expect(quote.previousElementSibling?.textContent).toBe("First");
    expect(quote.nextElementSibling?.textContent).toBe("Last");
    expect(quote.querySelector("button")).toBeNull();
    rerender(<MessageBody body={body} members={members} variant="document" />);
    expect(container.querySelector("blockquote")).toBeTruthy();
    expect(container.querySelector(".quote-surface")).toBeNull();
  });

  it("preserves single line breaks in chat messages by default and keeps CommonMark soft breaks in documents", () => {
    const body = "Line one\nLine two\nLine three";
    const { container: chatContainer } = render(<MessageBody body={body} members={members} selfID={lisi.id} />);
    expect(chatContainer.querySelectorAll("p br").length).toBe(2);

    const { container: docContainer } = render(
      <MessageBody body={body} members={members} selfID={lisi.id} variant="document" />,
    );
    expect(docContainer.querySelectorAll("p br").length).toBe(0);
  });
});
