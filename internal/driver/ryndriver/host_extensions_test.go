package ryndriver

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestDiscoverHostExtensionsAndHydration(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("PI_CODING_AGENT_DIR", "")

	// 1. Skills:
	// - one canonical skill in ~/.agents/skills, symlinked into ~/.claude/skills (deduped by realpath)
	// - one skill copied (not symlinked) into both ~/.claude/skills and ~/.codex/skills (deduped by name, claude wins)
	// - one distinct skill in ~/.codex/skills
	agentSkill := filepath.Join(home, ".agents", "skills", "refactor-go")
	if err := os.MkdirAll(agentSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentSkill, "SKILL.md"), []byte("---\nname: refactor-go\ndescription: Refactor Go packages cleanly\n---\n# body\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	claudeSkillsDir := filepath.Join(home, ".claude", "skills")
	if err := os.MkdirAll(claudeSkillsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(agentSkill, filepath.Join(claudeSkillsDir, "refactor-go")); err != nil {
		t.Fatal(err)
	}
	claudeCopied := filepath.Join(claudeSkillsDir, "aicoding")
	if err := os.MkdirAll(claudeCopied, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeCopied, "SKILL.md"), []byte("---\nname: aicoding\ndescription: Coding helper from claude\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	codexCopied := filepath.Join(home, ".codex", "skills", "aicoding")
	if err := os.MkdirAll(codexCopied, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexCopied, "SKILL.md"), []byte("---\nname: AICoding\ndescription: Duplicate copy in codex\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	codexSkill := filepath.Join(home, ".codex", "skills", "ui-audit")
	if err := os.MkdirAll(codexSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexSkill, "SKILL.md"), []byte("---\nname: ui-audit\ndescription: Audit UI spacing\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Claude JSON MCP config with secret env.
	claudeJSON := `{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_TOKEN": "ghp_super_secret"
      }
    },
    "skipped": {
      "command": "noop",
      "disabled": true
    }
  }
}`
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(claudeJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	// 3. Codex TOML MCP config with both stdio + env table and HTTP + http_headers.
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexTOML := `
model = "gpt-5"

[mcp_servers.vireo]
command = "vireo"
args = ["mcp", "--stdio"]
env = { API_KEY = "codex-secret-key" }

[mcp_servers.remote]
url = "https://mcp.example.com/sse"

[mcp_servers.remote.http_headers]
Authorization = "Bearer top-secret"

[mcp_servers.disabled_srv]
command = "nope"
enabled = false
`
	if err := os.WriteFile(filepath.Join(codexDir, "config.toml"), []byte(codexTOML), 0o644); err != nil {
		t.Fatal(err)
	}

	cat := discoverHostExtensionsFromHome(home)

	// Verify skills deduped by both symlink realpath and name (3 unique skills, not 5).
	if len(cat.Skills) != 3 {
		t.Fatalf("expected 3 skills, got %d: %+v", len(cat.Skills), cat.Skills)
	}
	if cat.Skills[0].Name != "refactor-go" || cat.Skills[0].Source != "agents" || cat.Skills[0].SourceDir != "~/.agents/skills" {
		t.Fatalf("unexpected first skill: %+v", cat.Skills[0])
	}
	if cat.Skills[1].Name != "aicoding" || cat.Skills[1].Source != "claude" || cat.Skills[1].SourceDir != "~/.claude/skills" {
		t.Fatalf("unexpected second skill: %+v", cat.Skills[1])
	}
	if cat.Skills[2].Name != "ui-audit" || cat.Skills[2].Source != "codex" || cat.Skills[2].SourceDir != "~/.codex/skills" {
		t.Fatalf("unexpected third skill: %+v", cat.Skills[2])
	}

	// Verify MCP servers discovered & redacted (3 active, disabled ones omitted).
	if len(cat.MCPServers) != 3 {
		t.Fatalf("expected 3 MCP servers, got %d: %+v", len(cat.MCPServers), cat.MCPServers)
	}
	byID := map[string]domain.HostMCPItem{}
	for _, m := range cat.MCPServers {
		byID[m.ID] = m
	}
	gh, ok := byID["claude:github"]
	if !ok || gh.Transport != "stdio" || gh.Command != "npx" || !reflect.DeepEqual(gh.EnvKeys, []string{"GITHUB_TOKEN"}) {
		t.Fatalf("unexpected claude:github item: %+v", gh)
	}
	vr, ok := byID["codex:vireo"]
	if !ok || vr.Transport != "stdio" || vr.Command != "vireo" || !reflect.DeepEqual(vr.Args, []string{"mcp", "--stdio"}) || !reflect.DeepEqual(vr.EnvKeys, []string{"API_KEY"}) {
		t.Fatalf("unexpected codex:vireo item: %+v", vr)
	}
	rm, ok := byID["codex:remote"]
	if !ok || rm.Transport != "http" || rm.URL != "https://mcp.example.com/sse" || !reflect.DeepEqual(rm.HeaderKeys, []string{"Authorization"}) {
		t.Fatalf("unexpected codex:remote item: %+v", rm)
	}

	// Verify ToRynMCPServers hydrates secrets locally when HostSource is set.
	resolved := ToRynMCPServers([]domain.MCPServerConfig{
		{Name: "github", HostSource: "claude"},
		{Name: "remote", HostSource: "codex"},
	})
	if len(resolved) != 2 {
		t.Fatalf("expected 2 resolved servers, got %d", len(resolved))
	}
	if resolved[0].Command != "npx" || resolved[0].Env["GITHUB_TOKEN"] != "ghp_super_secret" {
		t.Fatalf("expected hydrated claude:github, got %+v", resolved[0])
	}
	if resolved[1].URL != "https://mcp.example.com/sse" || resolved[1].Headers["Authorization"] != "Bearer top-secret" {
		t.Fatalf("expected hydrated codex:remote, got %+v", resolved[1])
	}
}
