package bridge

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"tailscale.com/net/tshttpproxy"
)

var (
	sysProxyOnce sync.Once
	sysProxyURL  atomic.Pointer[url.URL]

	cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")
)

func initSystemProxyHook() {
	sysProxyOnce.Do(func() {
		_ = tshttpproxy.SetProxyFunc(resolveSystemProxy)
	})
}

// SetSystemProxy configures the host HTTP proxy (e.g. from iOS CFNetworkCopySystemProxySettings)
// used by tsnet for controlplane and DERP HTTPS connections. Passing an empty string clears it.
func SetSystemProxy(raw string) error {
	initSystemProxyHook()

	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		sysProxyURL.Store(nil)
		tshttpproxy.InvalidateCache()
		return nil
	}
	if !strings.Contains(trimmed, "://") {
		trimmed = "http://" + trimmed
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("invalid system proxy URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" && scheme != "socks5" && scheme != "socks5h" {
		return fmt.Errorf("unsupported system proxy scheme: %s", u.Scheme)
	}
	if u.Host == "" {
		return fmt.Errorf("system proxy URL missing host")
	}
	u.Scheme = scheme
	sysProxyURL.Store(u)
	tshttpproxy.InvalidateCache()
	return nil
}

// currentSystemProxyLabel returns host:port (without credentials) for diagnostics.
func currentSystemProxyLabel() string {
	u := sysProxyURL.Load()
	if u == nil {
		return ""
	}
	return u.Host
}

func resolveSystemProxy(target *url.URL) (*url.URL, error) {
	proxy := sysProxyURL.Load()
	if proxy == nil || target == nil {
		return nil, nil
	}
	if shouldBypassSystemProxy(target.Hostname()) {
		return nil, nil
	}
	return proxy, nil
}

func shouldBypassSystemProxy(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".ts.net") || strings.HasSuffix(h, ".internal") {
		return true
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		ip = ip.Unmap()
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || cgnatPrefix.Contains(ip) {
			return true
		}
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

// hasNetmapCache checks whether Tailscale's disk netmap cache exists under stateDir.
func hasNetmapCache(stateDir string) bool {
	if strings.TrimSpace(stateDir) == "" {
		return false
	}
	profilesDir := filepath.Join(stateDir, "profile-data")
	profiles, err := os.ReadDir(profilesDir)
	if err != nil {
		return false
	}
	for _, p := range profiles {
		if !p.IsDir() {
			continue
		}
		cacheDir := filepath.Join(profilesDir, p.Name(), "netmap-cache")
		files, err := os.ReadDir(cacheDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if !f.IsDir() {
				return true
			}
		}
	}
	return false
}
