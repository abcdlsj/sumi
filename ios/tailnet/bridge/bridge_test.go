package bridge

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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
