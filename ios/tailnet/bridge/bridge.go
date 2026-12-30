package bridge

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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

	defaultTSNetDialTimeout       = 10 * time.Second
	defaultOfflinePeerDialTimeout = 3 * time.Second
	defaultRecoveryProbeTimeout   = 4 * time.Second
	defaultRestartCooldown        = 20 * time.Second

	proxyErrorHeader            = "X-Sumi-Proxy-Error"
	proxyErrorPeerOffline       = "peer_offline"
	proxyErrorDialTimeout       = "dial_timeout"
	proxyErrorConnectionRefused = "connection_refused"
	proxyErrorGeneric           = "proxy_error"
)

var (
	errTargetPeerOffline   = errors.New("tailnet peer is offline")
	errUpstreamDialTimeout = errors.New("timed out connecting to upstream over tailnet")
)

// StartupMetrics records timing and route diagnostics for the current Tailnet session.
type StartupMetrics struct {
	SrvStartMs        int64  `json:"srv_start_ms,omitempty"`
	ControlReadyMs    int64  `json:"control_ready_ms,omitempty"`
	DirectRaceMs      int64  `json:"direct_race_ms,omitempty"`
	DirectWinner      bool   `json:"direct_winner,omitempty"`
	Route             string `json:"route,omitempty"`
	NetmapCacheFound  bool   `json:"netmap_cache_found,omitempty"`
	SystemProxy       string `json:"system_proxy,omitempty"`
	AssetCacheHits    int64  `json:"asset_cache_hits,omitempty"`
	AssetCacheEntries int    `json:"asset_cache_entries,omitempty"`
}

// Status describes the current embedded Tailnet and local proxy state.
type Status struct {
	State       string          `json:"state"`
	DirectReady bool            `json:"direct_ready,omitempty"`
	SelfIP      string          `json:"self_ip,omitempty"`
	DNSName     string          `json:"dns_name,omitempty"`
	TailnetName string          `json:"tailnet_name,omitempty"`
	AuthURL     string          `json:"auth_url,omitempty"`
	ProxyURL    string          `json:"proxy_url,omitempty"`
	TargetURL   string          `json:"target_url,omitempty"`
	LastError   string          `json:"last_error,omitempty"`
	Metrics     *StartupMetrics `json:"metrics,omitempty"`
}

// TargetResult is returned by SetTarget.
type TargetResult struct {
	OK        bool   `json:"ok"`
	ProxyURL  string `json:"proxy_url,omitempty"`
	TargetURL string `json:"target_url,omitempty"`
	Error     string `json:"error,omitempty"`
}

type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

type origPathKey struct{}
type recoveryProbeKey struct{}

func isRecoveryProbe(ctx context.Context) bool {
	v, _ := ctx.Value(recoveryProbeKey{}).(bool)
	return v
}

// mergeDialContext cancels when either request ctx or manager watchCtx is canceled,
// so in-flight tsnet dials unblock immediately when tsnet restarts in-place.
func mergeDialContext(reqCtx, watchCtx context.Context) (context.Context, context.CancelFunc) {
	if watchCtx == nil {
		return reqCtx, func() {}
	}
	ctx, cancel := context.WithCancel(reqCtx)
	stop := context.AfterFunc(watchCtx, cancel)
	return ctx, func() {
		stop()
		cancel()
	}
}

// Manager owns the user-space tsnet.Server and the loopback HTTP reverse proxy.
type Manager struct {
	mu        sync.RWMutex
	startGen  uint64
	starting  bool
	srv       *tsnet.Server
	dialTSNet dialFunc // optional test hook overriding srv.Dial
	lc        *local.Client
	stateDir  string
	hostname  string
	authKey   string

	listener   net.Listener
	httpSrv    *http.Server
	transport  *http.Transport
	proxyURL   string
	proxyAlive atomic.Bool
	target     *url.URL
	cache      *assetCache

	watchCtx    context.Context
	cancelWatch context.CancelFunc
	status      Status
	notifyCh    chan struct{}
	prewarmed   string

	// Recovery state for self-healing defunct tsnet sockets after suspension or network drops.
	recovering    bool
	lastRecoverAt time.Time
	lastRestartAt time.Time

	// Optional overrides for deterministic unit tests.
	peerOfflineCheck               func(ctx context.Context, host string) bool
	tsnetDialTimeoutOverride       time.Duration
	offlinePeerDialTimeoutOverride time.Duration
	recoveryProbeTimeoutOverride   time.Duration
	restartCooldownOverride        time.Duration

	// Direct-race state: when the target is directly reachable (e.g. home Wi-Fi or system VPN),
	// traffic bypasses tsnet startup latency while tsnet warms up in the background as failover.
	directOK     bool
	directTarget string
	directRaced  string

	// Startup diagnostics.
	startAt          time.Time
	srvStartMs       int64
	controlReadyMs   int64
	directRaceMs     int64
	directWinner     bool
	netmapCacheFound bool
}

// NewManager creates an idle Manager.
func NewManager() *Manager {
	return &Manager{
		status:   Status{State: StateStopped},
		notifyCh: make(chan struct{}),
	}
}

// broadcastLocked wakes all WaitReady and dialUpstream callers. Caller must hold m.mu.
func (m *Manager) broadcastLocked() {
	if m.notifyCh != nil {
		close(m.notifyCh)
	}
	m.notifyCh = make(chan struct{})
}

func (m *Manager) snapshotStatusLocked() Status {
	st := m.status
	if st.State != StateStopped {
		route := "starting"
		if m.directOK && m.target != nil && m.directTarget == m.target.String() {
			route = "direct"
		} else if st.State == StateRunning {
			route = "tsnet"
		}
		st.Metrics = &StartupMetrics{
			SrvStartMs:        m.srvStartMs,
			ControlReadyMs:    m.controlReadyMs,
			DirectRaceMs:      m.directRaceMs,
			DirectWinner:      m.directWinner,
			Route:             route,
			NetmapCacheFound:  m.netmapCacheFound,
			SystemProxy:       currentSystemProxyLabel(),
			AssetCacheHits:    m.cache.Hits(),
			AssetCacheEntries: m.cache.Entries(),
		}
	}
	return st
}

// Start boots the loopback reverse proxy immediately (0ms) and starts the embedded tsnet node
// asynchronously in the background so WKWebView can load cached static assets in parallel.
// Calling Start while already starting or running returns the current status.
func (m *Manager) Start(stateDir, hostname, authKey string) (Status, error) {
	initSystemProxyHook()

	m.mu.Lock()
	if m.srv != nil || m.starting {
		st := m.snapshotStatusLocked()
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

	// Bind and serve the loopback listener immediately so proxyURL is live at 0ms.
	ln, proxyURL, err := listenLoopback(PreferredProxyPort)
	if err != nil {
		m.status = Status{State: StateError, LastError: err.Error()}
		m.broadcastLocked()
		m.mu.Unlock()
		return Status{State: StateError, LastError: err.Error()}, err
	}

	cache, _ := newAssetCache(filepath.Join(stateDir, "http-cache"))
	watchCtx, cancelWatch := context.WithCancel(context.Background())
	httpSrv, transport := m.newProxyServer(m.dialUpstream)

	m.startGen++
	gen := m.startGen
	m.starting = true
	m.stateDir = stateDir
	m.hostname = hostname
	m.authKey = strings.TrimSpace(authKey)
	m.listener = ln
	m.httpSrv = httpSrv
	m.transport = transport
	m.proxyURL = proxyURL
	m.proxyAlive.Store(true)
	m.cache = cache
	m.watchCtx = watchCtx
	m.cancelWatch = cancelWatch
	m.prewarmed = ""
	m.directOK = false
	m.directTarget = ""
	m.directRaced = ""

	m.startAt = time.Now()
	m.srvStartMs = 0
	m.controlReadyMs = 0
	m.directRaceMs = 0
	m.directWinner = false
	m.netmapCacheFound = hasNetmapCache(stateDir)

	m.status = Status{
		State:    StateStarting,
		ProxyURL: proxyURL,
	}
	target := m.target
	if target != nil {
		m.status.TargetURL = target.String()
	}
	st := m.snapshotStatusLocked()
	m.broadcastLocked()
	m.mu.Unlock()

	go func() {
		_ = httpSrv.Serve(ln)
		m.proxyAlive.Store(false)
	}()

	if target != nil {
		go m.raceDirect(gen, watchCtx, target)
	}
	go m.bootTSNet(gen, watchCtx, stateDir, hostname, strings.TrimSpace(authKey))

	return st, nil
}

func (m *Manager) bootTSNet(gen uint64, watchCtx context.Context, stateDir, hostname, authKey string) {
	srvStartBegin := time.Now()
	srv := &tsnet.Server{
		Dir:       stateDir,
		Hostname:  hostname,
		AuthKey:   authKey,
		Ephemeral: false,
		Logf:      func(string, ...any) {},
		UserLogf:  func(string, ...any) {},
	}
	if err := srv.Start(); err != nil {
		m.mu.Lock()
		if m.startGen != gen {
			m.mu.Unlock()
			return
		}
		m.starting = false
		m.status.State = StateError
		m.status.LastError = err.Error()
		m.broadcastLocked()
		m.mu.Unlock()
		return
	}

	lc, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		m.mu.Lock()
		if m.startGen != gen {
			m.mu.Unlock()
			return
		}
		m.starting = false
		m.status.State = StateError
		m.status.LastError = err.Error()
		m.broadcastLocked()
		m.mu.Unlock()
		return
	}

	srvElapsed := time.Since(srvStartBegin).Milliseconds()

	m.mu.Lock()
	if m.startGen != gen || !m.starting {
		// Stop() was called concurrently while srv.Start() was in flight.
		m.mu.Unlock()
		_ = srv.Close()
		return
	}
	m.starting = false
	m.srv = srv
	m.lc = lc
	m.srvStartMs = srvElapsed
	m.broadcastLocked()
	m.mu.Unlock()

	m.watchLoop(watchCtx, lc)
}

// WaitReady blocks until the local proxy is ready to forward upstream traffic
// (either tsnet Running or Direct Race succeeded), or until a terminal state
// (needs_login with auth URL or error, error, stopped) or timeoutMs elapses.
func (m *Manager) WaitReady(timeoutMs int) Status {
	if timeoutMs <= 0 {
		return m.Status()
	}
	timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timer.Stop()

	for {
		m.mu.RLock()
		st := m.snapshotStatusLocked()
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
	if st.DirectReady {
		return true
	}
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
	m.proxyAlive.Store(true)
	go func() {
		_ = httpSrv.Serve(ln)
		m.proxyAlive.Store(false)
	}()
	return proxyURL, nil
}

// Status returns a snapshot of the current Tailnet status.
func (m *Manager) Status() Status {
	m.mu.RLock()
	st := m.snapshotStatusLocked()
	m.mu.RUnlock()
	return st
}

// SetTarget sets the upstream Sumi server URL forwarded by the local loopback proxy.
// It may be called before or during Start so direct race and prewarm can begin immediately.
func (m *Manager) SetTarget(raw string) TargetResult {
	parsed, err := normalizeTargetURL(raw)
	if err != nil {
		return TargetResult{OK: false, Error: err.Error()}
	}

	m.mu.Lock()
	prevTarget := ""
	if m.target != nil {
		prevTarget = m.target.String()
	}
	nextTarget := parsed.String()
	m.target = parsed
	m.status.TargetURL = nextTarget
	if prevTarget != nextTarget {
		m.directOK = false
		m.directTarget = ""
		m.directRaced = ""
		m.status.DirectReady = false
		m.prewarmed = ""
	}
	proxyURL := m.proxyURL
	isRunning := m.status.State == StateRunning
	transport := m.transport
	watchCtx := m.watchCtx
	gen := m.startGen
	m.mu.Unlock()

	if watchCtx != nil {
		go m.raceDirect(gen, watchCtx, parsed)
	}
	if isRunning && transport != nil {
		go m.prewarmTarget(parsed, transport)
	}

	if proxyURL == "" {
		return TargetResult{
			OK:        true,
			TargetURL: nextTarget,
		}
	}
	return TargetResult{
		OK:        true,
		ProxyURL:  proxyURL,
		TargetURL: nextTarget,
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
	m.startGen++
	m.starting = false
	cancelWatch := m.cancelWatch
	m.cancelWatch = nil
	m.watchCtx = nil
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
	m.proxyAlive.Store(false)
	m.prewarmed = ""
	m.directOK = false
	m.directTarget = ""
	m.directRaced = ""
	m.recovering = false
	m.lastRecoverAt = time.Time{}
	m.lastRestartAt = time.Time{}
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

// Resume refreshes upstream connectivity after iOS returns from background suspension
// or switches network interfaces (e.g. Wi-Fi <-> Cellular). It verifies and self-heals
// the loopback proxy listener if iOS reclaimed it, evicts stale pooled sockets, refreshes
// tsnet status, re-probes direct reachability, and auto-restarts tsnet if its sockets
// went defunct during suspension.
func (m *Manager) Resume() Status {
	m.mu.Lock()
	if m.status.State == StateStopped {
		st := m.snapshotStatusLocked()
		m.mu.Unlock()
		return st
	}
	gen := m.startGen
	watchCtx := m.watchCtx
	lc := m.lc
	target := m.target
	transport := m.transport
	ln := m.listener
	isRunning := m.status.State == StateRunning
	m.prewarmed = ""
	m.directRaced = ""
	m.mu.Unlock()

	// 1. iOS can reclaim listening sockets (SO_DEFUNCT) while suspended. Verify the
	//    loopback proxy is actually accepting connections; if not, rebind on the same port.
	if !m.isListenerAccepting(ln) {
		m.rebindProxyListener(gen)
		m.mu.RLock()
		transport = m.transport
		m.mu.RUnlock()
	}

	// 2. Evict all idle pooled TCP sockets from before suspension.
	if transport != nil {
		transport.CloseIdleConnections()
	}
	if lc != nil && watchCtx != nil {
		go m.refreshStatus(watchCtx, lc)
	}
	if target != nil && watchCtx != nil {
		go m.probeDirect(gen, watchCtx, target, true)
	}
	if isRunning && target != nil && transport != nil && watchCtx != nil {
		m.triggerRecovery(gen, true)
	}
	return m.Status()
}

func (m *Manager) isListenerAccepting(ln net.Listener) bool {
	if ln == nil || !m.proxyAlive.Load() {
		return false
	}
	conn, err := net.DialTimeout("tcp4", ln.Addr().String(), 150*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func (m *Manager) rebindProxyListener(gen uint64) {
	m.mu.Lock()
	if m.startGen != gen || m.status.State == StateStopped {
		m.mu.Unlock()
		return
	}
	oldSrv := m.httpSrv
	oldTr := m.transport
	oldLn := m.listener
	m.mu.Unlock()

	if oldTr != nil {
		oldTr.CloseIdleConnections()
	}
	if oldSrv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		_ = oldSrv.Shutdown(ctx)
		cancel()
	}
	if oldLn != nil {
		_ = oldLn.Close()
	}

	ln, proxyURL, err := listenLoopback(PreferredProxyPort)
	if err != nil {
		return
	}
	httpSrv, transport := m.newProxyServer(m.dialUpstream)

	m.mu.Lock()
	if m.startGen != gen || m.status.State == StateStopped {
		m.mu.Unlock()
		_ = ln.Close()
		return
	}
	m.listener = ln
	m.httpSrv = httpSrv
	m.transport = transport
	m.proxyURL = proxyURL
	m.status.ProxyURL = proxyURL
	m.proxyAlive.Store(true)
	m.broadcastLocked()
	m.mu.Unlock()

	go func() {
		_ = httpSrv.Serve(ln)
		m.proxyAlive.Store(false)
	}()
}

// triggerRecovery starts verifyAndRecoverUpstream if tsnet is currently running and no
// recovery probe is already in flight. When force is false (reactive dial failure), it
// debounces probes to at most once every 10 seconds to avoid restart loops when the upstream
// server itself is offline. Returns true if a recovery probe is running (newly started or already active).
func (m *Manager) triggerRecovery(gen uint64, force bool) bool {
	m.mu.Lock()
	if m.startGen != gen || m.starting || m.status.State != StateRunning || m.target == nil || m.transport == nil || m.watchCtx == nil {
		already := m.recovering
		m.mu.Unlock()
		return already
	}
	if m.recovering {
		m.mu.Unlock()
		return true
	}
	if !force && !m.lastRecoverAt.IsZero() && time.Since(m.lastRecoverAt) < 10*time.Second {
		m.mu.Unlock()
		return false
	}
	m.recovering = true
	m.lastRecoverAt = time.Now()
	watchCtx := m.watchCtx
	target := m.target
	transport := m.transport
	m.mu.Unlock()

	go m.verifyAndRecoverUpstream(gen, watchCtx, target, transport)
	return true
}

func (m *Manager) tsnetDialTimeout() time.Duration {
	m.mu.RLock()
	d := m.tsnetDialTimeoutOverride
	m.mu.RUnlock()
	if d > 0 {
		return d
	}
	return defaultTSNetDialTimeout
}

func (m *Manager) offlinePeerDialTimeout() time.Duration {
	m.mu.RLock()
	d := m.offlinePeerDialTimeoutOverride
	m.mu.RUnlock()
	if d > 0 {
		return d
	}
	return defaultOfflinePeerDialTimeout
}

func (m *Manager) recoveryProbeTimeout() time.Duration {
	m.mu.RLock()
	d := m.recoveryProbeTimeoutOverride
	m.mu.RUnlock()
	if d > 0 {
		return d
	}
	return defaultRecoveryProbeTimeout
}

func (m *Manager) restartCooldown() time.Duration {
	m.mu.RLock()
	d := m.restartCooldownOverride
	m.mu.RUnlock()
	if d > 0 {
		return d
	}
	return defaultRestartCooldown
}

func isConnectionRefused(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "connection refused")
}

func normalizeHostForPeerLookup(raw string) string {
	h := strings.TrimSpace(raw)
	if h == "" {
		return ""
	}
	if parsedHost, _, err := net.SplitHostPort(h); err == nil {
		h = parsedHost
	}
	h = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	h = strings.TrimSuffix(h, ".")
	return strings.ToLower(h)
}

// isPeerOfflineInStatus returns true only when at least one Tailscale peer matches host
// and every matching peer is reported offline.
func isPeerOfflineInStatus(st *ipnstate.Status, host string) bool {
	host = normalizeHostForPeerLookup(host)
	if st == nil || host == "" {
		return false
	}
	isShortName := !strings.Contains(host, ".") && !strings.Contains(host, ":")
	matched := false
	for _, peer := range st.Peer {
		if peer == nil {
			continue
		}
		peerMatch := false
		dnsName := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(peer.DNSName), "."))
		if dnsName != "" && dnsName == host {
			peerMatch = true
		} else if isShortName {
			if strings.EqualFold(strings.TrimSpace(peer.HostName), host) {
				peerMatch = true
			} else if dnsName != "" {
				if first, _, ok := strings.Cut(dnsName, "."); ok && first == host {
					peerMatch = true
				}
			}
		} else {
			for _, addr := range peer.TailscaleIPs {
				if strings.EqualFold(addr.String(), host) {
					peerMatch = true
					break
				}
			}
		}
		if !peerMatch {
			continue
		}
		if peer.Online {
			return false
		}
		matched = true
	}
	return matched
}

func (m *Manager) isTargetPeerOffline(ctx context.Context, host string) bool {
	host = normalizeHostForPeerLookup(host)
	if host == "" {
		return false
	}
	m.mu.RLock()
	hook := m.peerOfflineCheck
	lc := m.lc
	m.mu.RUnlock()
	if hook != nil {
		return hook(ctx, host)
	}
	if lc == nil {
		return false
	}
	base := ctx
	if base == nil {
		base = context.Background()
	}
	qctx, cancel := context.WithTimeout(base, 500*time.Millisecond)
	st, err := lc.Status(qctx)
	cancel()
	if err != nil || st == nil {
		return false
	}
	return isPeerOfflineInStatus(st, host)
}

func classifyProxyError(err error) (string, int) {
	switch {
	case errors.Is(err, errTargetPeerOffline):
		return proxyErrorPeerOffline, http.StatusServiceUnavailable
	case errors.Is(err, errUpstreamDialTimeout), errors.Is(err, context.DeadlineExceeded):
		return proxyErrorDialTimeout, http.StatusGatewayTimeout
	case isConnectionRefused(err):
		return proxyErrorConnectionRefused, http.StatusBadGateway
	default:
		return proxyErrorGeneric, http.StatusBadGateway
	}
}

// verifyAndRecoverUpstream probes the upstream server after foreground resume or dial failure.
// If the probe succeeds, a warm keep-alive connection is ready for WKWebView;
// if it fails while tsnet claims Running (defunct UDP/DERP sockets after iOS suspension),
// it restarts tsnet.Server in-place without disrupting the loopback proxy origin.
func (m *Manager) verifyAndRecoverUpstream(gen uint64, watchCtx context.Context, target *url.URL, transport *http.Transport) {
	defer func() {
		m.mu.Lock()
		m.recovering = false
		m.broadcastLocked()
		m.mu.Unlock()
	}()

	probeBase := context.WithValue(watchCtx, recoveryProbeKey{}, true)
	ctx, cancel := context.WithTimeout(probeBase, m.recoveryProbeTimeout())
	defer cancel()

	probeURL := *target
	probeURL.Path = singleJoiningSlash(target.Path, "/api/v1/health")
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, probeURL.String(), nil)
	if err != nil {
		return
	}
	resp, err := (&http.Client{Transport: transport}).Do(req)
	if err == nil {
		_ = resp.Body.Close()
		return
	}
	if watchCtx.Err() != nil {
		return
	}
	if isConnectionRefused(err) {
		return
	}
	if m.isTargetPeerOffline(watchCtx, target.Hostname()) {
		return
	}

	m.mu.Lock()
	if m.startGen != gen || m.starting || m.srv == nil || m.directOK || m.stateDir == "" {
		m.mu.Unlock()
		return
	}
	if !m.lastRestartAt.IsZero() && time.Since(m.lastRestartAt) < m.restartCooldown() {
		m.mu.Unlock()
		return
	}
	m.lastRestartAt = time.Now()
	oldSrv := m.srv
	oldCancel := m.cancelWatch
	stateDir := m.stateDir
	hostname := m.hostname
	authKey := m.authKey

	newWatchCtx, newCancel := context.WithCancel(context.Background())
	m.startGen++
	nextGen := m.startGen
	m.starting = true
	m.srv = nil
	m.lc = nil
	m.watchCtx = newWatchCtx
	m.cancelWatch = newCancel
	m.prewarmed = ""
	m.directRaced = ""
	m.status.State = StateStarting
	m.status.LastError = ""
	m.startAt = time.Now()
	m.srvStartMs = 0
	m.controlReadyMs = 0
	m.broadcastLocked()
	m.mu.Unlock()

	if oldCancel != nil {
		oldCancel()
	}
	if oldSrv != nil {
		_ = oldSrv.Close()
	}
	if target != nil {
		go m.probeDirect(nextGen, newWatchCtx, target, false)
	}
	go m.bootTSNet(nextGen, newWatchCtx, stateDir, hostname, authKey)
}

// dialUpstream routes upstream connections through the direct path when Direct Race
// has confirmed direct reachability, or waits for tsnet to reach Running and dials over tsnet.
func (m *Manager) dialUpstream(ctx context.Context, network, addr string) (net.Conn, error) {
	directDialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	waitedRecovery := false

	for {
		m.mu.RLock()
		gen := m.startGen
		directOK := m.directOK && m.target != nil && m.directTarget == m.target.String()
		state := m.status.State
		lastErr := m.status.LastError
		srv := m.srv
		tsDial := m.dialTSNet
		watchCtx := m.watchCtx
		ch := m.notifyCh
		m.mu.RUnlock()

		if directOK {
			conn, err := directDialer.DialContext(ctx, network, addr)
			if err == nil {
				return conn, nil
			}
			if ctx.Err() != nil {
				return nil, err
			}
			// Direct path dropped (e.g. switched from Wi-Fi to cellular); fall back to tsnet.
			m.mu.Lock()
			if m.directOK {
				m.directOK = false
				m.status.DirectReady = false
				m.broadcastLocked()
			}
			m.mu.Unlock()
			continue
		}

		if state == StateRunning && (srv != nil || tsDial != nil) {
			baseDialCtx, cancelBase := mergeDialContext(ctx, watchCtx)
			peerOffline := !isRecoveryProbe(ctx) && m.isTargetPeerOffline(baseDialCtx, addr)
			dialTimeout := m.tsnetDialTimeout()
			if peerOffline {
				dialTimeout = m.offlinePeerDialTimeout()
			}
			dialCtx, cancelDial := context.WithTimeout(baseDialCtx, dialTimeout)
			var conn net.Conn
			var err error
			if tsDial != nil {
				conn, err = tsDial(dialCtx, network, addr)
			} else {
				conn, err = srv.Dial(dialCtx, network, addr)
			}
			dialTimedOut := dialCtx.Err() == context.DeadlineExceeded && baseDialCtx.Err() == nil
			cancelDial()
			cancelBase()
			if err == nil {
				return conn, nil
			}
			if ctx.Err() != nil {
				return nil, err
			}
			if isRecoveryProbe(ctx) {
				return nil, err
			}
			// If tsnet is restarting in-place (e.g. verifyAndRecoverUpstream after iOS
			// background suspension) or Direct Race just succeeded, loop and wait for recovery.
			m.mu.RLock()
			restarting := m.startGen != gen || m.starting || m.status.State == StateStarting ||
				(m.directOK && m.target != nil && m.directTarget == m.target.String())
			m.mu.RUnlock()
			if restarting {
				continue
			}
			if isConnectionRefused(err) {
				return nil, err
			}
			if peerOffline || m.isTargetPeerOffline(ctx, addr) {
				return nil, fmt.Errorf("%w: %v", errTargetPeerOffline, err)
			}
			// If a dial fails while tsnet claims Running, trigger/await a recovery probe once
			// so transient defunct sockets after iOS suspension heal transparently instead of 502.
			if !waitedRecovery && m.triggerRecovery(gen, false) {
				waitedRecovery = true
				for {
					m.mu.RLock()
					restarted := m.startGen != gen || m.starting || m.status.State == StateStarting ||
						(m.directOK && m.target != nil && m.directTarget == m.target.String())
					stillProbing := m.recovering
					waitCh := m.notifyCh
					m.mu.RUnlock()
					if restarted {
						break
					}
					if !stillProbing {
						if dialTimedOut {
							return nil, fmt.Errorf("%w: %v", errUpstreamDialTimeout, err)
						}
						return nil, err
					}
					select {
					case <-waitCh:
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				continue
			}
			if dialTimedOut {
				return nil, fmt.Errorf("%w: %v", errUpstreamDialTimeout, err)
			}
			return nil, err
		}
		if state == StateNeedsLogin {
			return nil, errors.New("tailnet sign-in required")
		}
		if state == StateError {
			if lastErr != "" {
				return nil, errors.New(lastErr)
			}
			return nil, errors.New("tailnet failed to start")
		}
		if state == StateStopped {
			return nil, errors.New("tailnet stopped")
		}

		select {
		case <-ch:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// raceDirect probes whether target is directly reachable (e.g. LAN Wi-Fi or system VPN)
// without waiting for tsnet controlplane/DERP startup.
func (m *Manager) raceDirect(gen uint64, watchCtx context.Context, target *url.URL) {
	m.probeDirect(gen, watchCtx, target, false)
}

func (m *Manager) probeDirect(gen uint64, watchCtx context.Context, target *url.URL, clearOnFail bool) {
	if target == nil || watchCtx == nil {
		return
	}
	targetKey := target.String()

	m.mu.Lock()
	if m.startGen != gen || (!clearOnFail && m.directRaced == targetKey) {
		m.mu.Unlock()
		return
	}
	m.directRaced = targetKey
	m.mu.Unlock()

	clearDirect := func() {
		if !clearOnFail {
			return
		}
		m.mu.Lock()
		if m.startGen == gen && m.directOK && m.directTarget == targetKey {
			m.directOK = false
			m.status.DirectReady = false
			m.broadcastLocked()
		}
		m.mu.Unlock()
	}

	begin := time.Now()
	probeCtx, cancel := context.WithTimeout(watchCtx, 650*time.Millisecond)
	defer cancel()

	directTr := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout: 450 * time.Millisecond,
		}).DialContext,
		Proxy:               nil, // True direct reachability check only.
		DisableKeepAlives:   true,
		TLSHandshakeTimeout: 450 * time.Millisecond,
	}
	defer directTr.CloseIdleConnections()

	probeURL := *target
	probeURL.Path = singleJoiningSlash(target.Path, "/api/v1/health")
	req, err := http.NewRequestWithContext(probeCtx, http.MethodHead, probeURL.String(), nil)
	if err != nil {
		clearDirect()
		return
	}
	resp, err := (&http.Client{Transport: directTr}).Do(req)
	if err != nil {
		clearDirect()
		return
	}
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		clearDirect()
		return
	}

	elapsed := time.Since(begin).Milliseconds()

	m.mu.Lock()
	if m.startGen != gen || m.target == nil || m.target.String() != targetKey {
		m.mu.Unlock()
		return
	}
	m.directOK = true
	m.directTarget = targetKey
	m.status.DirectReady = true
	m.directRaceMs = elapsed
	if m.status.State != StateRunning {
		m.directWinner = true
	}
	m.broadcastLocked()
	m.mu.Unlock()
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
				if m.controlReadyMs == 0 && !m.startAt.IsZero() {
					m.controlReadyMs = time.Since(m.startAt).Milliseconds()
				}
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
		if !m.netmapCacheFound && m.stateDir != "" {
			m.netmapCacheFound = hasNetmapCache(m.stateDir)
		}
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
		if m.controlReadyMs == 0 && !m.startAt.IsZero() {
			m.controlReadyMs = time.Since(m.startAt).Milliseconds()
		}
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
		if !m.netmapCacheFound && m.stateDir != "" {
			m.netmapCacheFound = hasNetmapCache(m.stateDir)
		}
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

	ctx, cancel := context.WithTimeout(context.WithValue(context.Background(), recoveryProbeKey{}, true), 4*time.Second)
	defer cancel()
	if m.isTargetPeerOffline(ctx, target.Hostname()) {
		return
	}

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

// revalidateAsset refreshes a non-immutable cached asset (like index.html) in the background
// once upstream connectivity is available.
func (m *Manager) revalidateAsset(target *url.URL, reqPath, etag string) {
	if target == nil {
		return
	}
	m.mu.RLock()
	cache := m.cache
	transport := m.transport
	watchCtx := m.watchCtx
	m.mu.RUnlock()
	if cache == nil || transport == nil {
		return
	}
	targetOrigin := target.Scheme + "://" + target.Host
	key := cacheKey(targetOrigin, reqPath)
	if !cache.beginRevalidate(key) {
		return
	}
	defer cache.endRevalidate(key)

	parentCtx := watchCtx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(parentCtx, 15*time.Second)
	defer cancel()

	fetchURL := *target
	if target.Path != "" && target.Path != "/" {
		fetchURL.Path = singleJoiningSlash(target.Path, reqPath)
	} else {
		fetchURL.Path = reqPath
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fetchURL.String(), nil)
	if err != nil {
		return
	}
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	resp, err := (&http.Client{Transport: transport}).Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(resp.Header.Values("Set-Cookie")) > 0 {
		return
	}
	if !isSafeToCacheResponse(reqPath, resp.Header.Get("Content-Type"), resp.Header.Get("Content-Encoding")) {
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxCacheEntryBytes+1))
	if err != nil || len(body) == 0 || len(body) > maxCacheEntryBytes {
		return
	}
	_, immutable := isCacheablePath(reqPath)
	_ = cache.Put(
		targetOrigin,
		reqPath,
		resp.Header.Get("Content-Type"),
		resp.Header.Get("ETag"),
		resp.Header.Get("Cache-Control"),
		immutable,
		body,
	)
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
			cache := m.cache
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

			// Tee cacheable static GET responses to the local disk cache.
			if cache != nil && target != nil && resp.Request != nil &&
				resp.Request.Method == http.MethodGet &&
				resp.StatusCode == http.StatusOK &&
				len(resp.Header.Values("Set-Cookie")) == 0 &&
				(resp.ContentLength < 0 || resp.ContentLength <= maxCacheEntryBytes) {
				origPath, _ := resp.Request.Context().Value(origPathKey{}).(string)
				if origPath == "" {
					origPath = resp.Request.URL.Path
				}
				if cacheable, immutable := isCacheablePath(origPath); cacheable {
					targetOrigin := target.Scheme + "://" + target.Host
					contentType := resp.Header.Get("Content-Type")
					if !isSafeToCacheResponse(origPath, contentType, resp.Header.Get("Content-Encoding")) {
						return nil
					}
					etag := resp.Header.Get("ETag")
					cacheControl := resp.Header.Get("Cache-Control")
					resp.Body = newCachingReadCloser(resp.Body, maxCacheEntryBytes, func(body []byte) {
						_ = cache.Put(targetOrigin, origPath, contentType, etag, cacheControl, immutable, body)
					})
					if !immutable {
						resp.Header.Set("Cache-Control", "no-cache")
					}
					resp.Header.Set("X-Sumi-Cache", "MISS")
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			code, status := classifyProxyError(err)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set(proxyErrorHeader, code)
			w.WriteHeader(status)
			_, _ = fmt.Fprintf(w, "tailnet proxy error: %v", err)
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.mu.RLock()
		target := m.target
		cache := m.cache
		m.mu.RUnlock()
		if target == nil {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("tailnet target not configured"))
			return
		}

		// Serve cached static frontend assets immediately from disk (0ms, no tunnel wait).
		if cache != nil &&
			r.Method == http.MethodGet &&
			r.Header.Get("Upgrade") == "" &&
			!strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
			if cacheable, immutable := isCacheablePath(r.URL.Path); cacheable {
				targetOrigin := target.Scheme + "://" + target.Host
				if asset, ok := cache.Get(targetOrigin, r.URL.Path); ok {
					serveCachedAsset(w, asset)
					if !immutable {
						go m.revalidateAsset(target, r.URL.Path, asset.Meta.ETag)
					}
					return
				}
			}
		}

		req := r.WithContext(context.WithValue(r.Context(), origPathKey{}, r.URL.Path))
		proxy.ServeHTTP(w, req)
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
