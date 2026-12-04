import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Artifact, type ArtifactRevision, type BootstrapData, type Message } from "../api";
import { ArtifactDetail, ArtifactRefCard, ArtifactsView } from "./Artifacts";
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
    });

    fireEvent.click(screen.getByRole("button", { name: "Compare diff" }));
    await waitFor(() => {
      expect(screen.getByText("Comparing v1 → v2")).toBeTruthy();
      expect(screen.getByText("Line B old")).toBeTruthy();
    });
  });
});
