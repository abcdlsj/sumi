package bridge

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

func TestRewriteSetCookie(t *testing.T) {
	got := rewriteSetCookie("sumi_session=abc123; Path=/; HttpOnly; Secure; Domain=mac.tail.ts.net; SameSite=Lax")
	if strings.Contains(strings.ToLower(got), "secure") {
		t.Fatalf("expected Secure to be stripped, got %q", got)
	}
	if strings.Contains(strings.ToLower(got), "domain=") {
		t.Fatalf("expected Domain to be stripped, got %q", got)
	}
	if !strings.Contains(got, "sumi_session=abc123") || !strings.Contains(got, "HttpOnly") || !strings.Contains(got, "SameSite=Lax") {
		t.Fatalf("expected cookie attributes preserved, got %q", got)
	}
}

func TestProxyForwardsCookiesOriginLocationAndSSE(t *testing.T) {
	var seenOrigin, seenReferer, seenHost string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			seenOrigin = r.Header.Get("Origin")
			seenReferer = r.Header.Get("Referer")
			seenHost = r.Host
			w.Header().Add("Set-Cookie", "sumi_session=tok1; Path=/; HttpOnly; Secure; Domain=example.ts.net; SameSite=Lax")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/redirect":
			http.Redirect(w, r, "http://"+r.Host+"/spaces/studio", http.StatusFound)
		case "/events":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, ok := w.(http.Flusher)
			if !ok {
				http.Error(w, "no flusher", http.StatusInternalServerError)
				return
			}
			_, _ = fmt.Fprint(w, "data: hello\n\n")
			flusher.Flush()
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	proxyURL, err := mgr.startProxyOnly(0, dialer.DialContext)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}

	// Before target is set, proxy returns 503.
	resp, err := http.Get(proxyURL + "/api/v1/health")
	if err != nil {
		t.Fatalf("get before target: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 before target, got %d", resp.StatusCode)
	}

	// Set target to upstream.
	res := mgr.SetTarget(upstream.URL)
	if !res.OK || res.ProxyURL != proxyURL {
		t.Fatalf("SetTarget failed: %+v", res)
	}

	// Verify Origin/Referer rewrite and Set-Cookie Secure/Domain stripping.
	req, _ := http.NewRequest(http.MethodGet, proxyURL+"/api/v1/health", nil)
	req.Header.Set("Origin", proxyURL)
	req.Header.Set("Referer", proxyURL+"/spaces/studio")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("proxy health: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != `{"ok":true}` {
		t.Fatalf("unexpected health response: %d %q", resp.StatusCode, string(body))
	}
	if seenOrigin != upstream.URL {
		t.Fatalf("expected Origin %q, got %q", upstream.URL, seenOrigin)
	}
	if seenReferer != upstream.URL+"/spaces/studio" {
		t.Fatalf("expected Referer %q, got %q", upstream.URL+"/spaces/studio", seenReferer)
	}
	if seenHost != strings.TrimPrefix(upstream.URL, "http://") {
		t.Fatalf("expected Host rewritten to upstream, got %q", seenHost)
	}
	cookieHeader := resp.Header.Get("Set-Cookie")
	if strings.Contains(strings.ToLower(cookieHeader), "secure") || strings.Contains(strings.ToLower(cookieHeader), "domain=") {
		t.Fatalf("expected Set-Cookie stripped of Secure/Domain, got %q", cookieHeader)
	}

	// Verify Location redirect rewriting.
	noRedirectClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err = noRedirectClient.Get(proxyURL + "/redirect")
	if err != nil {
		t.Fatalf("proxy redirect: %v", err)
	}
	_ = resp.Body.Close()
	if gotLoc := resp.Header.Get("Location"); gotLoc != proxyURL+"/spaces/studio" {
		t.Fatalf("expected rewritten Location %q, got %q", proxyURL+"/spaces/studio", gotLoc)
	}

	// Verify SSE flushes immediately without waiting for upstream EOF.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, proxyURL+"/events", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("proxy sse: %v", err)
	}
	defer sseResp.Body.Close()
	line, err := bufio.NewReader(sseResp.Body).ReadString('\n')
	if err != nil {
		t.Fatalf("read sse line: %v", err)
	}
	if line != "data: hello\n" {
		t.Fatalf("unexpected sse line: %q", line)
	}
}

func TestNormalizeTargetURL(t *testing.T) {
	u, err := normalizeTargetURL("mac.tail.ts.net:8087/")
	if err != nil {
		t.Fatalf("normalizeTargetURL: %v", err)
	}
	if u.String() != "https://mac.tail.ts.net:8087" {
		t.Fatalf("got %q", u.String())
	}
	if _, err := normalizeTargetURL("ftp://example.com"); err == nil {
		t.Fatal("expected error for ftp scheme")
	}
	if _, err := normalizeTargetURL("   "); err == nil {
		t.Fatal("expected error for empty URL")
	}
}

func TestWaitReadyWakesImmediatelyAndPrewarmsTarget(t *testing.T) {
	var headHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead && r.URL.Path == "/api/v1/health" {
			headHits.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	// Pre-configure target before proxy or running state is ready.
	preRes := mgr.SetTarget(upstream.URL)
	if !preRes.OK || preRes.TargetURL != upstream.URL {
		t.Fatalf("expected early SetTarget to succeed, got %+v", preRes)
	}

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	if _, err := mgr.startProxyOnly(0, dialer.DialContext); err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}

	mgr.mu.Lock()
	mgr.status.State = StateStarting
	mgr.mu.Unlock()

	done := make(chan Status, 1)
	start := time.Now()
	go func() {
		done <- mgr.WaitReady(5000)
	}()

	time.Sleep(40 * time.Millisecond)
	mgr.applyIPNStatus(&ipnstate.Status{BackendState: "Running"})

	got := <-done
	elapsed := time.Since(start)
	if got.State != StateRunning {
		t.Fatalf("expected running state, got %+v", got)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("WaitReady woke too slowly: %v", elapsed)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if headHits.Load() > 0 {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("expected prewarm HEAD /api/v1/health request after transitioning to Running")
}

func TestStaticAssetCacheServesOfflineAndNeverCachesAPI(t *testing.T) {
	var indexVersion atomic.Int32
	indexVersion.Store(1)
	var apiHits atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("ETag", fmt.Sprintf(`"v%d"`, indexVersion.Load()))
			_, _ = fmt.Fprintf(w, "<html>v%d</html>", indexVersion.Load())
		case "/assets/app-abc123.js":
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte("console.log('sumi');"))
		case "/api/v1/health":
			n := apiHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"hit":%d}`, n)
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	cache, err := newAssetCache(t.TempDir())
	if err != nil {
		t.Fatalf("newAssetCache: %v", err)
	}
	mgr.mu.Lock()
	mgr.cache = cache
	mgr.mu.Unlock()

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	proxyURL, err := mgr.startProxyOnly(0, dialer.DialContext)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	if res := mgr.SetTarget(upstream.URL); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	// First GET / is never cached (always served fresh so hashed Vite asset refs stay in sync).
	resp, err := http.Get(proxyURL + "/")
	if err != nil {
		t.Fatalf("get /: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != "<html>v1</html>" || resp.Header.Get("X-Sumi-Cache") != "" {
		t.Fatalf("unexpected first /: body=%q cache=%q", string(body), resp.Header.Get("X-Sumi-Cache"))
	}

	// Immutable /assets/* populates disk cache.
	resp, err = http.Get(proxyURL + "/assets/app-abc123.js")
	if err != nil {
		t.Fatalf("get asset: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != "console.log('sumi');" || resp.Header.Get("X-Sumi-Cache") != "MISS" {
		t.Fatalf("unexpected first asset: body=%q cache=%q", string(body), resp.Header.Get("X-Sumi-Cache"))
	}

	// API must never be cached.
	for want := 1; want <= 2; want++ {
		resp, err := http.Get(proxyURL + "/api/v1/health")
		if err != nil {
			t.Fatalf("get api %d: %v", want, err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if string(b) != fmt.Sprintf(`{"hit":%d}`, want) {
			t.Fatalf("expected uncached api hit %d, got %q", want, string(b))
		}
	}

	// Update upstream index to v2, then request / -> must immediately return fresh v2 (never stale v1).
	indexVersion.Store(2)
	resp, err = http.Get(proxyURL + "/")
	if err != nil {
		t.Fatalf("get / v2: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != "<html>v2</html>" || resp.Header.Get("X-Sumi-Cache") != "" {
		t.Fatalf("expected fresh v2, got body=%q cache=%q", string(body), resp.Header.Get("X-Sumi-Cache"))
	}

	// Shut down upstream completely: cached immutable /assets/* must still serve with 200 HIT!
	upstream.Close()

	resp, err = http.Get(proxyURL + "/assets/app-abc123.js")
	if err != nil {
		t.Fatalf("get asset offline: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "console.log('sumi');" || resp.Header.Get("X-Sumi-Cache") != "HIT" {
		t.Fatalf("expected offline asset HIT, got %d %q", resp.StatusCode, string(body))
	}

	// Guard against SPA text/html fallback poisoning /assets/* cache entries.
	if isSafeToCacheResponse("/assets/missing.js", "text/html; charset=utf-8", "") {
		t.Fatal("expected text/html response under /assets/ to be rejected from cache")
	}
	if isSafeToCacheResponse("/assets/app.js", "application/javascript", "gzip") {
		t.Fatal("expected Content-Encoding: gzip response to be rejected from cache")
	}
}

func TestDirectRaceWakesWaitReadyAndProxiesBeforeTSNetRunning(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"direct":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	mgr.mu.Lock()
	mgr.watchCtx = watchCtx
	mgr.cancelWatch = cancelWatch
	mgr.status.State = StateStarting
	mgr.startAt = time.Now()
	mgr.mu.Unlock()

	proxyURL, err := mgr.startProxyOnly(0, mgr.dialUpstream)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}

	res := mgr.SetTarget(upstream.URL)
	if !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	st := mgr.WaitReady(2000)
	if !st.DirectReady {
		t.Fatalf("expected DirectReady=true, got %+v", st)
	}
	if st.Metrics == nil || !st.Metrics.DirectWinner || st.Metrics.Route != "direct" {
		t.Fatalf("expected direct winner metrics, got %+v", st.Metrics)
	}

	// API request through loopback proxy must succeed immediately even though tsnet is still Starting.
	resp, err := http.Get(proxyURL + "/api/v1/health")
	if err != nil {
		t.Fatalf("proxy health over direct race: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != `{"direct":true}` {
		t.Fatalf("unexpected direct proxy response: %d %q", resp.StatusCode, string(body))
	}
}

func TestSystemProxyResolutionAndBypass(t *testing.T) {
	t.Cleanup(func() {
		_ = SetSystemProxy("")
	})

	if err := SetSystemProxy("http://127.0.0.1:6152"); err != nil {
		t.Fatalf("SetSystemProxy: %v", err)
	}
	if got := currentSystemProxyLabel(); got != "127.0.0.1:6152" {
		t.Fatalf("expected label 127.0.0.1:6152, got %q", got)
	}

	ctrlURL, _ := url.Parse("https://controlplane.tailscale.com/ts2021")
	p, err := resolveSystemProxy(ctrlURL)
	if err != nil || p == nil || p.Host != "127.0.0.1:6152" {
		t.Fatalf("expected controlplane to use proxy, got (%v, %v)", p, err)
	}

	for _, bypass := range []string{
		"http://127.0.0.1:18473/api/v1/health",
		"http://localhost:8087/",
		"http://192.168.1.10:8087/",
		"http://100.64.0.5:8087/",
		"https://mac.tail123.ts.net/",
	} {
		u, _ := url.Parse(bypass)
		got, err := resolveSystemProxy(u)
		if err != nil || got != nil {
			t.Fatalf("expected bypass for %s, got (%v, %v)", bypass, got, err)
		}
	}

	if err := SetSystemProxy(""); err != nil {
		t.Fatalf("clear SetSystemProxy: %v", err)
	}
	p, err = resolveSystemProxy(ctrlURL)
	if err != nil || p != nil {
		t.Fatalf("expected nil proxy after clear, got (%v, %v)", p, err)
	}
}

func TestHasNetmapCache(t *testing.T) {
	dir := t.TempDir()
	if hasNetmapCache(dir) {
		t.Fatal("expected false on empty dir")
	}
	cacheDir := filepath.Join(dir, "profile-data", "prof1", "netmap-cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if hasNetmapCache(dir) {
		t.Fatal("expected false when netmap-cache dir is empty")
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "netmap.json"), []byte("{}"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if !hasNetmapCache(dir) {
		t.Fatal("expected true when netmap-cache contains files")
	}
}

func TestManagerResumeReprobesDirectAndClearsOnFailure(t *testing.T) {
	var ok atomic.Bool
	ok.Store(true)
	var probes atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			probes.Add(1)
			if ok.Load() {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		http.NotFound(w, r)
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	dialer := &net.Dialer{Timeout: 2 * time.Second}
	if _, err := mgr.startProxyOnly(0, dialer.DialContext); err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	watchCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr.mu.Lock()
	mgr.watchCtx = watchCtx
	mgr.cancelWatch = cancel
	mgr.status.State = StateRunning
	mgr.mu.Unlock()

	if res := mgr.SetTarget(upstream.URL); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	// Wait for initial direct race to succeed.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().DirectReady {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.Status().DirectReady {
		t.Fatal("expected DirectReady=true after initial race")
	}

	// Simulate switching off Wi-Fi: direct health now fails; Resume() must re-probe and clear DirectReady.
	ok.Store(false)
	beforeProbes := probes.Load()
	_ = mgr.Resume()

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !mgr.Status().DirectReady && probes.Load() > beforeProbes {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if mgr.Status().DirectReady {
		t.Fatal("expected DirectReady=false after Resume() re-probe failed")
	}

	// Simulate switching back to Wi-Fi: Resume() must re-probe and restore DirectReady.
	ok.Store(true)
	_ = mgr.Resume()
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().DirectReady {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.Status().DirectReady {
		t.Fatal("expected DirectReady=true after Resume() re-probe succeeded")
	}

	// Simulate iOS reclaiming the loopback listener while suspended: Resume() must rebind it.
	mgr.mu.RLock()
	oldLn := mgr.listener
	mgr.mu.RUnlock()
	if err := oldLn.Close(); err != nil {
		t.Fatalf("close listener: %v", err)
	}
	time.Sleep(30 * time.Millisecond)

	st := mgr.Resume()
	if st.ProxyURL == "" {
		t.Fatal("expected ProxyURL after listener rebind")
	}
	resp, err := http.Get(st.ProxyURL + "/api/v1/health")
	if err != nil {
		t.Fatalf("GET via rebound proxy failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 via rebound proxy, got %d", resp.StatusCode)
	}
}

func TestDialUpstreamRetriesDuringTSNetRecovery(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("recovered"))
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	var attempts atomic.Int32
	realDialer := &net.Dialer{Timeout: 2 * time.Second}
	mgr.mu.Lock()
	mgr.startGen = 1
	mgr.status.State = StateRunning
	mgr.dialTSNet = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if attempts.Add(1) == 1 {
			// Simulate tsnet closing and entering in-place restart while a dial is in flight.
			mgr.mu.Lock()
			mgr.startGen++
			mgr.starting = true
			mgr.status.State = StateStarting
			mgr.broadcastLocked()
			mgr.mu.Unlock()

			go func() {
				time.Sleep(40 * time.Millisecond)
				mgr.mu.Lock()
				mgr.starting = false
				mgr.status.State = StateRunning
				mgr.broadcastLocked()
				mgr.mu.Unlock()
			}()
			return nil, fmt.Errorf("use of closed network connection")
		}
		return realDialer.DialContext(ctx, network, addr)
	}
	mgr.mu.Unlock()

	proxyURL, err := mgr.startProxyOnly(0, mgr.dialUpstream)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	if res := mgr.SetTarget(upstream.URL); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, proxyURL+"/", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET during recovery failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "recovered" {
		t.Fatalf("expected 200 recovered, got %d %q", resp.StatusCode, string(body))
	}
	if attempts.Load() < 2 {
		t.Fatalf("expected dialUpstream to retry after recovery, attempts=%d", attempts.Load())
	}
}

func TestDialUpstreamUnblocksHungDialWhenWatchCtxCancels(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("unblocked"))
	}))
	defer upstream.Close()

	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	oldWatchCtx, oldCancel := context.WithCancel(context.Background())
	newWatchCtx, newCancel := context.WithCancel(context.Background())
	defer newCancel()

	var attempts atomic.Int32
	firstDialStarted := make(chan struct{})
	realDialer := &net.Dialer{Timeout: 2 * time.Second}

	mgr.mu.Lock()
	mgr.startGen = 1
	mgr.watchCtx = oldWatchCtx
	mgr.cancelWatch = oldCancel
	mgr.status.State = StateRunning
	mgr.dialTSNet = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if attempts.Add(1) == 1 {
			close(firstDialStarted)
			// Simulate a blackholed socket that hangs until its dialCtx is canceled.
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return realDialer.DialContext(ctx, network, addr)
	}
	mgr.mu.Unlock()

	proxyURL, err := mgr.startProxyOnly(0, mgr.dialUpstream)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	if res := mgr.SetTarget(upstream.URL); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	// Trigger in-place restart once the first dial is stuck.
	go func() {
		<-firstDialStarted
		mgr.mu.Lock()
		mgr.startGen++
		mgr.watchCtx = newWatchCtx
		mgr.cancelWatch = newCancel
		mgr.status.State = StateStarting
		mgr.broadcastLocked()
		mgr.mu.Unlock()
		oldCancel()

		time.Sleep(30 * time.Millisecond)
		mgr.mu.Lock()
		mgr.status.State = StateRunning
		mgr.broadcastLocked()
		mgr.mu.Unlock()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, proxyURL+"/", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET hung dial recovery failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "unblocked" {
		t.Fatalf("expected 200 unblocked, got %d %q", resp.StatusCode, string(body))
	}
	if attempts.Load() < 2 {
		t.Fatalf("expected dialUpstream to retry after watchCtx cancel, attempts=%d", attempts.Load())
	}
}

func TestIsPeerOfflineInStatus(t *testing.T) {
	kOffline := key.NewNode().Public()
	kDupOffline := key.NewNode().Public()
	kDupOnline := key.NewNode().Public()
	st := &ipnstate.Status{
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			kOffline: {
				HostName:     "bilibili",
				DNSName:      "bilibili.tail3d6e0.ts.net.",
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.82.34.26")},
				Online:       false,
			},
			kDupOffline: {
				HostName: "workbox",
				DNSName:  "workbox-1.tail3d6e0.ts.net.",
				Online:   false,
			},
			kDupOnline: {
				HostName: "workbox",
				DNSName:  "workbox-2.tail3d6e0.ts.net.",
				Online:   true,
			},
		},
	}

	if !isPeerOfflineInStatus(st, "bilibili.tail3d6e0.ts.net:8087") {
		t.Fatal("expected FQDN with port to match offline peer")
	}
	if !isPeerOfflineInStatus(st, "bilibili") {
		t.Fatal("expected short hostname to match offline peer")
	}
	if !isPeerOfflineInStatus(st, "100.82.34.26:8087") {
		t.Fatal("expected Tailscale IP to match offline peer")
	}
	if isPeerOfflineInStatus(st, "workbox") {
		t.Fatal("expected duplicate short hostname with one online peer to return false")
	}
	if isPeerOfflineInStatus(st, "192.168.1.50:8087") {
		t.Fatal("expected unknown non-tailnet host to return false")
	}
}

func TestDialUpstreamFailsFastWhenPeerOfflineWithoutRecovery(t *testing.T) {
	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	defer cancelWatch()

	var dialCalls atomic.Int32
	mgr.mu.Lock()
	mgr.startGen = 1
	mgr.watchCtx = watchCtx
	mgr.cancelWatch = cancelWatch
	mgr.status.State = StateRunning
	mgr.tsnetDialTimeoutOverride = 2 * time.Second
	mgr.offlinePeerDialTimeoutOverride = 120 * time.Millisecond
	mgr.peerOfflineCheck = func(_ context.Context, host string) bool {
		return host == "bilibili.tail3d6e0.ts.net"
	}
	mgr.dialTSNet = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialCalls.Add(1)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	mgr.mu.Unlock()

	proxyURL, err := mgr.startProxyOnly(0, mgr.dialUpstream)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	if res := mgr.SetTarget("https://bilibili.tail3d6e0.ts.net:8087"); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	start := time.Now()
	resp, err := http.Get(proxyURL + "/")
	if err != nil {
		t.Fatalf("GET via proxy: %v", err)
	}
	_ = resp.Body.Close()
	elapsed := time.Since(start)

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for offline peer, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get(proxyErrorHeader); got != proxyErrorPeerOffline {
		t.Fatalf("expected %s=%q, got %q", proxyErrorHeader, proxyErrorPeerOffline, got)
	}
	if elapsed > time.Second {
		t.Fatalf("expected fast fail using offline timeout, took %v", elapsed)
	}
	if dialCalls.Load() != 1 {
		t.Fatalf("expected single dial without recovery probe loop, got %d", dialCalls.Load())
	}
	mgr.mu.RLock()
	recoveredAt := mgr.lastRecoverAt
	mgr.mu.RUnlock()
	if !recoveredAt.IsZero() {
		t.Fatalf("expected no recovery probe triggered for offline peer, got lastRecoverAt=%v", recoveredAt)
	}
}

func TestDialUpstreamTimesOutAndSurfacesDialTimeoutHeader(t *testing.T) {
	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	defer cancelWatch()

	mgr.mu.Lock()
	mgr.startGen = 1
	mgr.watchCtx = watchCtx
	mgr.cancelWatch = cancelWatch
	mgr.status.State = StateRunning
	mgr.tsnetDialTimeoutOverride = 120 * time.Millisecond
	mgr.recoveryProbeTimeoutOverride = 100 * time.Millisecond
	mgr.dialTSNet = func(ctx context.Context, network, addr string) (net.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	mgr.mu.Unlock()

	proxyURL, err := mgr.startProxyOnly(0, mgr.dialUpstream)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	if res := mgr.SetTarget("https://bilibili.tail3d6e0.ts.net:8087"); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}

	start := time.Now()
	resp, err := http.Get(proxyURL + "/")
	if err != nil {
		t.Fatalf("GET via proxy: %v", err)
	}
	_ = resp.Body.Close()
	elapsed := time.Since(start)

	if resp.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("expected 504 for dial timeout, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get(proxyErrorHeader); got != proxyErrorDialTimeout {
		t.Fatalf("expected %s=%q, got %q", proxyErrorHeader, proxyErrorDialTimeout, got)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected bounded dial timeout, took %v", elapsed)
	}
}

func TestDialUpstreamConnectionRefusedSkipsRecovery(t *testing.T) {
	mgr := NewManager()
	defer func() { _ = mgr.Stop() }()

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	defer cancelWatch()

	var dialCalls atomic.Int32
	mgr.mu.Lock()
	mgr.startGen = 1
	mgr.watchCtx = watchCtx
	mgr.cancelWatch = cancelWatch
	mgr.status.State = StateRunning
	mgr.dialTSNet = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialCalls.Add(1)
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNREFUSED}
	}
	mgr.mu.Unlock()

	proxyURL, err := mgr.startProxyOnly(0, mgr.dialUpstream)
	if err != nil {
		t.Fatalf("startProxyOnly: %v", err)
	}
	if res := mgr.SetTarget("https://bilibili.tail3d6e0.ts.net:8087"); !res.OK {
		t.Fatalf("SetTarget: %+v", res)
	}
	// Reset counter after any background prewarm from SetTarget.
	time.Sleep(20 * time.Millisecond)
	dialCalls.Store(0)

	resp, err := http.Get(proxyURL + "/")
	if err != nil {
		t.Fatalf("GET via proxy: %v", err)
	}
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 for connection refused, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get(proxyErrorHeader); got != proxyErrorConnectionRefused {
		t.Fatalf("expected %s=%q, got %q", proxyErrorHeader, proxyErrorConnectionRefused, got)
	}
	if dialCalls.Load() != 1 {
		t.Fatalf("expected single dial without recovery probe on ECONNREFUSED, got %d", dialCalls.Load())
	}
	mgr.mu.RLock()
	recoveredAt := mgr.lastRecoverAt
	mgr.mu.RUnlock()
	if !recoveredAt.IsZero() {
		t.Fatalf("expected no recovery probe triggered on ECONNREFUSED, got lastRecoverAt=%v", recoveredAt)
	}
}
