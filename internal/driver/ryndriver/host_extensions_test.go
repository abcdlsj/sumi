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
	t.Setenv("GEMINI_DIR", "")

	// 1. Skills:
	// - one canonical skill in ~/.agents/skills, symlinked into ~/.claude/skills (preserved per driver)
	// - one skill copied into both ~/.claude/skills and ~/.codex/skills (kept once per driver)
	// - one Claude marketplace plugin in ~/.claude/plugins/installed_plugins.json (grouped by plugin@marketplace,
	//   with a duplicate skill name inside the plugin deduped within claude)
	// - one distinct skill and one marketplace-synced skill in ~/.codex/skills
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

	pluginInstallPath := filepath.Join(home, ".claude", "plugins", "cache", "my-market", "ops-kit", "1.0.0")
	pluginSkill := filepath.Join(pluginInstallPath, "skills", "deploy")
	if err := os.MkdirAll(pluginSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginSkill, "SKILL.md"), []byte("---\nname: deploy\ndescription: Deploy service\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pluginDupSkill := filepath.Join(pluginInstallPath, "skills", "aicoding")
	if err := os.MkdirAll(pluginDupSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDupSkill, "SKILL.md"), []byte("---\nname: aicoding\ndescription: Duplicate inside plugin\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	installedPlugins := `{"version":2,"plugins":{"ops-kit@my-market":[{"scope":"user","installPath":"` + filepath.ToSlash(pluginInstallPath) + `"}]}}`
	if err := os.WriteFile(filepath.Join(home, ".claude", "plugins", "installed_plugins.json"), []byte(installedPlugins), 0o644); err != nil {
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
	codexPluginSkill := filepath.Join(home, ".codex", "skills", "ops-kit@my-market:deploy")
	if err := os.MkdirAll(codexPluginSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexPluginSkill, "SKILL.md"), []byte("---\nname: deploy\ndescription: Deploy from codex sync\n---\n"), 0o644); err != nil {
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

	// Verify skills are deduped per driver and grouped by marketplace plugin when applicable.
	// Expected:
	// - agents: refactor-go
	// - claude: aicoding, refactor-go, deploy (group=ops-kit@my-market; plugin duplicate aicoding skipped)
	// - codex:  AICoding, deploy (group=ops-kit@my-market), ui-audit
	if len(cat.Skills) != 7 {
		t.Fatalf("expected 7 skills across drivers, got %d: %+v", len(cat.Skills), cat.Skills)
	}
	type skillKey struct {
		source string
		name   string
	}
	bySkill := map[skillKey]domain.HostSkillItem{}
	for _, sk := range cat.Skills {
		bySkill[skillKey{sk.Source, sk.Name}] = sk
	}
	if sk, ok := bySkill[skillKey{"claude", "deploy"}]; !ok || sk.Group != "ops-kit@my-market" {
		t.Fatalf("expected claude plugin skill deploy in ops-kit@my-market, got %+v", sk)
	}
	if sk, ok := bySkill[skillKey{"claude", "refactor-go"}]; !ok || sk.SourceDir != "~/.claude/skills" {
		t.Fatalf("expected claude symlinked skill refactor-go, got %+v", sk)
	}
	if sk, ok := bySkill[skillKey{"codex", "deploy"}]; !ok || sk.Group != "ops-kit@my-market" || sk.SourceDir != "~/.codex/skills" {
		t.Fatalf("expected codex marketplace skill deploy in ops-kit@my-market, got %+v", sk)
	}
	if _, ok := bySkill[skillKey{"codex", "AICoding"}]; !ok {
		t.Fatalf("expected codex to retain its own AICoding skill, got %+v", cat.Skills)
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

// The agy CLI keeps skills in ~/.gemini/config/skills (mirrored in ~/.gemini/antigravity-cli/skills)
// and MCP servers in ~/.gemini/config/mcp_config.json. Installers like cua-driver write there.
func TestDiscoverHostExtensionsAgyCurrentLayout(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("GEMINI_DIR", "")

	real := filepath.Join(home, ".cua-driver", "skills", "cua-driver")
	if err := os.MkdirAll(real, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, "SKILL.md"), []byte("---\nname: cua-driver\ndescription: Drive macOS apps\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{
		filepath.Join(home, ".gemini", "config", "skills"),
		filepath.Join(home, ".gemini", "antigravity-cli", "skills"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(real, filepath.Join(dir, "cua-driver")); err != nil {
			t.Fatal(err)
		}
	}
	mcp := `{"mcpServers":{"cua-driver":{"command":"/usr/local/bin/cua-driver","args":["mcp"]}}}`
	if err := os.WriteFile(filepath.Join(home, ".gemini", "config", "mcp_config.json"), []byte(mcp), 0o644); err != nil {
		t.Fatal(err)
	}

	cat := discoverHostExtensionsFromHome(home)

	if len(cat.Skills) != 1 || cat.Skills[0].Source != "agy" || cat.Skills[0].Name != "cua-driver" ||
		cat.Skills[0].SourceDir != "~/.gemini/config/skills" {
		t.Fatalf("expected one agy cua-driver skill from ~/.gemini/config/skills, got %+v", cat.Skills)
	}
	if len(cat.MCPServers) != 1 || cat.MCPServers[0].Source != "agy" || cat.MCPServers[0].Name != "cua-driver" ||
		cat.MCPServers[0].Command != "/usr/local/bin/cua-driver" {
		t.Fatalf("expected agy cua-driver MCP from ~/.gemini/config/mcp_config.json, got %+v", cat.MCPServers)
	}
}
