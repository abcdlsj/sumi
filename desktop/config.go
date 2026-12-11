package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/abcdlsj/sumi/internal/computer"
	"github.com/abcdlsj/sumi/internal/datadir"
)

const defaultServerURL = "http://127.0.0.1:8087"

// ServerProfile holds per-server state so switching between Local and Remote
// preserves each server's paired computer token.
type ServerProfile struct {
	ComputerToken string `json:"computer_token,omitempty"`
}

// WindowBounds records the last non-fullscreen desktop window frame.
type WindowBounds struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

func (b WindowBounds) valid() bool {
	return b.Width >= 900 && b.Height >= 600 && b.Width <= 10000 && b.Height <= 10000
}

// Config is the desktop shell's persistent state, written by pairing, server switching, or `sumi pair`.
type Config struct {
	ServerURL     string                   `json:"server_url"`
	ComputerToken string                   `json:"computer_token"`
	DataDir       string                   `json:"data_dir"`
	HTTPProxy     string                   `json:"http_proxy,omitempty"`
	Servers       map[string]ServerProfile `json:"servers,omitempty"`
	WindowBounds  *WindowBounds            `json:"window_bounds,omitempty"`
}

func configPath() string {
	if custom := os.Getenv("SUMI_DESKTOP_CONFIG"); custom != "" {
		return custom
	}
	root, err := datadir.Root()
	if err != nil {
		return "desktop.json"
	}
	return datadir.ConfigPath(root)
}

// normalizeServerURL canonicalizes a user-provided server address to scheme://host[:port].
// Empty string and "local" resolve to defaultServerURL.
func normalizeServerURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "local") {
		return defaultServerURL, nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid server URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("server URL must start with http:// or https://")
	}
	if parsed.Host == "" || parsed.Hostname() == "" {
		return "", errors.New("server URL must include a host")
	}
	if parsed.User != nil {
		return "", errors.New("server URL must not include credentials")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Path != "" && parsed.Path != "/") {
		return "", errors.New("server URL must be an origin without path, query, or fragment")
	}
	return scheme + "://" + parsed.Host, nil
}

func loadConfig() (Config, error) {
	path := configPath()
	cfg := Config{ServerURL: defaultServerURL}

	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return Config{}, fmt.Errorf("parse %s: %w", path, err)
		}
	case os.IsNotExist(err):
		// First run: defaults are enough to boot an in-process Server.
	default:
		return Config{}, fmt.Errorf("read %s: %w", path, err)
	}

	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if cfg.ServerURL == "" {
		cfg.ServerURL = defaultServerURL
	}
	if normalizedProxy, proxyErr := computer.NormalizeHTTPProxy(cfg.HTTPProxy); proxyErr == nil {
		cfg.HTTPProxy = normalizedProxy
	} else {
		cfg.HTTPProxy = ""
	}
	if cfg.DataDir == "" {
		root, homeErr := datadir.Root()
		if homeErr != nil {
			return Config{}, fmt.Errorf("resolve home directory: %w", homeErr)
		}
		cfg.DataDir = root
	}
	if cfg.Servers == nil {
		cfg.Servers = map[string]ServerProfile{}
	}
	if cfg.ComputerToken != "" && cfg.Servers[cfg.ServerURL].ComputerToken == "" {
		cfg.Servers[cfg.ServerURL] = ServerProfile{ComputerToken: cfg.ComputerToken}
	} else if cfg.ComputerToken == "" && cfg.Servers[cfg.ServerURL].ComputerToken != "" {
		cfg.ComputerToken = cfg.Servers[cfg.ServerURL].ComputerToken
	}
	return cfg, nil
}

func (c Config) clone() Config {
	out := c
	out.Servers = make(map[string]ServerProfile, len(c.Servers))
	for k, v := range c.Servers {
		out.Servers[k] = v
	}
	if c.WindowBounds != nil {
		b := *c.WindowBounds
		out.WindowBounds = &b
	}
	return out
}

func (c Config) withWindowBounds(b WindowBounds) Config {
	out := c.clone()
	if b.valid() {
		copyB := b
		out.WindowBounds = &copyB
	}
	return out
}

func (c Config) withServer(serverURL string) Config {
	out := c.clone()
	if out.ServerURL != "" && out.ComputerToken != "" {
		out.Servers[out.ServerURL] = ServerProfile{ComputerToken: out.ComputerToken}
	}
	out.ServerURL = serverURL
	out.ComputerToken = out.Servers[serverURL].ComputerToken
	return out
}

func (c Config) withHTTPProxy(proxy string) Config {
	out := c.clone()
	out.HTTPProxy = proxy
	return out
}

func (c Config) withToken(serverURL, token string) Config {
	out := c.clone()
	out.ServerURL = serverURL
	out.ComputerToken = token
	if token != "" {
		out.Servers[serverURL] = ServerProfile{ComputerToken: token}
	} else {
		delete(out.Servers, serverURL)
	}
	return out
}
