package computer

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestNormalizeHTTPProxy(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   ", ""},
		{"http://127.0.0.1:7890", "http://127.0.0.1:7890"},
		{"HTTP://127.0.0.1:7890/", "http://127.0.0.1:7890"},
		{"https://proxy.example.com:8443", "https://proxy.example.com:8443"},
		{"socks5://127.0.0.1:7891", "socks5://127.0.0.1:7891"},
		{"socks5h://127.0.0.1:7891/", "socks5h://127.0.0.1:7891"},
	}
	for _, tc := range valid {
		got, err := NormalizeHTTPProxy(tc.in)
		if err != nil {
			t.Fatalf("NormalizeHTTPProxy(%q) unexpected error: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("NormalizeHTTPProxy(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	invalid := []string{
		"127.0.0.1:7890",
		"ftp://127.0.0.1:21",
		"http://",
		"http://127.0.0.1:7890/path",
		"http://127.0.0.1:7890?a=1",
		"http://127.0.0.1:7890#frag",
	}
	for _, in := range invalid {
		if got, err := NormalizeHTTPProxy(in); err == nil {
			t.Fatalf("NormalizeHTTPProxy(%q) = %q, expected error", in, got)
		}
	}
}

func TestApplyHTTPProxyEnv(t *testing.T) {
	base := []string{"PATH=/usr/bin", "NO_PROXY=internal.corp,localhost"}
	got := applyHTTPProxyEnv(base, "http://127.0.0.1:7890")
	if v := getEnv(got, "HTTP_PROXY"); v != "http://127.0.0.1:7890" {
		t.Fatalf("HTTP_PROXY = %q", v)
	}
	if v := getEnv(got, "HTTPS_PROXY"); v != "http://127.0.0.1:7890" {
		t.Fatalf("HTTPS_PROXY = %q", v)
	}
	if v := getEnv(got, "http_proxy"); v != "http://127.0.0.1:7890" {
		t.Fatalf("http_proxy = %q", v)
	}
	if v := getEnv(got, "https_proxy"); v != "http://127.0.0.1:7890" {
		t.Fatalf("https_proxy = %q", v)
	}
	if v := getEnv(got, "ALL_PROXY"); v != "" {
		t.Fatalf("unexpected ALL_PROXY for http scheme: %q", v)
	}
	noProxy := getEnv(got, "NO_PROXY")
	for _, want := range []string{"internal.corp", "127.0.0.1", "localhost", "::1"} {
		if !strings.Contains(noProxy, want) {
			t.Fatalf("NO_PROXY = %q, missing %q", noProxy, want)
		}
	}
	if strings.Count(strings.ToLower(noProxy), "localhost") != 1 {
		t.Fatalf("NO_PROXY has duplicate localhost: %q", noProxy)
	}

	socks := applyHTTPProxyEnv([]string{"PATH=/usr/bin"}, "socks5://127.0.0.1:7891")
	if v := getEnv(socks, "ALL_PROXY"); v != "socks5://127.0.0.1:7891" {
		t.Fatalf("ALL_PROXY = %q", v)
	}
	if v := getEnv(socks, "all_proxy"); v != "socks5://127.0.0.1:7891" {
		t.Fatalf("all_proxy = %q", v)
	}
}

type stubProxyDriver struct {
	closed bool
}

func (s *stubProxyDriver) RunTurn(context.Context, driver.TurnInput) (driver.TurnResult, error) {
	return driver.TurnResult{}, nil
}
func (s *stubProxyDriver) Steer(string) bool   { return false }
func (s *stubProxyDriver) ResetSession() error { return nil }
func (s *stubProxyDriver) Close() error {
	s.closed = true
	return nil
}

func TestDaemonSetHTTPProxyRecyclesIdleAndFlagsBusy(t *testing.T) {
	rebuilds := 0
	d := NewDaemon(Config{
		DataDir: t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
			rebuilds++
			return &stubProxyDriver{}, nil
		},
	}, nil)

	idleDrv := &stubProxyDriver{}
	busyDrv := &stubProxyDriver{}
	idleAg := &hostedAgent{
		homeDir:   t.TempDir(),
		workDir:   t.TempDir(),
		memoryDir: t.TempDir(),
		spec:      protocol.AssignedAgentSpec{MemberID: "idle-1"},
		drv:       idleDrv,
	}
	busyAg := &hostedAgent{
		homeDir:   t.TempDir(),
		workDir:   t.TempDir(),
		memoryDir: t.TempDir(),
		spec:      protocol.AssignedAgentSpec{MemberID: "busy-1"},
		drv:       busyDrv,
		busy:      true,
	}
	d.agents["idle-1"] = idleAg
	d.agents["busy-1"] = busyAg

	if err := d.SetHTTPProxy("http://127.0.0.1:7890"); err != nil {
		t.Fatalf("SetHTTPProxy: %v", err)
	}
	if !idleDrv.closed {
		t.Fatal("expected idle driver to be closed immediately")
	}
	if rebuilds != 1 {
		t.Fatalf("expected 1 rebuild for idle agent, got %d", rebuilds)
	}
	if busyDrv.closed {
		t.Fatal("busy driver must not be closed mid-turn")
	}
	if !busyAg.staleEnv {
		t.Fatal("expected busy agent to be flagged staleEnv")
	}

	env := d.agentEnv(idleAg, domain.DriverACP, domain.ACPProviderAgy)
	if v := getEnv(env, "HTTP_PROXY"); v != "http://127.0.0.1:7890" {
		t.Fatalf("agentEnv HTTP_PROXY = %q, want http://127.0.0.1:7890", v)
	}

	// Simulate busy turn ending and next agent-loop iteration calling replaceStaleSidecar.
	busyAg.busy = false
	d.replaceStaleSidecar(busyAg)
	if !busyDrv.closed {
		t.Fatal("expected busy driver to be closed once turn finished")
	}
	if busyAg.staleEnv {
		t.Fatal("expected staleEnv to be cleared after rebuild")
	}
	if rebuilds != 2 {
		t.Fatalf("expected 2 total rebuilds, got %d", rebuilds)
	}
}

func TestDaemonSetHTTPProxyResetsBreakerAndWakesPausedAgent(t *testing.T) {
	d := NewDaemon(Config{
		DataDir: t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
			return &stubProxyDriver{}, nil
		},
	}, nil)

	pausedAg := &hostedAgent{
		homeDir:        t.TempDir(),
		workDir:        t.TempDir(),
		memoryDir:      t.TempDir(),
		spec:           protocol.AssignedAgentSpec{MemberID: "paused-1"},
		drv:            &stubProxyDriver{},
		paused:         true,
		failStreak:     3,
		lastFailDetail: "context deadline exceeded",
		probeDelay:     10 * time.Minute,
		probeTimer:     time.AfterFunc(time.Hour, func() {}),
	}
	retryingAg := &hostedAgent{
		homeDir:    t.TempDir(),
		workDir:    t.TempDir(),
		memoryDir:  t.TempDir(),
		spec:       protocol.AssignedAgentSpec{MemberID: "retry-1"},
		drv:        &stubProxyDriver{},
		failStreak: 1,
		retryTimer: time.AfterFunc(time.Hour, func() {}),
	}
	d.agents["paused-1"] = pausedAg
	d.agents["retry-1"] = retryingAg
	defer func() {
		if pausedAg.probeTimer != nil {
			pausedAg.probeTimer.Stop()
		}
		if retryingAg.retryTimer != nil {
			retryingAg.retryTimer.Stop()
		}
	}()

	wsCh := make(chan protocol.Envelope, 8)
	d.wsSendCh = wsCh

	if err := d.SetHTTPProxy("http://127.0.0.1:7890"); err != nil {
		t.Fatalf("SetHTTPProxy: %v", err)
	}
	if pausedAg.paused || pausedAg.failStreak != 0 || pausedAg.probeTimer != nil {
		t.Fatalf("expected paused agent breaker reset, got paused=%v failStreak=%d timer=%v", pausedAg.paused, pausedAg.failStreak, pausedAg.probeTimer)
	}
	if retryingAg.failStreak != 0 || retryingAg.retryTimer != nil {
		t.Fatalf("expected retrying agent breaker reset, got failStreak=%d timer=%v", retryingAg.failStreak, retryingAg.retryTimer)
	}

	seenIdle := map[string]bool{}
	for len(wsCh) > 0 {
		env := <-wsCh
		if env.AgentState != nil && env.AgentState.RuntimeState == domain.RuntimeIdle {
			seenIdle[env.AgentState.AgentMemberID] = true
		}
	}
	if !seenIdle["paused-1"] || !seenIdle["retry-1"] {
		t.Fatalf("expected idle state reported for recovered agents, got %+v", seenIdle)
	}
}

func TestProbeHTTPProxy(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	if _, err := ProbeHTTPProxy(context.Background(), "http://"+ln.Addr().String()); err != nil {
		t.Fatalf("ProbeHTTPProxy reachable: %v", err)
	}

	// Closed port should fail cleanly.
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen dead: %v", err)
	}
	deadAddr := deadLn.Addr().String()
	_ = deadLn.Close()
	if _, err := ProbeHTTPProxy(context.Background(), "http://"+deadAddr); err == nil {
		t.Fatal("expected ProbeHTTPProxy to fail on closed port")
	}

	if _, err := ProbeHTTPProxy(context.Background(), ""); err == nil {
		t.Fatal("expected ProbeHTTPProxy to reject empty URL")
	}
}

func TestAnnotateNetworkFailure(t *testing.T) {
	ctx := context.Background()
	if got := annotateNetworkFailure(ctx, "invalid api key", "http://127.0.0.1:7890", nil); got != "invalid api key" {
		t.Fatalf("non-network error should stay unchanged, got %q", got)
	}

	gotNoProxy := annotateNetworkFailure(ctx, "agy session/new failed: context deadline exceeded", "", nil)
	if !strings.HasPrefix(gotNoProxy, "network timeout (check network or HTTP Proxy):") {
		t.Fatalf("unexpected no-proxy annotation: %q", gotNoProxy)
	}

	gotDeadProxy := annotateNetworkFailure(ctx, "agy session/new failed: context deadline exceeded", "http://127.0.0.1:7890", func(context.Context, string) (time.Duration, error) {
		return 0, errors.New("connection refused")
	})
	if !strings.HasPrefix(gotDeadProxy, "proxy unreachable (127.0.0.1:7890):") {
		t.Fatalf("unexpected unreachable proxy annotation: %q", gotDeadProxy)
	}

	gotLiveProxy := annotateNetworkFailure(ctx, "agy session/new failed: context deadline exceeded", "http://127.0.0.1:7890", func(context.Context, string) (time.Duration, error) {
		return time.Millisecond, nil
	})
	if !strings.HasPrefix(gotLiveProxy, "network/proxy timeout via 127.0.0.1:7890:") {
		t.Fatalf("unexpected live proxy annotation: %q", gotLiveProxy)
	}
}
