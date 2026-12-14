package computer

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"
)

var defaultNoProxyHosts = []string{"127.0.0.1", "localhost", "::1"}

const (
	proxyProbeTimeout      = 2 * time.Second
	failureProxyProbeLimit = 500 * time.Millisecond
)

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

// proxyHostPort extracts host:port from a normalized proxy URL, filling scheme default ports.
func proxyHostPort(proxyURL string) (string, error) {
	parsed, err := url.Parse(proxyURL)
	if err != nil {
		return "", err
	}
	host := parsed.Hostname()
	if host == "" {
		return "", errors.New("proxy URL must include a host")
	}
	port := parsed.Port()
	if port == "" {
		switch strings.ToLower(parsed.Scheme) {
		case "http":
			port = "80"
		case "https":
			port = "443"
		case "socks5", "socks5h":
			port = "1080"
		default:
			return "", fmt.Errorf("unsupported proxy scheme %q", parsed.Scheme)
		}
	}
	return net.JoinHostPort(host, port), nil
}

// ProbeHTTPProxy verifies that the configured proxy's TCP endpoint is reachable and returns the
// round-trip dial latency.
func ProbeHTTPProxy(ctx context.Context, raw string) (time.Duration, error) {
	normalized, err := NormalizeHTTPProxy(raw)
	if err != nil {
		return 0, err
	}
	if normalized == "" {
		return 0, errors.New("enter a proxy URL to test")
	}
	addr, err := proxyHostPort(normalized)
	if err != nil {
		return 0, err
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, proxyProbeTimeout)
		defer cancel()
	}
	start := time.Now()
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return 0, fmt.Errorf("cannot reach proxy %s: %w", addr, err)
	}
	_ = conn.Close()
	return time.Since(start), nil
}

type networkErrorKind int

const (
	networkErrorNone networkErrorKind = iota
	networkErrorTimeout
	networkErrorTransport
)

func classifyNetworkError(detail string) networkErrorKind {
	lower := strings.ToLower(detail)
	switch {
	case strings.Contains(lower, "context deadline exceeded"),
		strings.Contains(lower, "i/o timeout"),
		strings.Contains(lower, "tls handshake timeout"),
		strings.Contains(lower, "client.timeout"),
		strings.Contains(lower, "connect timeout"),
		strings.Contains(lower, "request timed out"),
		strings.Contains(lower, "und_err_connect_timeout"),
		strings.Contains(lower, "und_err_body_timeout"),
		strings.Contains(lower, "und_err_headers_timeout"),
		strings.Contains(lower, "etimedout"):
		return networkErrorTimeout
	case strings.Contains(lower, "connection refused"),
		strings.Contains(lower, "no such host"),
		strings.Contains(lower, "network is unreachable"),
		strings.Contains(lower, "connection reset"),
		strings.Contains(lower, "econnreset"),
		strings.Contains(lower, "epipe"),
		strings.Contains(lower, "broken pipe"),
		strings.Contains(lower, "und_err_socket"),
		strings.Contains(lower, "other side closed"),
		strings.Contains(lower, "unexpected eof"),
		strings.Contains(lower, "proxyconnect"):
		return networkErrorTransport
	default:
		return networkErrorNone
	}
}

// annotateNetworkFailure enriches opaque transport/timeout failures with proxy/network attribution
// so operators can immediately tell a dead proxy or network blip apart from a CLI/auth failure.
func annotateNetworkFailure(ctx context.Context, detail, httpProxy string, probeFn func(context.Context, string) (time.Duration, error)) string {
	kind := classifyNetworkError(detail)
	if kind == networkErrorNone {
		return detail
	}
	if httpProxy == "" {
		if kind == networkErrorTimeout {
			return fmt.Sprintf("network timeout (check network or HTTP Proxy): %s", detail)
		}
		return fmt.Sprintf("network error (check network or HTTP Proxy): %s", detail)
	}
	addr, err := proxyHostPort(httpProxy)
	if err != nil {
		addr = httpProxy
	}
	if probeFn != nil {
		pCtx, cancel := context.WithTimeout(ctx, failureProxyProbeLimit)
		_, probeErr := probeFn(pCtx, httpProxy)
		cancel()
		if probeErr != nil {
			return fmt.Sprintf("proxy unreachable (%s): %s", addr, detail)
		}
	}
	if kind == networkErrorTimeout {
		return fmt.Sprintf("network/proxy timeout via %s: %s", addr, detail)
	}
	return fmt.Sprintf("network/proxy error via %s: %s", addr, detail)
}
