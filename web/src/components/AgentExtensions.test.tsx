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
      skill_dirs: ["/Users/me/.agents/skills/refactor-go"],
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
  it("lists discovered host skills and MCP servers with independent checkboxes and saves changes", async () => {
    vi.spyOn(api, "discoverComputerExtensions").mockResolvedValue({
      skills: [
        {
          name: "refactor-go",
          description: "Refactor Go packages",
          path: "/Users/me/.agents/skills/refactor-go",
          source: "agents",
          source_dir: "~/.agents/skills",
        },
        {
          name: "ui-audit",
          description: "Audit spacing and contrast",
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
      ],
    });
    const updateSpy = vi.spyOn(api, "updateAgentExtensions").mockResolvedValue({ agent });
    const onSaved = vi.fn().mockResolvedValue(undefined);

    render(
      <ToastProvider>
        <AgentExtensionsTab spaceSlug="work" member={agent} computer={computer} canGovern onSaved={onSaved} />
      </ToastProvider>,
    );

    await screen.findByText("refactor-go");
    expect(screen.getByText("~/.agents/skills")).toBeTruthy();
    expect(screen.getByText("~/.codex/skills")).toBeTruthy();
    expect(screen.getByText("ui-audit")).toBeTruthy();
    expect(screen.getByText("vireo")).toBeTruthy();
    expect(screen.getByText(/env: VIREO_TOKEN/)).toBeTruthy();

    // Expanding description does not toggle skill selection.
    const expandBtn = screen.getByRole("button", { name: "Expand ui-audit description" });
    fireEvent.click(expandBtn);
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    // Check second skill and host MCP server.
    fireEvent.click(screen.getByText("ui-audit"));
    fireEvent.click(screen.getByText("vireo"));

    const saveBtn = await screen.findByRole("button", { name: "Save changes" });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).toHaveBeenCalledWith("work", "ag-1", {
      skill_dirs: ["/Users/me/.agents/skills/refactor-go", "/Users/me/.codex/skills/ui-audit"],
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
