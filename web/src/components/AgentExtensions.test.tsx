import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Computer, type Member } from "../api";
import { AgentExtensionsTab } from "./AgentExtensions";
import { ToastProvider } from "./ui";

const computer: Computer = {
  id: "comp-1",
  name: "MacBook",
  hostname: "mbp.local",
  os: "macos",
  connection_status: "online",
  acp_providers: ["claude", "codex"],
  created_at: "2026-12-07T00:00:00Z",
};

const agent: Member = {
  id: "ag-1",
  space_id: "sp-1",
  kind: "agent",
  display_name: "Ink",
  access_level: "member",
  created_at: "2026-12-07T00:00:00Z",
  agent: {
    computer_id: "comp-1",
    role_text: "Engineer",
    driver_kind: "acp",
    driver_config: {
      provider: "claude",
      skill_dirs: ["/Users/me/.claude/skills/refactor-go"],
      mcp_servers: [],
    },
    runtime_state: "idle",
  },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentExtensionsTab", () => {
  it("filters host skills and MCP by driver, aggregates marketplace packages, and saves changes", async () => {
    vi.spyOn(api, "discoverComputerExtensions").mockResolvedValue({
      skills: [
        {
          name: "refactor-go",
          description: "Refactor Go packages",
          path: "/Users/me/.claude/skills/refactor-go",
          source: "claude",
          source_dir: "~/.claude/skills",
        },
        {
          name: "deploy",
          description: "Deploy service safely",
          path: "/Users/me/.claude/plugins/cache/my-market/ops-kit/1.0.0/skills/deploy",
          source: "claude",
          source_dir: "~/.claude/plugins/cache/my-market/ops-kit/1.0.0/skills",
          group: "ops-kit@my-market",
        },
        {
          name: "rollback",
          description: "Rollback service release",
          path: "/Users/me/.claude/plugins/cache/my-market/ops-kit/1.0.0/skills/rollback",
          source: "claude",
          source_dir: "~/.claude/plugins/cache/my-market/ops-kit/1.0.0/skills",
          group: "ops-kit@my-market",
        },
        {
          name: "ui-audit",
          description: "Codex-only skill that should be hidden for claude",
          path: "/Users/me/.codex/skills/ui-audit",
          source: "codex",
          source_dir: "~/.codex/skills",
        },
      ],
      mcp_servers: [
        {
          id: "claude:vireo",
          name: "vireo",
          source: "claude",
          transport: "stdio",
          command: "vireo",
          args: ["mcp"],
          env_keys: ["VIREO_TOKEN"],
        },
        {
          id: "codex:codex-only",
          name: "codex-only",
          source: "codex",
          transport: "stdio",
          command: "codex-mcp",
        },
      ],
    });
    const updateSpy = vi.spyOn(api, "updateAgentExtensions").mockResolvedValue({ agent });
    const onSaved = vi.fn().mockResolvedValue(undefined);

    render(
      <ToastProvider>
        <AgentExtensionsTab spaceSlug="work" member={agent} computer={computer} canGovern onSaved={onSaved} />
      </ToastProvider>,
    );

    // Claude dir group is expanded by default; codex skill & MCP are filtered out.
    await screen.findByText("refactor-go");
    expect(screen.getByText("~/.claude/skills")).toBeTruthy();
    expect(screen.getByText("ops-kit")).toBeTruthy();
    expect(screen.getByText("@my-market")).toBeTruthy();
    expect(screen.queryByText("ui-audit")).toBeNull();
    expect(screen.queryByText("codex-only")).toBeNull();
    expect(screen.getByText("vireo")).toBeTruthy();
    expect(screen.getByText(/env: VIREO_TOKEN/)).toBeTruthy();

    // Marketplace package group starts collapsed; expanding reveals its skills.
    expect(screen.queryByText("deploy")).toBeNull();
    fireEvent.click(screen.getByText("ops-kit"));
    expect(screen.getByText("deploy")).toBeTruthy();
    expect(screen.getByText("rollback")).toBeTruthy();

    // Expanding description does not toggle skill selection.
    const expandBtn = screen.getByRole("button", { name: "Expand deploy description" });
    fireEvent.click(expandBtn);
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    // One-click group checkbox selects every skill in the marketplace package.
    fireEvent.click(screen.getByLabelText("Select all skills in ops-kit@my-market"));
    fireEvent.click(screen.getByText("vireo"));

    const saveBtn = await screen.findByRole("button", { name: "Save changes" });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).toHaveBeenCalledWith("work", "ag-1", {
      skill_dirs: [
        "/Users/me/.claude/skills/refactor-go",
        "/Users/me/.claude/plugins/cache/my-market/ops-kit/1.0.0/skills/deploy",
        "/Users/me/.claude/plugins/cache/my-market/ops-kit/1.0.0/skills/rollback",
      ],
      mcp_servers: [
        {
          name: "vireo",
          host_source: "claude",
          transport: "stdio",
          command: "vireo",
          args: ["mcp"],
          cwd: undefined,
          url: undefined,
          enabled: true,
        },
      ],
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
