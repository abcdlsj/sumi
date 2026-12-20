import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Artifact, type ArtifactRevision, type BootstrapData, type Message } from "../api";
import { ArtifactDetail, ArtifactRefCard, ArtifactsView, NewArtifactModal } from "./Artifacts";
import { ToastProvider } from "./ui";

const baseBoot: BootstrapData = {
  space: {
    id: "sp1",
    slug: "studio",
    name: "Sumi Lab",
    accent: "flame",
    owner_member_id: "m1",
    event_seq: 1,
    created_at: "2026-01-01T00:00:00Z",
  },
  current_member: {
    id: "m1",
    space_id: "sp1",
    kind: "human",
    display_name: "abcdlsj",
    access_level: "owner",
    created_at: "2026-01-01T00:00:00Z",
  },
  members: [
    {
      id: "m1",
      space_id: "sp1",
      kind: "human",
      display_name: "abcdlsj",
      access_level: "owner",
      created_at: "2026-01-01T00:00:00Z",
    },
    {
      id: "m2",
      space_id: "sp1",
      kind: "agent",
      display_name: "Ink",
      access_level: "member",
      created_at: "2026-01-01T00:00:00Z",
    },
  ],
  conversations: [
    {
      id: "c1",
      space_id: "sp1",
      kind: "public",
      slug: "sumi-design",
      next_seq: 2,
      read_seq: 1,
      unread_count: 0,
      mention_count: 0,
      following: true,
    },
  ],
  inbox: [],
  tasks: [],
  artifacts: [
    {
      id: "a1",
      space_id: "sp1",
      slug: "ui-guidelines",
      title: "Sumi UI Guidelines",
      summary: "Reuse existing tokens and DetailPane.",
      channel_id: "c1",
      channel_slug: "sumi-design",
      pinned: true,
      current_version: 2,
      creator_member_id: "m2",
      creator_display_name: "Ink",
      creator_kind: "agent",
      updated_by_member_id: "m2",
      updated_by_display_name: "Ink",
      updated_by_kind: "agent",
      message_count: 3,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    },
  ],
  computers: [],
};

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Artifacts", () => {
  it("renders the New artifact dialog and creates with the typed fields", async () => {
    const created = baseBoot.artifacts![0];
    const create = vi.spyOn(api, "createArtifact").mockResolvedValue({ artifact: created } as Awaited<ReturnType<typeof api.createArtifact>>);
    const onCreated = vi.fn();
    wrap(<NewArtifactModal open onClose={vi.fn()} spaceSlug="studio" channels={[{ id: "c1", slug: "sumi-design" }]} defaultChannelID="c1" onCreated={onCreated} />);

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Plan" } });
    fireEvent.change(screen.getByLabelText(/Summary/), { target: { value: "One line" } });
    fireEvent.change(screen.getByLabelText("Markdown"), { target: { value: "# Plan" } });
    fireEvent.click(screen.getByRole("button", { name: "Create artifact" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    expect(create).toHaveBeenCalledWith("studio", { title: "Plan", summary: "One line", body_markdown: "# Plan", channel_id: "c1", pinned: false });
  });

  it("renders Pinned and Recent sections in ArtifactsView and opens detail on click", async () => {
    const list: Artifact[] = [
      ...baseBoot.artifacts!,
      {
        ...baseBoot.artifacts![0],
        id: "a2",
        slug: "rfc-1",
        title: "Artifact RFC",
        pinned: false,
        current_version: 1,
        message_count: 0,
      },
    ];
    vi.spyOn(api, "listArtifacts").mockResolvedValue({ artifacts: list });
    const onOpen = vi.fn();

    wrap(
      <ArtifactsView
        spaceSlug="studio"
        boot={baseBoot}
        filter="all"
        onFilter={vi.fn()}
        onOpenDetail={onOpen}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Sumi UI Guidelines")).toBeTruthy();
      expect(screen.getByText("Artifact RFC")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Sumi UI Guidelines"));
    expect(onOpen).toHaveBeenCalledWith({ kind: "artifact", artifactID: "a1" });
  });

  it("renders inline ArtifactRefCard with live metadata and opens artifact on click", () => {
    const msg: Message = {
      id: "msg1",
      space_id: "sp1",
      conversation_id: "c1",
      seq: 1,
      author_member_id: "m2",
      author_display_name: "Ink",
      author_kind: "agent",
      kind: "text",
      body_markdown: "Updated guidelines:",
      action_kind: "artifact_ref",
      payload_json: JSON.stringify({
        artifact_id: "a1",
        slug: "ui-guidelines",
        title: "Old title",
        summary: "Old summary",
        version: 1,
      }),
      created_at: "2026-01-02T00:00:00Z",
    };
    const onOpen = vi.fn();
    wrap(<ArtifactRefCard message={msg} boot={baseBoot} onOpenArtifact={onOpen} />);

    // Live metadata from boot.artifacts overrides stale payload snapshot.
    expect(screen.getByText("Sumi UI Guidelines")).toBeTruthy();
    expect(screen.getByText("v2")).toBeTruthy();
    expect(screen.getByText(/3 comments/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith("a1");
  });

  it("toggles Diff view between v1 and v2 in ArtifactDetail", async () => {
    const fullArt: Artifact = {
      ...baseBoot.artifacts![0],
      body_markdown: "Line A\nLine B updated",
    };
    const revs: ArtifactRevision[] = [
      {
        id: "r2",
        artifact_id: "a1",
        version: 2,
        title: "Sumi UI Guidelines",
        summary: "Reuse existing tokens.",
        body_markdown: "Line A\nLine B updated",
        author_member_id: "m2",
        author_display_name: "Ink",
        author_kind: "agent",
        created_at: "2026-01-02T00:00:00Z",
      },
      {
        id: "r1",
        artifact_id: "a1",
        version: 1,
        title: "Sumi UI Guidelines",
        summary: "Initial",
        body_markdown: "Line A\nLine B old",
        author_member_id: "m2",
        author_display_name: "Ink",
        author_kind: "agent",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
    vi.spyOn(api, "getArtifact").mockResolvedValue({ artifact: fullArt });
    vi.spyOn(api, "listArtifactRevisions").mockResolvedValue({ revisions: revs });

    wrap(
      <ArtifactDetail
        spaceSlug="studio"
        artifactID="a1"
        boot={baseBoot}
        mode="pane"
        onClose={vi.fn()}
        onExpand={vi.fn()}
        onSelectTarget={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Line B updated/)).toBeTruthy();
      expect((screen.getByRole("button", { name: "Compare diff" }) as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(screen.getByRole("button", { name: "Compare diff" }));
    await waitFor(() => {
      expect(screen.getByText("Comparing v1 → v2")).toBeTruthy();
      expect(screen.getByText("Line B old")).toBeTruthy();
    });
  });

  it("highlights open inline annotations in the body, filters them, and toggles Resolve", async () => {
    const fullArt: Artifact = {
      ...baseBoot.artifacts![0],
      conversation_id: "ac1",
      body_markdown: "Opening line. Keep prose crisp and natural. Closing line.",
    };
    const annMsg: Message = {
      id: "ann1",
      space_id: "sp1",
      conversation_id: "ac1",
      seq: 1,
      author_member_id: "m1",
      author_display_name: "abcdlsj",
      author_kind: "human",
      kind: "text",
      body_markdown: "@Ink tighten this sentence",
      action_kind: "artifact_annotation",
      payload_json: JSON.stringify({
        quote: "Keep prose crisp and natural.",
        prefix: "Opening line. ",
        suffix: " Closing line.",
        version: 2,
        resolved: false,
      }),
      created_at: "2026-01-02T00:00:00Z",
    };
    const outdatedMsg: Message = {
      id: "ann2",
      space_id: "sp1",
      conversation_id: "ac1",
      seq: 2,
      author_member_id: "m1",
      author_display_name: "abcdlsj",
      author_kind: "human",
      kind: "text",
      body_markdown: "Old wording was removed",
      action_kind: "artifact_annotation",
      payload_json: JSON.stringify({
        quote: "Removed passage that no longer exists",
        version: 1,
        resolved: false,
      }),
      created_at: "2026-01-02T00:01:00Z",
    };

    vi.spyOn(api, "getArtifact").mockResolvedValue({ artifact: fullArt });
    vi.spyOn(api, "listArtifactRevisions").mockResolvedValue({ revisions: [] });
    vi.spyOn(api, "listMessages").mockResolvedValue({
      messages: [annMsg, outdatedMsg],
      read_seq: 0,
      following: true,
      has_more: false,
    });
    vi.spyOn(api, "markRead").mockResolvedValue({ ok: true });
    const resolveSpy = vi.spyOn(api, "resolveArtifactAnnotation").mockResolvedValue({
      message: {
        ...annMsg,
        payload_json: JSON.stringify({
          quote: "Keep prose crisp and natural.",
          version: 2,
          resolved: true,
          resolved_by_name: "abcdlsj",
        }),
      },
    });

    const { container } = wrap(
      <ArtifactDetail
        spaceSlug="studio"
        artifactID="a1"
        boot={baseBoot}
        mode="expanded"
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onSelectTarget={vi.fn()}
      />,
    );

    await waitFor(() => {
      const mark = container.querySelector('mark[data-artifact-annotation="ann1"]');
      expect(mark?.textContent).toBe("Keep prose crisp and natural.");
      expect(screen.getByText("Outdated")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open 2" })).toBeTruthy();
    });

    const resolveButtons = screen.getAllByRole("button", { name: "Resolve" });
    fireEvent.click(resolveButtons[0]);
    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith("studio", "a1", "ann1", true);
    });
  });

  it("lists trashed artifacts in Trash tab and supports restore and permanent delete", async () => {
    const trashedArt: Artifact = {
      id: "a-trash",
      space_id: "sp1",
      slug: "old-draft",
      title: "Old Agent Draft",
      summary: "Deleted by agent",
      pinned: false,
      current_version: 2,
      body_markdown: "Preserved content in trash.",
      creator_member_id: "m2",
      creator_display_name: "Ink",
      creator_kind: "agent",
      updated_by_member_id: "m2",
      updated_by_display_name: "Ink",
      updated_by_kind: "agent",
      deleted_at: "2026-01-03T00:00:00Z",
      deleted_by_member_id: "m2",
      deleted_by_display_name: "Ink",
      deleted_by_kind: "agent",
      message_count: 0,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    };

    const listSpy = vi.spyOn(api, "listArtifacts").mockResolvedValue({ artifacts: [trashedArt] });
    wrap(
      <ArtifactsView
        spaceSlug="studio"
        boot={baseBoot}
        filter="trash"
        onFilter={vi.fn()}
        onOpenDetail={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Old Agent Draft")).toBeTruthy();
      expect(screen.getByText("Deleted")).toBeTruthy();
    });
    expect(listSpy).toHaveBeenCalledWith("studio", { pinned: undefined, deleted: true, channel_id: undefined });

    vi.spyOn(api, "getArtifact").mockResolvedValue({ artifact: trashedArt });
    vi.spyOn(api, "listArtifactRevisions").mockResolvedValue({ revisions: [] });
    const restoreSpy = vi.spyOn(api, "restoreArtifact").mockResolvedValue({
      artifact: { ...trashedArt, deleted_at: undefined, deleted_by_member_id: undefined },
    });
    const permDelSpy = vi.spyOn(api, "deleteArtifact").mockResolvedValue({ ok: true, permanent: true });
    const onClose = vi.fn();

    wrap(
      <ArtifactDetail
        spaceSlug="studio"
        artifactID="a-trash"
        boot={baseBoot}
        mode="pane"
        onClose={onClose}
        onSelectTarget={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/In Trash · Deleted by Ink/)).toBeTruthy();
      expect(screen.queryByPlaceholderText(/Comment on this artifact/)).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => {
      expect(restoreSpy).toHaveBeenCalledWith("studio", "a-trash");
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => {
      expect(screen.getByText(/This action cannot be undone/)).toBeTruthy();
    });
    const deleteButtons = screen.getAllByRole("button", { name: "Delete permanently" });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);
    await waitFor(() => {
      expect(permDelSpy).toHaveBeenCalledWith("studio", "a-trash", { permanent: true });
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("compares arbitrary artifact revisions with collapsible context and split layout", async () => {
    const rev1Body = [
      "Line 1",
      "Line 2",
      "Line 3",
      "Line 4",
      "Line 5",
      "Line 6",
      "Line 7",
      "Line 8",
      "Line 9",
      "Original tail",
    ].join("\n");
    const rev2Body = rev1Body.replace("Original tail", "Middle tail");
    const rev3Body = rev1Body.replace("Original tail", "Final tail");

    vi.spyOn(api, "getArtifact").mockResolvedValue({
      artifact: {
        id: "a1",
        space_id: "s1",
        slug: "sumi-ui-guidelines",
        title: "Sumi UI Guidelines",
        summary: "Design principles",
        current_version: 3,
        pinned: true,
        message_count: 0,
        conversation_id: "c-art-1",
        creator_member_id: "m1",
        updated_by_member_id: "m1",
        created_at: "2026-12-14T10:00:00Z",
        updated_at: "2026-12-14T12:00:00Z",
        body_markdown: rev3Body,
      },
    });
    vi.spyOn(api, "listArtifactRevisions").mockResolvedValue({
      revisions: [
        { id: "r3", artifact_id: "a1", version: 3, title: "Sumi UI Guidelines", summary: "Final", body_markdown: rev3Body, author_member_id: "m1", created_at: "2026-12-14T12:00:00Z" },
        { id: "r2", artifact_id: "a1", version: 2, title: "Sumi UI Guidelines", summary: "Mid", body_markdown: rev2Body, author_member_id: "m1", created_at: "2026-12-14T11:00:00Z" },
        { id: "r1", artifact_id: "a1", version: 1, title: "Sumi UI Guidelines", summary: "Init", body_markdown: rev1Body, author_member_id: "m1", created_at: "2026-12-14T10:00:00Z" },
      ],
    });
    vi.spyOn(api, "listMessages").mockResolvedValue({ messages: [], read_seq: 0, following: false, has_more: false });

    wrap(
      <ArtifactDetail
        spaceSlug="studio"
        artifactID="a1"
        boot={baseBoot}
        mode="expanded"
        onClose={vi.fn()}
        onSelectTarget={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Final tail/)).toBeTruthy();
      expect((screen.getByRole("button", { name: "Diff" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));

    // Defaults to v2 -> v3 and collapses leading unchanged lines.
    await waitFor(() => {
      expect(screen.getByText(/Show \d+ unchanged lines/)).toBeTruthy();
      expect(screen.getByText("Middle tail")).toBeTruthy();
      expect(screen.getByText("Final tail")).toBeTruthy();
    });

    // Switch base version to v1 -> v3.
    const baseSelect = screen.getByLabelText("Base version") as HTMLSelectElement;
    fireEvent.change(baseSelect, { target: { value: "1" } });
    await waitFor(() => {
      expect(screen.getByText("Original tail")).toBeTruthy();
      expect(screen.getByText("Final tail")).toBeTruthy();
    });

    // Expand collapsed unchanged lines.
    fireEvent.click(screen.getByText(/Show \d+ unchanged lines/));
    expect(screen.getByText("Line 1")).toBeTruthy();

    // Toggle Split layout.
    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    expect(screen.getByRole("button", { name: "Unified" })).toBeTruthy();
  });
});
