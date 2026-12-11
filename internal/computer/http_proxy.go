package computer

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

var defaultNoProxyHosts = []string{"127.0.0.1", "localhost", "::1"}

// NormalizeHTTPProxy validates and canonicalizes a user-configured HTTP/SOCKS proxy URL.
// Empty input returns ("", nil) to disable proxy injection.
func NormalizeHTTPProxy(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid proxy URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return "", errors.New("proxy URL must start with http://, https://, socks5://, or socks5h://")
	}
	if parsed.Host == "" || parsed.Hostname() == "" {
		return "", errors.New("proxy URL must include a host")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Path != "" && parsed.Path != "/") {
		return "", errors.New("proxy URL must not include a path, query, or fragment")
	}
	parsed.Scheme = scheme
	parsed.Path = ""
	return parsed.String(), nil
}

// applyHTTPProxyEnv injects proxy environment variables for agent child processes and ensures
// loopback addresses always bypass the proxy so local Sumi endpoints remain direct.
func applyHTTPProxyEnv(env []string, proxyURL string) []string {
	if proxyURL == "" {
		return env
	}
	env = setEnv(env, "HTTP_PROXY", proxyURL)
	env = setEnv(env, "HTTPS_PROXY", proxyURL)
	env = setEnv(env, "http_proxy", proxyURL)
	env = setEnv(env, "https_proxy", proxyURL)
	if strings.HasPrefix(proxyURL, "socks5://") || strings.HasPrefix(proxyURL, "socks5h://") {
		env = setEnv(env, "ALL_PROXY", proxyURL)
		env = setEnv(env, "all_proxy", proxyURL)
	}
	existing := getEnv(env, "NO_PROXY")
	if existing == "" {
		existing = getEnv(env, "no_proxy")
	}
	noProxy := mergeNoProxy(existing, defaultNoProxyHosts)
	env = setEnv(env, "NO_PROXY", noProxy)
	env = setEnv(env, "no_proxy", noProxy)
	return env
}

func getEnv(env []string, key string) string {
	prefix := key + "="
	for i := len(env) - 1; i >= 0; i-- {
		if strings.HasPrefix(env[i], prefix) {
			return strings.TrimPrefix(env[i], prefix)
		}
	}
	return ""
}

func mergeNoProxy(existing string, required []string) string {
	seen := map[string]bool{}
	var out []string
	add := func(item string) {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			return
		}
		lower := strings.ToLower(trimmed)
		if seen[lower] {
			return
		}
		seen[lower] = true
		out = append(out, trimmed)
	}
	for _, part := range strings.Split(existing, ",") {
		add(part)
	}
	for _, host := range required {
		add(host)
	}
	return strings.Join(out, ",")
}
