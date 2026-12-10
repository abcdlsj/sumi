package domain

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestNormalizeDriverConfig(t *testing.T) {
	cases := []struct {
		name    string
		kind    DriverKind
		in      DriverConfig
		wantErr string
		want    DriverConfig
	}{
		{"builtin ok keeps only builtin fields", DriverBuiltin,
			DriverConfig{BaseURL: " https://api.example.com/v1 ", Model: "gpt", APIKey: "sk", Provider: "pi"}, "",
			DriverConfig{BaseURL: "https://api.example.com/v1", Model: "gpt", APIKey: "sk"}},
		{"builtin keyless local gateway", DriverBuiltin,
			DriverConfig{BaseURL: "http://127.0.0.1:11434/v1", Model: "llama"}, "",
			DriverConfig{BaseURL: "http://127.0.0.1:11434/v1", Model: "llama"}},
		{"builtin missing base_url", DriverBuiltin, DriverConfig{Model: "m"}, "driver_config.base_url", DriverConfig{}},
		{"builtin non-http base_url", DriverBuiltin, DriverConfig{BaseURL: "ftp://x", Model: "m"}, "driver_config.base_url", DriverConfig{}},
		{"builtin hostless base_url", DriverBuiltin, DriverConfig{BaseURL: "http://", Model: "m"}, "driver_config.base_url", DriverConfig{}},
		{"builtin missing model", DriverBuiltin, DriverConfig{BaseURL: "http://x"}, "driver_config.model", DriverConfig{}},
		{"acp provider", DriverACP, DriverConfig{Provider: "pi", APIKey: "leak", BaseURL: "http://x"}, "",
			DriverConfig{Provider: "pi"}},
		{"acp command only", DriverACP, DriverConfig{Command: []string{"my-acp", "--stdio"}}, "",
			DriverConfig{Command: []string{"my-acp", "--stdio"}}},
		{"acp unknown provider", DriverACP, DriverConfig{Provider: "gemini"}, "driver_config.provider", DriverConfig{}},
		{"acp empty", DriverACP, DriverConfig{}, "driver_config.provider", DriverConfig{}},
		{"acp blank argv", DriverACP, DriverConfig{Command: []string{"x", " "}}, "driver_config.command", DriverConfig{}},
		{"acp pi provider override", DriverACP,
			DriverConfig{Provider: "pi", PiProvider: " custom-pi ", PiModel: " model-fast ", PiPackages: []string{" npm:custom-provider "}}, "",
			DriverConfig{Provider: "pi", PiProvider: "custom-pi", PiModel: "model-fast", PiPackages: []string{"npm:custom-provider"}}},
		{"acp pi override needs pi provider", DriverACP,
			DriverConfig{Provider: "claude", PiProvider: "custom-pi"}, "require provider pi", DriverConfig{}},
		{"acp pi override needs provider", DriverACP,
			DriverConfig{Command: []string{"my-acp"}, PiModel: "m"}, "require provider pi", DriverConfig{}},
		{"acp pi provider charset", DriverACP,
			DriverConfig{Provider: "pi", PiProvider: "bad name"}, "driver_config.pi_provider", DriverConfig{}},
		{"acp pi model whitespace", DriverACP,
			DriverConfig{Provider: "pi", PiModel: "two words"}, "driver_config.pi_model", DriverConfig{}},
		{"acp pi package spec", DriverACP,
			DriverConfig{Provider: "pi", PiPackages: []string{"some-plugin"}}, "driver_config.pi_packages", DriverConfig{}},
		{"acp agy overrides", DriverACP,
			DriverConfig{Provider: "agy", AgyModel: " gemini-4-hydrogen ", AgyEffort: " LOW ", ContextWindow: 200_000}, "",
			DriverConfig{Provider: "agy", AgyModel: "gemini-4-hydrogen", AgyEffort: "low", ContextWindow: 200_000}},
		{"acp agy override needs agy provider", DriverACP,
			DriverConfig{Provider: "codex", AgyModel: "gemini-4-neon"}, "require provider agy", DriverConfig{}},
		{"acp agy model whitespace", DriverACP,
			DriverConfig{Provider: "agy", AgyModel: "gemini 4"}, "driver_config.agy_model", DriverConfig{}},
		{"acp agy invalid effort", DriverACP,
			DriverConfig{Provider: "agy", AgyEffort: "ultra"}, "driver_config.agy_effort", DriverConfig{}},
		{"acp codex overrides", DriverACP,
			DriverConfig{Provider: "codex", CodexModel: " gpt-5.4 ", CodexEffort: " HIGH ", ContextWindow: 272_000}, "",
			DriverConfig{Provider: "codex", CodexModel: "gpt-5.4", CodexEffort: "high", ContextWindow: 272_000}},
		{"acp codex override needs codex provider", DriverACP,
			DriverConfig{Provider: "agy", CodexModel: "gpt-5.4"}, "require provider codex", DriverConfig{}},
		{"acp codex model whitespace", DriverACP,
			DriverConfig{Provider: "codex", CodexModel: "gpt 5"}, "driver_config.codex_model", DriverConfig{}},
		{"acp codex invalid effort", DriverACP,
			DriverConfig{Provider: "codex", CodexEffort: "ultra"}, "driver_config.codex_effort", DriverConfig{}},
		{"acp claude overrides", DriverACP,
			DriverConfig{Provider: "claude", ClaudeModel: " sonnet ", ClaudeEffort: " HIGH ", ContextWindow: 200_000}, "",
			DriverConfig{Provider: "claude", ClaudeModel: "sonnet", ClaudeEffort: "high", ContextWindow: 200_000}},
		{"acp claude override needs claude provider", DriverACP,
			DriverConfig{Provider: "codex", ClaudeModel: "sonnet"}, "require provider claude", DriverConfig{}},
		{"acp claude model whitespace", DriverACP,
			DriverConfig{Provider: "claude", ClaudeModel: "claude opus"}, "driver_config.claude_model", DriverConfig{}},
		{"acp claude invalid effort", DriverACP,
			DriverConfig{Provider: "claude", ClaudeEffort: "ultra"}, "driver_config.claude_effort", DriverConfig{}},
		{"acp context window per provider", DriverACP,
			DriverConfig{Provider: "codex", ContextWindow: 272_000}, "",
			DriverConfig{Provider: "codex", ContextWindow: 272_000}},
		{"acp claude context window range", DriverACP,
			DriverConfig{Provider: "claude", ContextWindow: 100_000}, "between 134000 and 1000000", DriverConfig{}},
		{"acp pi context window too small", DriverACP,
			DriverConfig{Provider: "pi", ContextWindow: 1_000}, "driver_config.context_window", DriverConfig{}},
		{"acp context window needs provider", DriverACP,
			DriverConfig{Command: []string{"my-acp"}, ContextWindow: 200_000}, "requires provider", DriverConfig{}},
		{"unknown kind", DriverKind("mcp"), DriverConfig{}, "driver_kind", DriverConfig{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NormalizeDriverConfig(tc.kind, tc.in)
			if tc.wantErr != "" {
				var de *Error
				if !errors.As(err, &de) || de.Code != CodeInvalidArgument || !strings.Contains(de.Message, tc.wantErr) {
					t.Fatalf("want invalid_argument naming %q, got %v", tc.wantErr, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			a, _ := json.Marshal(got)
			b, _ := json.Marshal(tc.want)
			if string(a) != string(b) {
				t.Fatalf("got %s want %s", a, b)
			}
		})
	}
}

func TestDriverConfigRedactShapes(t *testing.T) {
	raw, _ := json.Marshal(DriverConfig{BaseURL: "http://x", Model: "m", APIKey: "sk-secret"}.Redact(DriverBuiltin))
	if string(raw) != `{"base_url":"http://x","model":"m","api_key_set":true}` {
		t.Fatalf("builtin view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{BaseURL: "http://x", Model: "m"}.Redact(DriverBuiltin))
	if string(raw) != `{"base_url":"http://x","model":"m","api_key_set":false}` {
		t.Fatalf("keyless builtin view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{Provider: "pi", APIKey: "sk-secret"}.Redact(DriverACP))
	if string(raw) != `{"provider":"pi"}` {
		t.Fatalf("acp view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{Provider: "pi", Command: []string{"a"}}.Redact(DriverACP))
	if string(raw) != `{"provider":"pi","command":["a"]}` {
		t.Fatalf("acp command view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{Provider: "pi", PiProvider: "custom-pi", PiModel: "model-fast", PiPackages: []string{"npm:p"}}.Redact(DriverACP))
	if string(raw) != `{"provider":"pi","pi_provider":"custom-pi","pi_model":"model-fast","pi_packages":["npm:p"]}` {
		t.Fatalf("acp pi override view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{Provider: "agy", AgyModel: "gemini-4-hydrogen", AgyEffort: "low", ContextWindow: 200_000}.Redact(DriverACP))
	if string(raw) != `{"provider":"agy","agy_model":"gemini-4-hydrogen","agy_effort":"low","context_window":200000}` {
		t.Fatalf("acp agy override view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{Provider: "codex", CodexModel: "gpt-5.4", CodexEffort: "high", ContextWindow: 272_000}.Redact(DriverACP))
	if string(raw) != `{"provider":"codex","codex_model":"gpt-5.4","codex_effort":"high","context_window":272000}` {
		t.Fatalf("acp codex override view = %s", raw)
	}
	raw, _ = json.Marshal(DriverConfig{Provider: "claude", ClaudeModel: "sonnet", ClaudeEffort: "high", ContextWindow: 200_000}.Redact(DriverACP))
	if string(raw) != `{"provider":"claude","claude_model":"sonnet","claude_effort":"high","context_window":200000}` {
		t.Fatalf("acp claude override view = %s", raw)
	}
}

func TestBoundErrorDetail(t *testing.T) {
	got := BoundErrorDetail("line one\n\tline   two")
	if got != "line one line two" {
		t.Fatalf("flatten = %q", got)
	}
	long := BoundErrorDetail(strings.Repeat("é", 500))
	if n := utf8.RuneCountInString(long); n != MaxAgentErrorDetail || !utf8.ValidString(long) {
		t.Fatalf("bounded to %d runes valid=%v", n, utf8.ValidString(long))
	}
}

func TestNormalizeDriverConfigMCPAndSkills(t *testing.T) {
	disabled := false
	got, err := NormalizeDriverConfig(DriverACP, DriverConfig{
		Provider: ACPProviderClaude,
		MCPServers: []MCPServerConfig{
			{Name: " fs ", Command: " npx ", Args: []string{"-y", "@mcp/fs"}, Env: map[string]string{" A ": "1"}},
			{Name: "remote", URL: "https://mcp.example.com/sse", Headers: map[string]string{"Authorization": "Bearer x"}, Enabled: &disabled},
		},
		SkillDirs: []string{" /a/skills ", "", "/a/skills", "/b/skill"},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got.MCPServers) != 2 || got.MCPServers[0].Name != "fs" || got.MCPServers[0].Transport != "stdio" || got.MCPServers[1].Transport != "http" {
		t.Fatalf("unexpected mcp servers: %+v", got.MCPServers)
	}
	if len(got.SkillDirs) != 2 || got.SkillDirs[0] != "/a/skills" || got.SkillDirs[1] != "/b/skill" {
		t.Fatalf("unexpected skill dirs: %+v", got.SkillDirs)
	}

	// Rejects missing provider.
	if _, err := NormalizeDriverConfig(DriverACP, DriverConfig{
		Command:   []string{"custom-acp"},
		SkillDirs: []string{"/a/skills"},
	}); err == nil {
		t.Fatal("expected error when skill_dirs set without known provider")
	}

	// Rejects invalid HTTP URL.
	if _, err := NormalizeDriverConfig(DriverACP, DriverConfig{
		Provider:   ACPProviderCodex,
		MCPServers: []MCPServerConfig{{Name: "bad", Transport: "http", URL: "ftp://bad"}},
	}); err == nil {
		t.Fatal("expected error for non-http MCP URL")
	}
}
