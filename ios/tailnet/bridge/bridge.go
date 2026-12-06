package bridge

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

const (
	// PreferredProxyPort keeps the WKWebView origin stable across app restarts
	// so session cookies and localStorage survive relaunches.
	PreferredProxyPort = 18473

	StateStopped    = "stopped"
	StateStarting   = "starting"
	StateNeedsLogin = "needs_login"
	StateRunning    = "running"
	StateError      = "error"
)

// Status describes the current embedded Tailnet and local proxy state.
type Status struct {
	State       string `json:"state"`
	SelfIP      string `json:"self_ip,omitempty"`
	DNSName     string `json:"dns_name,omitempty"`
	TailnetName string `json:"tailnet_name,omitempty"`
	AuthURL     string `json:"auth_url,omitempty"`
	ProxyURL    string `json:"proxy_url,omitempty"`
	TargetURL   string `json:"target_url,omitempty"`
	LastError   string `json:"last_error,omitempty"`
}

// TargetResult is returned by SetTarget.
type TargetResult struct {
	OK        bool   `json:"ok"`
	ProxyURL  string `json:"proxy_url,omitempty"`
	TargetURL string `json:"target_url,omitempty"`
	Error     string `json:"error,omitempty"`
}

type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// Manager owns the user-space tsnet.Server and the loopback HTTP reverse proxy.
type Manager struct {
	mu       sync.RWMutex
	srv      *tsnet.Server
	lc       *local.Client
	stateDir string

	listener net.Listener
	httpSrv  *http.Server
	proxyURL string
	target   *url.URL

	cancelWatch context.CancelFunc
	status      Status
}

// NewManager creates an idle Manager.
func NewManager() *Manager {
	return &Manager{
		status: Status{State: StateStopped},
	}
}

// Start boots the embedded tsnet node and loopback reverse proxy.
// Calling Start while already running returns the current status.
func (m *Manager) Start(stateDir, hostname, authKey string) (Status, error) {
	m.mu.Lock()
	if m.srv != nil {
		st := m.status
		m.mu.Unlock()
		return st, nil
	}

	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" {
		m.mu.Unlock()
		return Status{State: StateError, LastError: "state directory is required"}, errors.New("state directory is required")
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	hostname = strings.TrimSpace(hostname)
	if hostname == "" {
		hostname = "sumi-ios"
	}

	srv := &tsnet.Server{
		Dir:       stateDir,
		Hostname:  hostname,
		AuthKey:   strings.TrimSpace(authKey),
		Ephemeral: false,
		Logf:      func(string, ...any) {},
		UserLogf:  func(string, ...any) {},
	}
	if err := srv.Start(); err != nil {
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	lc, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	ln, proxyURL, err := listenLoopback(PreferredProxyPort)
	if err != nil {
		_ = srv.Close()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	m.srv = srv
	m.lc = lc
	m.stateDir = stateDir
	m.listener = ln
	m.proxyURL = proxyURL
	m.status = Status{
		State:    StateStarting,
		ProxyURL: proxyURL,
	}
	if m.target != nil {
		m.status.TargetURL = m.target.String()
	}

	httpSrv := m.newProxyServer(srv.Dial)
	m.httpSrv = httpSrv

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	m.cancelWatch = cancelWatch
	st := m.status
	m.mu.Unlock()

	go func() {
		_ = httpSrv.Serve(ln)
	}()
	go m.watchLoop(watchCtx, lc)

	return st, nil
}

// startProxyOnly is used in tests to start just the loopback reverse proxy with a custom dialer.
func (m *Manager) startProxyOnly(port int, dial dialFunc) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ln, proxyURL, err := listenLoopback(port)
	if err != nil {
		return "", err
	}
	m.listener = ln
	m.proxyURL = proxyURL
	m.status.ProxyURL = proxyURL
	m.httpSrv = m.newProxyServer(dial)
	go func() {
		_ = m.httpSrv.Serve(ln)
	}()
	return proxyURL, nil
}

// Status returns a snapshot of the current Tailnet status.
func (m *Manager) Status() Status {
	m.mu.RLock()
	st := m.status
	m.mu.RUnlock()
	return st
}

// SetTarget sets the upstream Sumi server URL forwarded by the local loopback proxy.
func (m *Manager) SetTarget(raw string) TargetResult {
	parsed, err := normalizeTargetURL(raw)
	if err != nil {
		return TargetResult{OK: false, Error: err.Error()}
	}

	m.mu.Lock()
	m.target = parsed
	m.status.TargetURL = parsed.String()
	proxyURL := m.proxyURL
	m.mu.Unlock()

	if proxyURL == "" {
		return TargetResult{OK: false, Error: "tailnet proxy is not running"}
	}
	return TargetResult{
		OK:        true,
		ProxyURL:  proxyURL,
		TargetURL: parsed.String(),
	}
}

// Logout signs out the embedded node and clears persisted Tailnet credentials.
func (m *Manager) Logout() error {
	m.mu.RLock()
	lc := m.lc
	stateDir := m.stateDir
	m.mu.RUnlock()

	if lc != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = lc.Logout(ctx)
		cancel()
	}

	if err := m.Stop(); err != nil {
		return err
	}

	if stateDir != "" {
		if err := os.RemoveAll(stateDir); err != nil {
			return err
		}
	}
	return nil
}

// Stop shuts down the loopback proxy and tsnet node.
func (m *Manager) Stop() error {
	m.mu.Lock()
	cancelWatch := m.cancelWatch
	m.cancelWatch = nil
	httpSrv := m.httpSrv
	m.httpSrv = nil
	ln := m.listener
	m.listener = nil
	srv := m.srv
	m.srv = nil
	m.lc = nil
	m.proxyURL = ""
	m.status = Status{State: StateStopped}
	m.mu.Unlock()

	if cancelWatch != nil {
		cancelWatch()
	}
	if httpSrv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = httpSrv.Shutdown(ctx)
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
	if srv != nil {
		return srv.Close()
	}
	return nil
}

// FreeMemory returns unused Go heap pages to iOS on memory warnings.
func FreeMemory() {
	debug.FreeOSMemory()
}

func (m *Manager) watchLoop(ctx context.Context, lc *local.Client) {
	// Start an IPN bus watcher for instant BrowseToURL / state notifications.
	go func() {
		for {
			if ctx.Err() != nil {
				return
			}
			watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyNoPrivateKeys)
			if err != nil {
				select {
				case <-ctx.Done():
					return
				case <-time.After(1 * time.Second):
					continue
				}
			}
			for {
				n, err := watcher.Next()
				if err != nil {
					_ = watcher.Close()
					break
				}
				if n.BrowseToURL != nil && *n.BrowseToURL != "" {
					m.mu.Lock()
					m.status.AuthURL = *n.BrowseToURL
					if m.status.State != StateRunning {
						m.status.State = StateNeedsLogin
					}
					m.mu.Unlock()
				}
				if n.State != nil {
					m.refreshStatus(ctx, lc)
				}
			}
		}
	}()

	ticker := time.NewTicker(750 * time.Millisecond)
	defer ticker.Stop()

	m.refreshStatus(ctx, lc)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.refreshStatus(ctx, lc)
		}
	}
}

func (m *Manager) refreshStatus(ctx context.Context, lc *local.Client) {
	qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	st, err := lc.Status(qctx)
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		m.mu.Lock()
		m.status.LastError = err.Error()
		m.mu.Unlock()
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if st.AuthURL != "" {
		m.status.AuthURL = st.AuthURL
	}
	if st.CurrentTailnet != nil {
		m.status.TailnetName = st.CurrentTailnet.Name
	}
	if st.Self != nil {
		m.status.DNSName = strings.TrimSuffix(st.Self.DNSName, ".")
		for _, ip := range st.Self.TailscaleIPs {
			if ip.Is4() {
				m.status.SelfIP = ip.String()
				break
			}
		}
		if m.status.SelfIP == "" && len(st.Self.TailscaleIPs) > 0 {
			m.status.SelfIP = st.Self.TailscaleIPs[0].String()
		}
	}

	switch st.BackendState {
	case "Running":
		m.status.State = StateRunning
		m.status.AuthURL = ""
		m.status.LastError = ""
	case "NeedsLogin":
		m.status.State = StateNeedsLogin
		m.status.LastError = ""
	case "NeedsMachineAuth":
		m.status.State = StateNeedsLogin
		m.status.LastError = "Device requires approval in your Tailscale admin console."
	case "Starting":
		if m.status.AuthURL != "" {
			m.status.State = StateNeedsLogin
		} else {
			m.status.State = StateStarting
		}
	case "Stopped", "NoState":
		if m.status.AuthURL != "" {
			m.status.State = StateNeedsLogin
		} else {
			m.status.State = StateStarting
		}
	}
}

func (m *Manager) newProxyServer(dial dialFunc) *http.Server {
	transport := &http.Transport{
		DialContext:           dial,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          32,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}

	proxy := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1, // Flush SSE streams immediately.
		Director: func(req *http.Request) {
			m.mu.RLock()
			target := m.target
			proxyURL := m.proxyURL
			m.mu.RUnlock()

			if target == nil {
				return
			}
			req.URL.Scheme = target.Scheme
			req.URL.Host = target.Host
			if target.Path != "" && target.Path != "/" {
				req.URL.Path = singleJoiningSlash(target.Path, req.URL.Path)
			}
			req.Host = target.Host

			if origin := req.Header.Get("Origin"); origin != "" {
				req.Header.Set("Origin", rewriteOriginOrReferer(origin, proxyURL, target))
			}
			if referer := req.Header.Get("Referer"); referer != "" {
				req.Header.Set("Referer", rewriteOriginOrReferer(referer, proxyURL, target))
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			m.mu.RLock()
			target := m.target
			proxyURL := m.proxyURL
			m.mu.RUnlock()

			if cookies := resp.Header.Values("Set-Cookie"); len(cookies) > 0 {
				resp.Header.Del("Set-Cookie")
				for _, c := range cookies {
					resp.Header.Add("Set-Cookie", rewriteSetCookie(c))
				}
			}
			if target != nil && proxyURL != "" {
				if loc := resp.Header.Get("Location"); loc != "" {
					resp.Header.Set("Location", rewriteLocation(loc, target, proxyURL))
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = fmt.Fprintf(w, "tailnet proxy error: %v", err)
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.mu.RLock()
		hasTarget := m.target != nil
		m.mu.RUnlock()
		if !hasTarget {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("tailnet target not configured"))
			return
		}
		proxy.ServeHTTP(w, r)
	})

	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
	}
}

func listenLoopback(preferredPort int) (net.Listener, string, error) {
	if preferredPort > 0 {
		if ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", preferredPort)); err == nil {
			return ln, "http://" + ln.Addr().String(), nil
		}
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, "", err
	}
	return ln, "http://" + ln.Addr().String(), nil
}

func normalizeTargetURL(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("target URL is required")
	}
	if !strings.Contains(trimmed, "://") {
		trimmed = "https://" + trimmed
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid target URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, errors.New("target URL must use http:// or https://")
	}
	if u.Host == "" {
		return nil, errors.New("target URL must include a host")
	}
	u.Scheme = scheme
	if u.Path == "/" {
		u.Path = ""
	}
	u.RawQuery = ""
	u.Fragment = ""
	return u, nil
}

func rewriteSetCookie(raw string) string {
	parts := strings.Split(raw, ";")
	out := make([]string, 0, len(parts))
	for i, p := range parts {
		trimmed := strings.TrimSpace(p)
		if i == 0 {
			out = append(out, trimmed)
			continue
		}
		lower := strings.ToLower(trimmed)
		if lower == "secure" || strings.HasPrefix(lower, "domain=") {
			continue
		}
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return strings.Join(out, "; ")
}

func rewriteLocation(loc string, target *url.URL, proxyBase string) string {
	targetOrigin := target.Scheme + "://" + target.Host
	if strings.HasPrefix(loc, targetOrigin) {
		return proxyBase + strings.TrimPrefix(loc, targetOrigin)
	}
	return loc
}

func rewriteOriginOrReferer(val, proxyBase string, target *url.URL) string {
	if proxyBase == "" || target == nil {
		return val
	}
	targetOrigin := target.Scheme + "://" + target.Host
	if val == proxyBase {
		return targetOrigin
	}
	if strings.HasPrefix(val, proxyBase+"/") {
		return targetOrigin + strings.TrimPrefix(val, proxyBase)
	}
	return val
}

func singleJoiningSlash(a, b string) string {
	aslash := strings.HasSuffix(a, "/")
	bslash := strings.HasPrefix(b, "/")
	switch {
	case aslash && bslash:
		return a + b[1:]
	case !aslash && !bslash:
		return a + "/" + b
	}
	return a + b
}
