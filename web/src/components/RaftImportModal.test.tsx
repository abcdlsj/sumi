import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type BootstrapData, type Computer, type Member } from "../api";
import { RaftImportModal } from "./RaftImportModal";
import { ToastProvider } from "./ui";

const owner: Member = {
  id: "m-owner",
  space_id: "s-1",
  kind: "human",
  display_name: "Lisi",
  access_level: "owner",
  created_at: "2026-11-19T10:00:00Z",
};

const comp: Computer = {
  id: "comp-1",
  name: "MacBox",
  hostname: "mac.local",
  os: "macos",
  connection_status: "online",
  acp_providers: ["claude", "codex"],
  owner_member_id: owner.id,
  created_at: "2026-11-19T10:00:00Z",
};

const boot: BootstrapData = {
  space: {
    id: "s-1",
    slug: "studio",
    name: "Studio",
    accent: "flame",
    owner_member_id: owner.id,
    event_seq: 1,
    created_at: "2026-11-19T10:00:00Z",
  },
  current_member: owner,
  members: [owner],
  conversations: [],
  inbox: [],
  tasks: [],
  computers: [comp],
};

describe("RaftImportModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("scans Raft sources, previews channels and local agents, and executes import", async () => {
    const previewSpy = vi.spyOn(api, "previewRaftImport").mockResolvedValue({
      raft_home: "/Users/test/.raft",
      channels: [
        { source_id: "c1", source_name: "Engineering Ops", slug: "engineering-ops", kind: "public", already_exists: false },
        { source_id: "c2", source_name: "general", slug: "general", kind: "public", already_exists: true },
      ],
      agents: [
        {
          source_id: "agent-uuid-1",
          source_dir: "agent-uuid-1",
          display_name: "Craft",
          role_text: "Core engineer",
          has_local_files: true,
          has_memory_md: true,
          memory_bytes: 2048,
          notes_count: 3,
          workspace_file_count: 5,
          already_exists: false,
        },
      ],
    });
    const execSpy = vi.spyOn(api, "executeRaftImport").mockResolvedValue({
      channels_created: 1,
      channels_skipped: 0,
      channels_failed: 0,
      agents_created: 1,
      agents_skipped: 0,
      agents_failed: 0,
      items: [
        { kind: "channel", name: "#engineering-ops", status: "created", id: "conv-1" },
        { kind: "agent", name: "Craft", status: "created", id: "m-craft", memory_copied: true, notes_copied: 3, workspace_files_copied: 5 },
      ],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <RaftImportModal open boot={boot} onClose={vi.fn()} />
        </ToastProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Scan & preview/i }));

    await waitFor(() => {
      expect(previewSpy).toHaveBeenCalledWith("studio", {
        computerID: "comp-1",
        raftHome: undefined,
        exportZip: null,
      });
    });

    expect(await screen.findByText("engineering-ops")).toBeTruthy();
    expect(screen.getByDisplayValue("Craft")).toBeTruthy();
    expect(screen.getByText(/MEMORY\.md \(2\.0 KB\) · 3 notes · 5 files/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Import selected" }));

    await waitFor(() => {
      expect(execSpy).toHaveBeenCalledWith("studio", {
        computer_id: "comp-1",
        raft_home: "/Users/test/.raft",
        channels: [{ slug: "engineering-ops", kind: "public" }],
        agents: [
          {
            source_dir: "agent-uuid-1",
            display_name: "Craft",
            role_text: "Core engineer",
            driver_kind: "acp",
            driver_config: { provider: "claude", model: undefined },
            migrate_files: true,
          },
        ],
      });
    });

    expect(await screen.findByText(/Created 1 channel and 1 agent/)).toBeTruthy();
    expect(screen.getByText(/MEMORY\.md copied · 3 notes · 5 files/)).toBeTruthy();
  });
});
