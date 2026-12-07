package ryndriver

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/abcdlsj/ryn"
	"github.com/abcdlsj/ryn/isolation"
	"github.com/abcdlsj/sumi/internal/domain"
)

// RuntimeDir returns the isolated config directory under agentHome for a known ACP provider.
func RuntimeDir(agentHome, provider string) string {
	switch provider {
	case domain.ACPProviderPi, domain.ACPProviderCodex, domain.ACPProviderClaude, domain.ACPProviderAgy:
		return filepath.Join(agentHome, "runtime", provider)
	default:
		return ""
	}
}

// PrepareIsolation materializes the provider's isolated runtime directory under agentHome
// by delegating to github.com/abcdlsj/ryn/isolation and applying sumi-specific pi overrides
// (pi_provider, pi_model, explicit empty pi_packages isolation, and context_window validation).
func PrepareIsolation(agentHome string, cfg domain.DriverConfig) error {
	runtimeDir := RuntimeDir(agentHome, cfg.Provider)
	if runtimeDir == "" {
		return nil
	}
	baseDir := filepath.Join(agentHome, "runtime")
	isoCfg := ryn.Isolated(baseDir)

	mcpServers := ToRynMCPServers(cfg.MCPServers)
	switch cfg.Provider {
	case domain.ACPProviderCodex:
		_, err := isolation.Prepare(ryn.ProviderCodex, isoCfg, isolation.Options{
			ContextWindow: cfg.ContextWindow,
			MCPServers:    mcpServers,
			SkillDirs:     cfg.SkillDirs,
		})
		return err
	case domain.ACPProviderClaude:
		_, err := isolation.Prepare(ryn.ProviderClaude, isoCfg, isolation.Options{
			MCPServers: mcpServers,
			SkillDirs:  cfg.SkillDirs,
		})
		return err
	case domain.ACPProviderAgy:
		_, err := isolation.Prepare(ryn.ProviderAgy, isoCfg, isolation.Options{
			AgyAgentName: "sumi",
			MCPServers:   mcpServers,
			SkillDirs:    cfg.SkillDirs,
		})
		return err
	case domain.ACPProviderPi:
		if _, err := isolation.Prepare(ryn.ProviderPi, isoCfg, isolation.Options{
			PiPackages:    cfg.PiPackages,
			ContextWindow: cfg.ContextWindow,
			MCPServers:    mcpServers,
			SkillDirs:     cfg.SkillDirs,
		}); err != nil {
			return err
		}
		return applyPiOverrides(runtimeDir, cfg)
	default:
		return nil
	}
}

// ToRynMCPServers converts Sumi domain MCPServerConfig entries to ryn.MCPServer values.
// Entries referencing a host_source are hydrated locally from the host's client configs
// so secret env/headers never leave the Computer.
func ToRynMCPServers(in []domain.MCPServerConfig) []ryn.MCPServer {
	if len(in) == 0 {
		return nil
	}
	var hostDefs []hostMCPDefinition
	loadedHost := false
	loadHost := func() []hostMCPDefinition {
		if !loadedHost {
			home, _ := os.UserHomeDir()
			hostDefs = loadHostMCPDefinitions(home)
			loadedHost = true
		}
		return hostDefs
	}

	out := make([]ryn.MCPServer, 0, len(in))
	for _, s := range in {
		srv := ryn.MCPServer{
			Name:      s.Name,
			Transport: ryn.MCPTransport(s.Transport),
			Command:   s.Command,
			Args:      append([]string(nil), s.Args...),
			Env:       cloneStringMap(s.Env),
			Cwd:       s.Cwd,
			URL:       s.URL,
			Headers:   cloneStringMap(s.Headers),
			Enabled:   s.Enabled,
		}
		if s.HostSource != "" {
			if def, ok := resolveHostMCPDefinition(loadHost(), s.HostSource, s.Name); ok {
				if srv.Transport == "" {
					srv.Transport = ryn.MCPTransport(def.transport)
				}
				if srv.Command == "" {
					srv.Command = def.command
				}
				if len(srv.Args) == 0 && len(def.args) > 0 {
					srv.Args = append([]string(nil), def.args...)
				}
				if srv.Cwd == "" {
					srv.Cwd = def.cwd
				}
				if srv.URL == "" {
					srv.URL = def.url
				}
				if len(def.env) > 0 {
					merged := cloneStringMap(def.env)
					for k, v := range srv.Env {
						merged[k] = v
					}
					srv.Env = merged
				}
				if len(def.headers) > 0 {
					merged := cloneStringMap(def.headers)
					for k, v := range srv.Headers {
						merged[k] = v
					}
					srv.Headers = merged
				}
			}
		}
		out = append(out, srv)
	}
	return out
}

// applyPiOverrides layers sumi's per-agent pi_provider, pi_model, pi_packages, and
// context_window semantics on top of ryn/isolation's prepared pi state directory.
func applyPiOverrides(runtimeDir string, cfg domain.DriverConfig) error {
	userHome, _ := os.UserHomeDir()
	hostDir := resolveHostDir("PI_CODING_AGENT_DIR", filepath.Join(userHome, ".pi", "agent"))
	if hostDir == "" || sameDir(hostDir, runtimeDir) {
		return nil
	}

	// If pi_provider is set without explicit pi_packages, do not inherit host npm: packages.
	if cfg.PiProvider != "" && len(cfg.PiPackages) == 0 {
		npmDst := filepath.Join(runtimeDir, "npm")
		if fi, err := os.Lstat(npmDst); err == nil && fi.Mode()&os.ModeSymlink != 0 {
			if err := removeIfExists(npmDst); err != nil {
				return err
			}
		}
	}

	// Update models.json if ContextWindow > 0 (validating provider/model availability and
	// applying explicit PiProvider/PiModel overrides).
	if cfg.ContextWindow > 0 {
		if err := applyPiModelsContextWindow(hostDir, runtimeDir, cfg); err != nil {
			return err
		}
	}

	// Patch settings.json when PiProvider or PiModel overrides are configured.
	if cfg.PiProvider != "" || cfg.PiModel != "" {
		if err := applyPiSettingsOverrides(filepath.Join(runtimeDir, "settings.json"), cfg); err != nil {
			return err
		}
	}
	return nil
}

func applyPiSettingsOverrides(dstPath string, cfg domain.DriverConfig) error {
	doc := map[string]any{}
	if raw, err := os.ReadFile(dstPath); err == nil {
		_ = json.Unmarshal(raw, &doc)
	} else if !os.IsNotExist(err) {
		return err
	}
	if cfg.PiProvider != "" {
		doc["defaultProvider"] = cfg.PiProvider
		if len(cfg.PiPackages) == 0 {
			delete(doc, "packages")
		}
	}
	if cfg.PiModel != "" {
		doc["defaultModel"] = cfg.PiModel
	}
	if len(cfg.PiPackages) > 0 {
		doc["packages"] = cfg.PiPackages
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(dstPath, append(out, '\n'), 0o600)
}

func applyPiModelsContextWindow(hostDir, runtimeDir string, cfg domain.DriverConfig) error {
	provider, model := cfg.PiProvider, cfg.PiModel
	if provider == "" || model == "" {
		var settings struct {
			DefaultProvider string `json:"defaultProvider"`
			DefaultModel    string `json:"defaultModel"`
		}
		if raw, err := os.ReadFile(filepath.Join(hostDir, "settings.json")); err == nil {
			_ = json.Unmarshal(raw, &settings)
		}
		if provider == "" {
			provider = settings.DefaultProvider
		}
		if model == "" {
			model = settings.DefaultModel
		}
	}
	if provider == "" || model == "" {
		return errors.New("driver_config.context_window for pi needs pi_provider and pi_model or host defaultProvider/defaultModel")
	}

	src, dst := filepath.Join(hostDir, "models.json"), filepath.Join(runtimeDir, "models.json")
	doc := map[string]any{}
	switch raw, err := os.ReadFile(src); {
	case err == nil:
		if err := json.Unmarshal(raw, &doc); err != nil {
			return fmt.Errorf("parse host pi models.json: %w", err)
		}
	case !os.IsNotExist(err):
		return err
	}
	providers, _ := doc["providers"].(map[string]any)
	if providers == nil {
		providers = map[string]any{}
		doc["providers"] = providers
	}
	prov, _ := providers[provider].(map[string]any)
	if prov == nil {
		prov = map[string]any{}
		providers[provider] = prov
	}
	inline := false
	if models, ok := prov["models"].([]any); ok {
		for _, m := range models {
			if entry, ok := m.(map[string]any); ok && entry["id"] == model {
				entry["contextWindow"] = cfg.ContextWindow
				inline = true
			}
		}
	}
	if !inline {
		overrides, _ := prov["modelOverrides"].(map[string]any)
		if overrides == nil {
			overrides = map[string]any{}
			prov["modelOverrides"] = overrides
		}
		entry, _ := overrides[model].(map[string]any)
		if entry == nil {
			entry = map[string]any{}
			overrides[model] = entry
		}
		entry["contextWindow"] = cfg.ContextWindow
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	if err := removeIfExists(dst); err != nil {
		return err
	}
	return writeFileAtomic(dst, append(out, '\n'), 0o600)
}

func resolveHostDir(envKey, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
		return filepath.Clean(v)
	}
	return filepath.Clean(fallback)
}

func sameDir(a, b string) bool {
	ca, errA := filepath.Abs(a)
	cb, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return ca == cb
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func removeIfExists(path string) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
