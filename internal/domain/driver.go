package domain

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf8"
)

// ACP providers with built-in default commands.
const (
	ACPProviderPi     = "pi"
	ACPProviderCodex  = "codex"
	ACPProviderClaude = "claude"
	ACPProviderAgy    = "agy"
)

var ACPProviders = []string{ACPProviderPi, ACPProviderCodex, ACPProviderClaude, ACPProviderAgy}

// AgyEfforts lists valid reasoning effort levels accepted by agy acp.
var AgyEfforts = []string{"low", "medium", "high", "xhigh", "max"}

func IsValidAgyEffort(effort string) bool {
	for _, known := range AgyEfforts {
		if effort == known {
			return true
		}
	}
	return false
}

// CodexEfforts lists valid reasoning effort levels accepted by codex app-server.
var CodexEfforts = []string{"none", "minimal", "low", "medium", "high", "xhigh"}

func IsValidCodexEffort(effort string) bool {
	for _, known := range CodexEfforts {
		if effort == known {
			return true
		}
	}
	return false
}

// ClaudeEfforts lists valid thinking effort levels accepted by claude CLI (--effort).
var ClaudeEfforts = []string{"low", "medium", "high", "xhigh", "max"}

func IsValidClaudeEffort(effort string) bool {
	for _, known := range ClaudeEfforts {
		if effort == known {
			return true
		}
	}
	return false
}

func IsACPProvider(p string) bool {
	for _, known := range ACPProviders {
		if p == known {
			return true
		}
	}
	return false
}

// Agent runtime error codes reported by Computers in agent_state frames.
const (
	AgentErrDriverConfigInvalid = "driver_config_invalid"
	AgentErrDriverStartFailed   = "driver_start_failed"
	AgentErrModelAuthFailed     = "model_auth_failed"
	AgentErrModelUnreachable    = "model_unreachable"
	AgentErrTurnFailed          = "turn_failed"
	AgentErrTurnStalled         = "turn_stalled"
	AgentErrToolHung            = "tool_hung"
	AgentErrTurnBudgetExceeded  = "turn_budget_exceeded"
	AgentErrInboxUnreachable    = "inbox_unreachable"
)

// MaxAgentErrorDetail bounds agents.last_error_detail in characters.
const MaxAgentErrorDetail = 240

// BoundErrorDetail flattens detail to one line and truncates it to MaxAgentErrorDetail runes.
func BoundErrorDetail(detail string) string {
	detail = strings.Join(strings.Fields(detail), " ")
	if utf8.RuneCountInString(detail) <= MaxAgentErrorDetail {
		return detail
	}
	r := []rune(detail)
	return string(r[:MaxAgentErrorDetail-1]) + "…"
}

// MCPServerConfig declares an explicit MCP server attached to an ACP agent.
// When HostSource is set (e.g. "claude", "codex", "agy", "pi", "agents"), the hosting
// Computer resolves secret env/headers locally from that host client's config at isolation time.
type MCPServerConfig struct {
	Name       string            `json:"name"`
	HostSource string            `json:"host_source,omitempty"`
	Transport  string            `json:"transport,omitempty"`
	Command    string            `json:"command,omitempty"`
	Args       []string          `json:"args,omitempty"`
	Env        map[string]string `json:"env,omitempty"`
	Cwd        string            `json:"cwd,omitempty"`
	URL        string            `json:"url,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	Enabled    *bool             `json:"enabled,omitempty"`
}

// DriverConfig is the full stored driver configuration. It may contain APIKey and must
// only travel to the hosting Computer; Browser-facing responses use DriverConfigView.
type DriverConfig struct {
	// builtin
	BaseURL string `json:"base_url,omitempty"`
	Model   string `json:"model,omitempty"`
	APIKey  string `json:"api_key,omitempty"`
	// acp
	Provider string   `json:"provider,omitempty"`
	Command  []string `json:"command,omitempty"`
	// acp/pi: per-agent overrides written into the isolated pi runtime settings.
	PiProvider string   `json:"pi_provider,omitempty"`
	PiModel    string   `json:"pi_model,omitempty"`
	PiPackages []string `json:"pi_packages,omitempty"`
	// acp/agy: per-agent model and thinking effort sent via ACP session/set_config_option.
	AgyModel  string `json:"agy_model,omitempty"`
	AgyEffort string `json:"agy_effort,omitempty"`
	// acp/codex: per-agent model and reasoning effort sent via codex app-server thread/turn params.
	CodexModel  string `json:"codex_model,omitempty"`
	CodexEffort string `json:"codex_effort,omitempty"`
	// acp/claude: per-agent model and thinking effort passed to claude CLI (--model, --effort).
	ClaudeModel  string `json:"claude_model,omitempty"`
	ClaudeEffort string `json:"claude_effort,omitempty"`
	// ContextWindow overrides the runtime's context window in tokens for pi, codex, claude and agy.
	ContextWindow int `json:"context_window,omitempty"`
	// MCPServers and SkillDirs declare explicit per-agent MCP servers and skill directories for ACP providers.
	MCPServers []MCPServerConfig `json:"mcp_servers,omitempty"`
	SkillDirs  []string          `json:"skill_dirs,omitempty"`
}

// Context window bounds; Claude Code requires CLAUDE_CODE_AUTO_COMPACT_WINDOW >= 100k,
// so a 134k minimum keeps the 75% auto-compact threshold >= 100k and below the 85% hard recycle ceiling.
const (
	MinContextWindow           = 16_000
	MaxContextWindow           = 10_000_000
	MinClaudeAutoCompactWindow = 100_000
	MinClaudeContextWindow     = 134_000
	MaxClaudeContextWindow     = 1_000_000
)

// NormalizeDriverConfig validates cfg for kind and returns a copy holding only the fields of that kind.
func NormalizeDriverConfig(kind DriverKind, cfg DriverConfig) (DriverConfig, error) {
	switch kind {
	case DriverBuiltin:
		out := DriverConfig{
			BaseURL: strings.TrimSpace(cfg.BaseURL),
			Model:   strings.TrimSpace(cfg.Model),
			APIKey:  strings.TrimSpace(cfg.APIKey),
		}
		u, err := url.Parse(out.BaseURL)
		if out.BaseURL == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.base_url must be an http(s) URL")
		}
		if out.Model == "" {
			return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.model is required")
		}
		return out, nil
	case DriverACP:
		out := DriverConfig{Provider: strings.TrimSpace(cfg.Provider)}
		for _, arg := range cfg.Command {
			if strings.TrimSpace(arg) == "" {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.command must not contain empty arguments")
			}
			out.Command = append(out.Command, arg)
		}
		if out.Provider != "" && !IsACPProvider(out.Provider) {
			return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.provider must be one of pi, codex, claude, agy")
		}
		if out.Provider == "" && len(out.Command) == 0 {
			return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.provider or driver_config.command is required")
		}
		out.PiProvider = strings.TrimSpace(cfg.PiProvider)
		out.PiModel = strings.TrimSpace(cfg.PiModel)
		for _, pkg := range cfg.PiPackages {
			trimmed := strings.TrimSpace(pkg)
			if !strings.HasPrefix(trimmed, "npm:") || len(trimmed) <= len("npm:") {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.pi_packages entries must look like npm:<package>")
			}
			out.PiPackages = append(out.PiPackages, trimmed)
		}
		out.AgyModel = strings.TrimSpace(cfg.AgyModel)
		out.AgyEffort = strings.ToLower(strings.TrimSpace(cfg.AgyEffort))
		out.CodexModel = strings.TrimSpace(cfg.CodexModel)
		out.CodexEffort = strings.ToLower(strings.TrimSpace(cfg.CodexEffort))
		out.ClaudeModel = strings.TrimSpace(cfg.ClaudeModel)
		out.ClaudeEffort = strings.ToLower(strings.TrimSpace(cfg.ClaudeEffort))
		if cfg.ContextWindow != 0 {
			lo, hi := MinContextWindow, MaxContextWindow
			if out.Provider == ACPProviderClaude {
				lo, hi = MinClaudeContextWindow, MaxClaudeContextWindow
			}
			switch {
			case out.Provider == "":
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.context_window requires provider pi, codex, claude or agy")
			case cfg.ContextWindow < lo || cfg.ContextWindow > hi:
				return DriverConfig{}, NewError(CodeInvalidArgument, fmt.Sprintf("driver_config.context_window must be between %d and %d for %s", lo, hi, out.Provider))
			}
			out.ContextWindow = cfg.ContextWindow
		}
		if out.PiProvider != "" || out.PiModel != "" || len(out.PiPackages) > 0 {
			if out.Provider != ACPProviderPi {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.pi_provider, pi_model and pi_packages require provider pi")
			}
			if !validPiProviderName(out.PiProvider) {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.pi_provider must be letters, digits, dot, dash or underscore")
			}
			if strings.ContainsAny(out.PiModel, " \t\n") {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.pi_model must not contain whitespace")
			}
		}
		if out.AgyModel != "" || out.AgyEffort != "" {
			if out.Provider != ACPProviderAgy {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.agy_model and agy_effort require provider agy")
			}
			if strings.ContainsAny(out.AgyModel, " \t\n") {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.agy_model must not contain whitespace")
			}
			if out.AgyEffort != "" && !IsValidAgyEffort(out.AgyEffort) {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.agy_effort must be one of low, medium, high, xhigh, max")
			}
		}
		if out.CodexModel != "" || out.CodexEffort != "" {
			if out.Provider != ACPProviderCodex {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.codex_model and codex_effort require provider codex")
			}
			if strings.ContainsAny(out.CodexModel, " \t\n") {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.codex_model must not contain whitespace")
			}
			if out.CodexEffort != "" && !IsValidCodexEffort(out.CodexEffort) {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.codex_effort must be one of none, minimal, low, medium, high, xhigh")
			}
		}
		if out.ClaudeModel != "" || out.ClaudeEffort != "" {
			if out.Provider != ACPProviderClaude {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.claude_model and claude_effort require provider claude")
			}
			if strings.ContainsAny(out.ClaudeModel, " \t\n") {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.claude_model must not contain whitespace")
			}
			if out.ClaudeEffort != "" && !IsValidClaudeEffort(out.ClaudeEffort) {
				return DriverConfig{}, NewError(CodeInvalidArgument, "driver_config.claude_effort must be one of low, medium, high, xhigh, max")
			}
		}
		mcpServers, skillDirs, err := NormalizeAgentExtensions(out.Provider, cfg.MCPServers, cfg.SkillDirs)
		if err != nil {
			return DriverConfig{}, err
		}
		out.MCPServers = mcpServers
		out.SkillDirs = skillDirs
		return out, nil
	default:
		return DriverConfig{}, NewError(CodeInvalidArgument, "driver_kind must be acp or builtin")
	}
}

// NormalizeAgentExtensions validates and normalizes per-agent MCP servers and skill directories.
func NormalizeAgentExtensions(provider string, mcpServers []MCPServerConfig, skillDirs []string) ([]MCPServerConfig, []string, error) {
	var outMCP []MCPServerConfig
	var outSkills []string

	if len(mcpServers) > 0 {
		if strings.TrimSpace(provider) == "" {
			return nil, nil, NewError(CodeInvalidArgument, "driver_config.mcp_servers requires provider pi, codex, claude or agy")
		}
		seenMCP := make(map[string]struct{}, len(mcpServers))
		for _, raw := range mcpServers {
			srv := MCPServerConfig{
				Name:       strings.TrimSpace(raw.Name),
				HostSource: strings.ToLower(strings.TrimSpace(raw.HostSource)),
				Transport:  strings.ToLower(strings.TrimSpace(raw.Transport)),
				Command:    strings.TrimSpace(raw.Command),
				Cwd:        strings.TrimSpace(raw.Cwd),
				URL:        strings.TrimSpace(raw.URL),
				Enabled:    raw.Enabled,
			}
			if srv.Name == "" {
				return nil, nil, NewError(CodeInvalidArgument, "driver_config.mcp_servers[].name is required")
			}
			if _, dup := seenMCP[srv.Name]; dup {
				return nil, nil, NewError(CodeInvalidArgument, fmt.Sprintf("duplicate driver_config.mcp_servers entry %q", srv.Name))
			}
			seenMCP[srv.Name] = struct{}{}
			for _, a := range raw.Args {
				srv.Args = append(srv.Args, a)
			}
			if len(raw.Env) > 0 {
				srv.Env = make(map[string]string, len(raw.Env))
				for k, v := range raw.Env {
					if tk := strings.TrimSpace(k); tk != "" {
						srv.Env[tk] = v
					}
				}
			}
			if len(raw.Headers) > 0 {
				srv.Headers = make(map[string]string, len(raw.Headers))
				for k, v := range raw.Headers {
					if tk := strings.TrimSpace(k); tk != "" {
						srv.Headers[tk] = v
					}
				}
			}
			if srv.Transport == "" {
				if srv.URL != "" && srv.Command == "" {
					srv.Transport = "http"
				} else {
					srv.Transport = "stdio"
				}
			}
			switch srv.Transport {
			case "stdio":
				if srv.Command == "" && srv.HostSource == "" {
					return nil, nil, NewError(CodeInvalidArgument, fmt.Sprintf("driver_config.mcp_servers %q (stdio) requires command", srv.Name))
				}
			case "http":
				if srv.HostSource == "" || srv.URL != "" {
					u, err := url.Parse(srv.URL)
					if srv.URL == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
						return nil, nil, NewError(CodeInvalidArgument, fmt.Sprintf("driver_config.mcp_servers %q (http) requires an http(s) url", srv.Name))
					}
				}
			default:
				return nil, nil, NewError(CodeInvalidArgument, fmt.Sprintf("driver_config.mcp_servers %q transport must be stdio or http", srv.Name))
			}
			outMCP = append(outMCP, srv)
		}
	}

	if len(skillDirs) > 0 {
		if strings.TrimSpace(provider) == "" {
			return nil, nil, NewError(CodeInvalidArgument, "driver_config.skill_dirs requires provider pi, codex, claude or agy")
		}
		seenDir := make(map[string]struct{}, len(skillDirs))
		for _, rawDir := range skillDirs {
			trimmed := strings.TrimSpace(rawDir)
			if trimmed == "" {
				continue
			}
			if _, dup := seenDir[trimmed]; dup {
				continue
			}
			seenDir[trimmed] = struct{}{}
			outSkills = append(outSkills, trimmed)
		}
	}

	return outMCP, outSkills, nil
}

// validPiProviderName accepts an empty name (no override) or a pi provider identifier.
func validPiProviderName(name string) bool {
	for _, r := range name {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '-' || r == '_'
		if !ok {
			return false
		}
	}
	return true
}

// ParseDriverConfig decodes a stored driver_config_json value.
func ParseDriverConfig(raw string) DriverConfig {
	var cfg DriverConfig
	_ = json.Unmarshal([]byte(raw), &cfg)
	return cfg
}

// Redact returns the Browser-safe projection of cfg for kind.
func (c DriverConfig) Redact(kind DriverKind) DriverConfigView {
	v := DriverConfigView{Kind: kind}
	switch kind {
	case DriverBuiltin:
		set := c.APIKey != ""
		v.BaseURL, v.Model, v.APIKeySet = c.BaseURL, c.Model, &set
	case DriverACP:
		v.Provider, v.Command = c.Provider, c.Command
		v.PiProvider, v.PiModel, v.PiPackages = c.PiProvider, c.PiModel, c.PiPackages
		v.AgyModel, v.AgyEffort = c.AgyModel, c.AgyEffort
		v.CodexModel, v.CodexEffort = c.CodexModel, c.CodexEffort
		v.ClaudeModel, v.ClaudeEffort = c.ClaudeModel, c.ClaudeEffort
		v.ContextWindow = c.ContextWindow
		v.MCPServers = c.MCPServers
		v.SkillDirs = c.SkillDirs
	}
	return v
}

// DriverConfigView is the redacted driver configuration; api_key is replaced with api_key_set.
type DriverConfigView struct {
	Kind      DriverKind `json:"-"`
	BaseURL   string     `json:"base_url,omitempty"`
	Model     string     `json:"model,omitempty"`
	APIKeySet *bool      `json:"api_key_set,omitempty"`
	Provider  string     `json:"provider,omitempty"`
	Command   []string   `json:"command,omitempty"`

	PiProvider string   `json:"pi_provider,omitempty"`
	PiModel    string   `json:"pi_model,omitempty"`
	PiPackages []string `json:"pi_packages,omitempty"`

	AgyModel  string `json:"agy_model,omitempty"`
	AgyEffort string `json:"agy_effort,omitempty"`

	CodexModel  string `json:"codex_model,omitempty"`
	CodexEffort string `json:"codex_effort,omitempty"`

	ClaudeModel  string `json:"claude_model,omitempty"`
	ClaudeEffort string `json:"claude_effort,omitempty"`

	ContextWindow int               `json:"context_window,omitempty"`
	MCPServers    []MCPServerConfig `json:"mcp_servers,omitempty"`
	SkillDirs     []string          `json:"skill_dirs,omitempty"`
}

// MarshalJSON emits the exact per-kind shape: builtin {base_url, model, api_key_set}, acp {provider, command?}.
func (v DriverConfigView) MarshalJSON() ([]byte, error) {
	switch v.Kind {
	case DriverBuiltin:
		return json.Marshal(struct {
			BaseURL   string `json:"base_url"`
			Model     string `json:"model"`
			APIKeySet bool   `json:"api_key_set"`
		}{v.BaseURL, v.Model, v.APIKeySet != nil && *v.APIKeySet})
	case DriverACP:
		return json.Marshal(struct {
			Provider      string            `json:"provider"`
			Command       []string          `json:"command,omitempty"`
			PiProvider    string            `json:"pi_provider,omitempty"`
			PiModel       string            `json:"pi_model,omitempty"`
			PiPackages    []string          `json:"pi_packages,omitempty"`
			AgyModel      string            `json:"agy_model,omitempty"`
			AgyEffort     string            `json:"agy_effort,omitempty"`
			CodexModel    string            `json:"codex_model,omitempty"`
			CodexEffort   string            `json:"codex_effort,omitempty"`
			ClaudeModel   string            `json:"claude_model,omitempty"`
			ClaudeEffort  string            `json:"claude_effort,omitempty"`
			ContextWindow int               `json:"context_window,omitempty"`
			MCPServers    []MCPServerConfig `json:"mcp_servers,omitempty"`
			SkillDirs     []string          `json:"skill_dirs,omitempty"`
		}{v.Provider, v.Command, v.PiProvider, v.PiModel, v.PiPackages, v.AgyModel, v.AgyEffort, v.CodexModel, v.CodexEffort, v.ClaudeModel, v.ClaudeEffort, v.ContextWindow, v.MCPServers, v.SkillDirs})
	default:
		type plain DriverConfigView
		return json.Marshal(plain(v))
	}
}
