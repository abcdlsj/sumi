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
	"tailscale.com/ipn/ipnstate"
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
	starting bool
	srv      *tsnet.Server
	lc       *local.Client
	stateDir string

	listener  net.Listener
	httpSrv   *http.Server
	transport *http.Transport
	proxyURL  string
	target    *url.URL

	cancelWatch context.CancelFunc
	status      Status
	notifyCh    chan struct{}
	prewarmed   string
}

// NewManager creates an idle Manager.
func NewManager() *Manager {
	return &Manager{
		status:   Status{State: StateStopped},
		notifyCh: make(chan struct{}),
	}
}

// broadcastLocked wakes all WaitReady callers. Caller must hold m.mu.
func (m *Manager) broadcastLocked() {
	if m.notifyCh != nil {
		close(m.notifyCh)
	}
	m.notifyCh = make(chan struct{})
}

// Start boots the embedded tsnet node and loopback reverse proxy.
// Calling Start while already starting or running returns the current status.
func (m *Manager) Start(stateDir, hostname, authKey string) (Status, error) {
	m.mu.Lock()
	if m.srv != nil || m.starting {
		st := m.status
		m.mu.Unlock()
		return st, nil
	}

	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" {
		m.status = Status{State: StateError, LastError: "state directory is required"}
		m.broadcastLocked()
		m.mu.Unlock()
		return Status{State: StateError, LastError: "state directory is required"}, errors.New("state directory is required")
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		m.status = Status{State: StateError, LastError: err.Error()}
		m.broadcastLocked()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	hostname = strings.TrimSpace(hostname)
	if hostname == "" {
		hostname = "sumi-ios"
	}

	// Bind the loopback listener early so proxyURL is available immediately while tsnet initializes.
	ln, proxyURL, err := listenLoopback(PreferredProxyPort)
	if err != nil {
		m.status = Status{State: StateError, LastError: err.Error()}
		m.broadcastLocked()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	m.starting = true
	m.stateDir = stateDir
	m.listener = ln
	m.proxyURL = proxyURL
	m.prewarmed = ""
	m.status = Status{
		State:    StateStarting,
		ProxyURL: proxyURL,
	}
	if m.target != nil {
		m.status.TargetURL = m.target.String()
	}
	m.broadcastLocked()
	m.mu.Unlock()

	srv := &tsnet.Server{
		Dir:       stateDir,
		Hostname:  hostname,
		AuthKey:   strings.TrimSpace(authKey),
		Ephemeral: false,
		Logf:      func(string, ...any) {},
		UserLogf:  func(string, ...any) {},
	}
	if err := srv.Start(); err != nil {
		_ = ln.Close()
		m.mu.Lock()
		m.starting = false
		m.listener = nil
		m.proxyURL = ""
		m.status = Status{State: StateError, LastError: err.Error()}
		m.broadcastLocked()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	lc, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		_ = ln.Close()
		m.mu.Lock()
		m.starting = false
		m.listener = nil
		m.proxyURL = ""
		m.status = Status{State: StateError, LastError: err.Error()}
		m.broadcastLocked()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	httpSrv, transport := m.newProxyServer(srv.Dial)
	watchCtx, cancelWatch := context.WithCancel(context.Background())

	m.mu.Lock()
	if !m.starting {
		// Stop() was called concurrently while srv.Start() was in flight.
		m.mu.Unlock()
		cancelWatch()
		_ = ln.Close()
		_ = srv.Close()
		return Status{State: StateStopped}, nil
	}
	m.starting = false
	m.srv = srv
	m.lc = lc
	m.httpSrv = httpSrv
	m.transport = transport
	m.cancelWatch = cancelWatch
	st := m.status
	m.broadcastLocked()
	m.mu.Unlock()

	go func() {
		_ = httpSrv.Serve(ln)
	}()
	go m.watchLoop(watchCtx, lc)

	return st, nil
}

// WaitReady blocks until the Tailnet node reaches a terminal startup state
// (running, needs_login with auth URL or error, error, or stopped) or until timeoutMs elapses.
func (m *Manager) WaitReady(timeoutMs int) Status {
	if timeoutMs <= 0 {
		return m.Status()
	}
	timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timer.Stop()

	for {
		m.mu.RLock()
		st := m.status
		ch := m.notifyCh
		m.mu.RUnlock()

		if isWaitTerminal(st) {
			return st
		}
		select {
		case <-ch:
		case <-timer.C:
			return m.Status()
		}
	}
}

func isWaitTerminal(st Status) bool {
	switch st.State {
	case StateRunning, StateError, StateStopped:
		return true
	case StateNeedsLogin:
		return st.AuthURL != "" || st.LastError != ""
	default:
		return false
	}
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
	httpSrv, transport := m.newProxyServer(dial)
	m.httpSrv = httpSrv
	m.transport = transport
	go func() {
		_ = httpSrv.Serve(ln)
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
// It may be called before or during Start so the node can prewarm the target as soon as it is running.
func (m *Manager) SetTarget(raw string) TargetResult {
	parsed, err := normalizeTargetURL(raw)
	if err != nil {
		return TargetResult{OK: false, Error: err.Error()}
	}

	m.mu.Lock()
	m.target = parsed
	m.status.TargetURL = parsed.String()
	proxyURL := m.proxyURL
	isRunning := m.status.State == StateRunning
	transport := m.transport
	m.mu.Unlock()

	if isRunning && transport != nil {
		go m.prewarmTarget(parsed, transport)
	}

	if proxyURL == "" {
		return TargetResult{
			OK:        true,
			TargetURL: parsed.String(),
		}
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
	m.starting = false
	cancelWatch := m.cancelWatch
	m.cancelWatch = nil
	httpSrv := m.httpSrv
	m.httpSrv = nil
	transport := m.transport
	m.transport = nil
	ln := m.listener
	m.listener = nil
	srv := m.srv
	m.srv = nil
	m.lc = nil
	m.proxyURL = ""
	m.prewarmed = ""
	m.status = Status{State: StateStopped}
	m.broadcastLocked()
	m.mu.Unlock()

	if cancelWatch != nil {
		cancelWatch()
	}
	if httpSrv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = httpSrv.Shutdown(ctx)
		cancel()
	}
	if transport != nil {
		transport.CloseIdleConnections()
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
	// Start an IPN bus watcher for 0ms state, self-node, and BrowseToURL notifications.
	go func() {
		mask := ipn.NotifyInitialState | ipn.NotifyNoPrivateKeys | ipn.NotifyInitialStatus
		for {
			if ctx.Err() != nil {
				return
			}
			watcher, err := lc.WatchIPNBus(ctx, mask)
			if err != nil {
				select {
				case <-ctx.Done():
					return
				case <-time.After(300 * time.Millisecond):
					continue
				}
			}
			for {
				n, err := watcher.Next()
				if err != nil {
					_ = watcher.Close()
					break
				}
				m.handleIPNNotify(ctx, lc, n)
			}
		}
	}()

	m.refreshStatus(ctx, lc)
	for {
		m.mu.RLock()
		running := m.status.State == StateRunning
		m.mu.RUnlock()

		interval := 500 * time.Millisecond
		if running {
			interval = 5 * time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
			m.refreshStatus(ctx, lc)
		}
	}
}

func (m *Manager) handleIPNNotify(ctx context.Context, lc *local.Client, n ipn.Notify) {
	if n.InitialStatus != nil {
		m.applyIPNStatus(n.InitialStatus)
	}

	var becameRunning bool
	var needMetadata bool
	var target *url.URL
	var transport *http.Transport

	m.mu.Lock()
	changed := false
	prevState := m.status.State

	if n.BrowseToURL != nil && *n.BrowseToURL != "" {
		if m.status.AuthURL != *n.BrowseToURL {
			m.status.AuthURL = *n.BrowseToURL
			changed = true
		}
		if m.status.State != StateRunning && m.status.State != StateNeedsLogin {
			m.status.State = StateNeedsLogin
			changed = true
		}
	}

	if n.SelfChange != nil {
		if dns := strings.TrimSuffix(n.SelfChange.Name, "."); dns != "" && m.status.DNSName != dns {
			m.status.DNSName = dns
			changed = true
		}
		for _, pfx := range n.SelfChange.Addresses {
			addr := pfx.Addr()
			if addr.Is4() {
				if s := addr.String(); m.status.SelfIP != s {
					m.status.SelfIP = s
					changed = true
				}
				break
			}
		}
	}

	if n.State != nil {
		switch *n.State {
		case ipn.Running:
			if m.status.State != StateRunning {
				m.status.State = StateRunning
				m.status.AuthURL = ""
				m.status.LastError = ""
				changed = true
			}
			if m.status.SelfIP == "" || m.status.TailnetName == "" {
				needMetadata = true
			}
		case ipn.NeedsLogin:
			if m.status.State != StateNeedsLogin {
				m.status.State = StateNeedsLogin
				m.status.LastError = ""
				changed = true
			}
		case ipn.NeedsMachineAuth:
			m.status.State = StateNeedsLogin
			m.status.LastError = "Device requires approval in your Tailscale admin console."
			changed = true
		case ipn.Starting, ipn.Stopped, ipn.NoState:
			next := StateStarting
			if m.status.AuthURL != "" {
				next = StateNeedsLogin
			}
			if m.status.State != next {
				m.status.State = next
				changed = true
			}
		}
	}

	if changed {
		m.broadcastLocked()
	}
	if prevState != StateRunning && m.status.State == StateRunning {
		becameRunning = true
		target = m.target
		transport = m.transport
	}
	m.mu.Unlock()

	if becameRunning && target != nil && transport != nil {
		go m.prewarmTarget(target, transport)
	}
	if needMetadata {
		go m.refreshStatus(ctx, lc)
	}
}

func (m *Manager) refreshStatus(ctx context.Context, lc *local.Client) {
	qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	st, err := lc.StatusWithoutPeers(qctx)
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		m.mu.Lock()
		if m.status.LastError != err.Error() {
			m.status.LastError = err.Error()
			m.broadcastLocked()
		}
		m.mu.Unlock()
		return
	}
	m.applyIPNStatus(st)
}

func (m *Manager) applyIPNStatus(st *ipnstate.Status) {
	if st == nil {
		return
	}
	var becameRunning bool
	var target *url.URL
	var transport *http.Transport

	m.mu.Lock()
	prev := m.status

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

	if m.status != prev {
		m.broadcastLocked()
	}
	if prev.State != StateRunning && m.status.State == StateRunning {
		becameRunning = true
		target = m.target
		transport = m.transport
	}
	m.mu.Unlock()

	if becameRunning && target != nil && transport != nil {
		go m.prewarmTarget(target, transport)
	}
}

// prewarmTarget opens a keep-alive connection to the upstream Sumi server as soon as tsnet
// reaches Running so the WireGuard peer handshake and TLS negotiation finish in parallel with WKWebView.
func (m *Manager) prewarmTarget(target *url.URL, transport *http.Transport) {
	if target == nil || transport == nil {
		return
	}
	key := target.String()
	m.mu.Lock()
	if m.prewarmed == key {
		m.mu.Unlock()
		return
	}
	m.prewarmed = key
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	probeURL := *target
	probeURL.Path = singleJoiningSlash(target.Path, "/api/v1/health")
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, probeURL.String(), nil)
	if err != nil {
		return
	}
	client := &http.Client{Transport: transport}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	_ = resp.Body.Close()
}

func (m *Manager) newProxyServer(dial dialFunc) (*http.Server, *http.Transport) {
	transport := &http.Transport{
		DialContext:           dial,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          32,
		MaxIdleConnsPerHost:   16,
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
	}, transport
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
