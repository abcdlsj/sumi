package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestControlServerSecurityAndSwitching(t *testing.T) {
	rt := newRuntime(Config{
		ServerURL:     defaultServerURL,
		ComputerToken: "secret-computer-token",
		DataDir:       t.TempDir(),
	}, slog.New(slog.DiscardHandler))
	rt.healthCheck = func(_ context.Context, u string) bool {
		return u == defaultServerURL || u == "https://sumi.team"
	}
	rt.stopComputer = func(context.Context, string) error { return nil }
	defer rt.detach()

	var cs *controlServer
	onSwitch := func(ctx context.Context, rawURL string) (desktopServerState, error) {
		if _, err := rt.switchServer(ctx, rawURL); err != nil {
			return desktopServerState{}, err
		}
		return cs.currentState(), nil
	}

	var opened []string
	onOpenURL := func(rawURL string) error {
		opened = append(opened, rawURL)
		return nil
	}

	var hideCalls int
	onHideWindow := func() error {
		hideCalls++
		return nil
	}

	var err error
	cs, err = startControlServer(rt, onSwitch, onOpenURL, onHideWindow, func() error { return nil }, nil, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	// Fragment must carry bridge coordinates client-side, never in the HTTP query string.
	bridged := cs.attachBridge("https://sumi.team/?shell=desktop")
	parsed, err := url.Parse(bridged)
	if err != nil {
		t.Fatalf("parse bridged url: %v", err)
	}
	if strings.Contains(parsed.RawQuery, "desktop_token") {
		t.Fatal("desktop control token must never appear in URL query string")
	}
	frag, err := url.ParseQuery(parsed.Fragment)
	if err != nil || frag.Get("desktop_token") != cs.token || frag.Get("desktop_control") != cs.baseURL {
		t.Fatalf("unexpected bridge fragment: %q", parsed.Fragment)
	}

	// Wrong origin must be rejected with 403.
	req, _ := http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/server", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request wrong origin: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin, got %d", resp.StatusCode)
	}

	// Missing or invalid token must be rejected with 401.
	req, _ = http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/server", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer wrong")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request bad token: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad token, got %d", resp.StatusCode)
	}

	// Valid GET returns current state and never exposes computer_token.
	req, _ = http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/server", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("valid GET: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if bytes.Contains(body, []byte("secret-computer-token")) {
		t.Fatal("control response must never contain computer_token")
	}
	var state desktopServerState
	if err := json.Unmarshal(body, &state); err != nil {
		t.Fatalf("decode state: %v", err)
	}
	if !state.IsLocal || state.ServerURL != defaultServerURL {
		t.Fatalf("unexpected state: %+v", state)
	}

	// POST to unreachable server returns 502.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/server", bytes.NewBufferString(`{"server_url":"https://dead.team"}`))
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST unreachable: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 for unreachable server, got %d", resp.StatusCode)
	}

	// POST to reachable remote switches active server.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/server", bytes.NewBufferString(`{"server_url":"https://sumi.team"}`))
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST switch: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on switch, got %d", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&state); err != nil {
		t.Fatalf("decode switched state: %v", err)
	}
	if state.IsLocal || state.ServerURL != "https://sumi.team" {
		t.Fatalf("unexpected switched state: %+v", state)
	}

	// Open-URL rejects wrong origin, invalid schemes, and forwards safe http/https/mailto URLs.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/open-url", bytes.NewBufferString(`{"url":"https://example.com"}`))
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open-url wrong origin: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin on open-url, got %d", resp.StatusCode)
	}

	for _, bad := range []string{
		"",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"data:text/html,hi",
		"https:///no-host",
		"mailto:",
	} {
		payload, _ := json.Marshal(map[string]string{"url": bad})
		req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/open-url", bytes.NewReader(payload))
		req.Header.Set("Origin", "https://sumi.team")
		req.Header.Set("Authorization", "Bearer "+cs.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err = http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("open-url bad %q: %v", bad, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for %q, got %d", bad, resp.StatusCode)
		}
	}

	for _, good := range []string{
		"https://example.com/docs?q=1#top",
		"http://127.0.0.1:3000/preview",
		"mailto:team@example.com",
	} {
		payload, _ := json.Marshal(map[string]string{"url": good})
		req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/open-url", bytes.NewReader(payload))
		req.Header.Set("Origin", "https://sumi.team")
		req.Header.Set("Authorization", "Bearer "+cs.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err = http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("open-url good %q: %v", good, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for %q, got %d", good, resp.StatusCode)
		}
	}
	if len(opened) != 3 || opened[0] != "https://example.com/docs?q=1#top" || opened[1] != "http://127.0.0.1:3000/preview" || opened[2] != "mailto:team@example.com" {
		t.Fatalf("unexpected opened URLs: %+v", opened)
	}
}

func TestControlServerHideWindow(t *testing.T) {
	rt := newRuntime(Config{
		ServerURL:     defaultServerURL,
		ComputerToken: "secret-computer-token",
		DataDir:       t.TempDir(),
	}, slog.New(slog.DiscardHandler))
	rt.healthCheck = func(_ context.Context, u string) bool { return u == defaultServerURL }
	rt.stopComputer = func(context.Context, string) error { return nil }
	defer rt.detach()

	var cs *controlServer
	onSwitch := func(ctx context.Context, rawURL string) (desktopServerState, error) {
		return cs.currentState(), nil
	}

	var hideCalls int
	onHideWindow := func() error {
		hideCalls++
		return nil
	}

	var revealCalls int
	onRevealWindow := func() error {
		revealCalls++
		return nil
	}

	var err error
	cs, err = startControlServer(rt, onSwitch, func(string) error { return nil }, onHideWindow, onRevealWindow, nil, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	req, _ := http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/hide-window", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("hide-window foreign origin: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for a foreign origin, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/hide-window", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("hide-window GET: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET, got %d", resp.StatusCode)
	}

	if hideCalls != 0 {
		t.Fatalf("hide-window ran for rejected requests: %d", hideCalls)
	}

	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/hide-window", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("hide-window POST: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if hideCalls != 1 {
		t.Fatalf("expected exactly one hide call, got %d", hideCalls)
	}

	// Reveal-window enforces origin, method, and forwards valid POSTs.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/reveal-window", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("reveal-window foreign origin: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin on reveal-window, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/reveal-window", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("reveal-window GET: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET on reveal-window, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/reveal-window", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("reveal-window POST: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for reveal-window POST, got %d", resp.StatusCode)
	}
	if revealCalls != 1 {
		t.Fatalf("expected exactly one reveal call, got %d", revealCalls)
	}
}

func TestControlServerUpdateEndpoints(t *testing.T) {
	dataDir := t.TempDir()
	handoffPath := dataDir + "/update-handoff.json"
	if err := writeHandoffFile(handoffPath, updateHandoffPayload{
		SchemaVersion: 1,
		FromVersion:   "6.0.8",
		ToVersion:     "6.0.9",
		CreatedAtMS:   1e15, // far future so TTL never expires during test
		TTLMS:         updaterHandoffTTLMS,
		AppState:      map[string]any{"space_slug": "studio"},
	}); err != nil {
		t.Fatalf("seed handoff: %v", err)
	}

	rt := newRuntime(Config{
		ServerURL: defaultServerURL,
		DataDir:   dataDir,
	}, slog.New(slog.DiscardHandler))
	defer rt.detach()

	upd := newUpdaterManager(updaterConfig{
		CurrentVersion: "0.0.0-dev",
		DataDir:        dataDir,
		CacheDir:       t.TempDir(),
	})

	cs, err := startControlServer(
		rt,
		func(context.Context, string) (desktopServerState, error) { return desktopServerState{}, nil },
		func(string) error { return nil },
		func() error { return nil },
		func() error { return nil },
		upd,
		slog.New(slog.DiscardHandler),
	)
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	// Foreign origin must be rejected on update endpoints.
	req, _ := http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/update", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET update foreign origin: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin, got %d", resp.StatusCode)
	}

	// Valid GET /desktop/update returns current idle status.
	req, _ = http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/update", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET update: %v", err)
	}
	var st updateStatus
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode update status: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || st.State != updateStateIdle {
		t.Fatalf("unexpected status: code=%d st=%+v", resp.StatusCode, st)
	}

	// POST /desktop/update/apply fails with 400 when no update is available.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/update/apply", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST apply: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when no update available, got %d", resp.StatusCode)
	}

	// POST /desktop/update/handoff consumes startup handoff strictly once.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/update/handoff", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST handoff first: %v", err)
	}
	var first struct {
		Handoff *updateHandoffPayload `json:"handoff"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&first); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode first handoff: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || first.Handoff == nil || first.Handoff.AppState["space_slug"] != "studio" {
		t.Fatalf("unexpected first handoff response: code=%d payload=%+v", resp.StatusCode, first.Handoff)
	}

	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/update/handoff", nil)
	req.Header.Set("Origin", defaultServerURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST handoff second: %v", err)
	}
	var second struct {
		Handoff *updateHandoffPayload `json:"handoff"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&second); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode second handoff: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || second.Handoff != nil {
		t.Fatalf("expected nil on second handoff consume, got %+v", second.Handoff)
	}
}

func TestControlServerComputerPairEndpoint(t *testing.T) {
	rt := newRuntime(Config{
		ServerURL: "https://remote.sumi.team",
		DataDir:   t.TempDir(),
	}, slog.New(slog.DiscardHandler))
	defer rt.detach()

	cs, err := startControlServer(
		rt,
		func(context.Context, string) (desktopServerState, error) { return desktopServerState{}, nil },
		func(string) error { return nil },
		func() error { return nil },
		func() error { return nil },
		nil,
		slog.New(slog.DiscardHandler),
	)
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	// GET /desktop/server reports has_computer_token=false and host metadata.
	req, _ := http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/server", nil)
	req.Header.Set("Origin", "https://remote.sumi.team")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /desktop/server: %v", err)
	}
	var state desktopServerState
	if err := json.NewDecoder(resp.Body).Decode(&state); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode state: %v", err)
	}
	_ = resp.Body.Close()
	if state.IsLocal || state.HasComputerToken || state.Hostname == "" || state.OS == "" {
		t.Fatalf("unexpected remote server state: %+v", state)
	}

	// Without pair handler, POST /desktop/computer/pair returns 503.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/computer/pair", nil)
	req.Header.Set("Origin", "https://remote.sumi.team")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/computer/pair without handler: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", resp.StatusCode)
	}

	// With pair handler, POST /desktop/computer/pair returns the ticket.
	cs.setPairHandler(func(context.Context) (desktopPairingTicket, error) {
		return desktopPairingTicket{
			ID:       "pair-123",
			Code:     "ABCDEF",
			Hostname: "studio.local",
			OS:       "macos",
		}, nil
	})
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/computer/pair", nil)
	req.Header.Set("Origin", "https://remote.sumi.team")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/computer/pair: %v", err)
	}
	var ticket desktopPairingTicket
	if err := json.NewDecoder(resp.Body).Decode(&ticket); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode ticket: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || ticket.ID != "pair-123" || ticket.Code != "ABCDEF" {
		t.Fatalf("unexpected ticket response: status=%d ticket=%+v", resp.StatusCode, ticket)
	}
}

func TestControlServerOfflineAndReconnect(t *testing.T) {
	rt := newRuntime(Config{
		ServerURL: "https://remote.sumi.team",
		DataDir:   t.TempDir(),
	}, slog.New(slog.DiscardHandler))
	defer rt.detach()

	cs, err := startControlServer(
		rt,
		func(context.Context, string) (desktopServerState, error) { return desktopServerState{}, nil },
		func(string) error { return nil },
		func() error { return nil },
		func() error { return nil },
		nil,
		slog.New(slog.DiscardHandler),
	)
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	// Offline page rejects missing/bad token.
	resp, err := http.Get(cs.baseURL + "/desktop/offline?token=wrong")
	if err != nil {
		t.Fatalf("GET /desktop/offline bad token: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad token, got %d", resp.StatusCode)
	}

	// Offline page renders HTML with server URL and Switch to Local action for remote server.
	resp, err = http.Get(cs.offlineURL("Tunnel dropped"))
	if err != nil {
		t.Fatalf("GET /desktop/offline: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	html := string(body)
	if !strings.Contains(html, "Server disconnected") || !strings.Contains(html, "https://remote.sumi.team") || !strings.Contains(html, "Switch to Local") {
		t.Fatalf("offline page missing expected content: %q", html)
	}

	// POST /desktop/reconnect accepts origin == cs.baseURL (the offline page itself).
	cs.setReconnectHandler(func(context.Context) error { return errServerUnreachable })
	req, _ := http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/reconnect", nil)
	req.Header.Set("Origin", cs.baseURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/reconnect unreachable: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 when unreachable, got %d", resp.StatusCode)
	}

	cs.setReconnectHandler(func(context.Context) error { return nil })
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/reconnect", nil)
	req.Header.Set("Origin", cs.baseURL)
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/reconnect ok: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on reconnect success, got %d", resp.StatusCode)
	}
}

func TestControlServerSaveFileAndCopyImage(t *testing.T) {
	rt := newRuntime(Config{
		ServerURL: "http://127.0.0.1:8087",
		DataDir:   t.TempDir(),
	}, slog.New(slog.DiscardHandler))
	defer rt.detach()

	cs, err := startControlServer(
		rt,
		func(context.Context, string) (desktopServerState, error) { return desktopServerState{}, nil },
		func(string) error { return nil },
		func() error { return nil },
		func() error { return nil },
		nil,
		slog.New(slog.DiscardHandler),
	)
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	var savedName string
	var savedBody []byte
	cs.setSaveFileHandler(func(_ context.Context, filename string, data []byte) (bool, error) {
		savedName = filename
		savedBody = append([]byte(nil), data...)
		return true, nil
	})

	req, _ := http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/save-file?filename=../secret/photo.png", strings.NewReader("png-bytes"))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/save-file: %v", err)
	}
	var saveResult struct {
		OK    bool `json:"ok"`
		Saved bool `json:"saved"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&saveResult); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode save result: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !saveResult.OK || !saveResult.Saved {
		t.Fatalf("unexpected save response: status=%d result=%+v", resp.StatusCode, saveResult)
	}
	if savedName != "photo.png" || string(savedBody) != "png-bytes" {
		t.Fatalf("unexpected saved payload: name=%q body=%q", savedName, string(savedBody))
	}

	var copiedBody []byte
	cs.setCopyImageHandler(func(data []byte) error {
		copiedBody = append([]byte(nil), data...)
		return nil
	})

	// Empty image body is rejected.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/copy-image", strings.NewReader(""))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/copy-image empty: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty image body, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/copy-image", strings.NewReader("image-bytes"))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/copy-image: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(copiedBody) != "image-bytes" {
		t.Fatalf("unexpected copy-image response: status=%d body=%q", resp.StatusCode, string(copiedBody))
	}
}

func TestControlServerHTTPProxy(t *testing.T) {
	rt := newRuntime(Config{
		ServerURL: "http://127.0.0.1:8087",
		DataDir:   t.TempDir(),
	}, slog.New(slog.DiscardHandler))
	defer rt.detach()

	cs, err := startControlServer(
		rt,
		func(context.Context, string) (desktopServerState, error) { return desktopServerState{}, nil },
		func(string) error { return nil },
		func() error { return nil },
		func() error { return nil },
		nil,
		slog.New(slog.DiscardHandler),
	)
	if err != nil {
		t.Fatalf("start control server: %v", err)
	}
	defer cs.shutdown()

	cs.setProxyHandler(func(ctx context.Context, rawProxy string) (desktopServerState, error) {
		if _, err := rt.setHTTPProxy(ctx, rawProxy); err != nil {
			return desktopServerState{}, err
		}
		return cs.currentState(), nil
	})

	// Invalid scheme is rejected with 400.
	req, _ := http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/proxy", strings.NewReader(`{"http_proxy":"ftp://127.0.0.1:21"}`))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/proxy invalid: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid proxy, got %d", resp.StatusCode)
	}

	// Valid proxy updates state and is reflected in GET /desktop/server.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/proxy", strings.NewReader(`{"http_proxy":"http://127.0.0.1:7890/"}`))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/proxy valid: %v", err)
	}
	var st desktopServerState
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode proxy state: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || st.HTTPProxy != "http://127.0.0.1:7890" {
		t.Fatalf("unexpected proxy state: status=%d state=%+v", resp.StatusCode, st)
	}

	// Clearing proxy resets it to empty.
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/proxy", strings.NewReader(`{"http_proxy":""}`))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/proxy clear: %v", err)
	}
	var cleared desktopServerState
	if err := json.NewDecoder(resp.Body).Decode(&cleared); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode cleared proxy state: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || cleared.HTTPProxy != "" {
		t.Fatalf("expected cleared proxy, got status=%d state=%+v", resp.StatusCode, cleared)
	}
}

func TestControlServerProxyTestAndSystemProxy(t *testing.T) {
	rt := newRuntime(Config{ServerURL: "http://127.0.0.1:8087", DataDir: t.TempDir()}, slog.New(slog.DiscardHandler))
	cs, err := startControlServer(rt, func(context.Context, string) (desktopServerState, error) {
		return desktopServerState{}, nil
	}, nil, nil, nil, nil, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("startControlServer: %v", err)
	}
	defer cs.shutdown()

	cs.detectSystemProxy = func(context.Context) string { return "http://127.0.0.1:7890" }
	cs.probeProxy = func(_ context.Context, raw string) (time.Duration, error) {
		if raw == "http://127.0.0.1:7890" {
			return 5 * time.Millisecond, nil
		}
		return 0, errors.New("cannot reach proxy 127.0.0.1:9999: connection refused")
	}

	// GET /desktop/server exposes detected system_http_proxy.
	req, _ := http.NewRequest(http.MethodGet, cs.baseURL+"/desktop/server", nil)
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /desktop/server: %v", err)
	}
	var st desktopServerState
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode server state: %v", err)
	}
	_ = resp.Body.Close()
	if st.SystemHTTPProxy != "http://127.0.0.1:7890" {
		t.Fatalf("SystemHTTPProxy = %q, want http://127.0.0.1:7890", st.SystemHTTPProxy)
	}

	// POST /desktop/proxy/test reachable
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/proxy/test", strings.NewReader(`{"http_proxy":"http://127.0.0.1:7890"}`))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/proxy/test reachable: %v", err)
	}
	var okBody struct {
		OK        bool   `json:"ok"`
		LatencyMS int64  `json:"latency_ms"`
		Message   string `json:"message"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&okBody); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode ok proxy test: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !okBody.OK || okBody.LatencyMS < 1 {
		t.Fatalf("unexpected ok proxy test response: status=%d body=%+v", resp.StatusCode, okBody)
	}

	// POST /desktop/proxy/test unreachable
	req, _ = http.NewRequest(http.MethodPost, cs.baseURL+"/desktop/proxy/test", strings.NewReader(`{"http_proxy":"http://127.0.0.1:9999"}`))
	req.Header.Set("Origin", "http://127.0.0.1:8087")
	req.Header.Set("Authorization", "Bearer "+cs.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /desktop/proxy/test unreachable: %v", err)
	}
	var failBody struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&failBody); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode fail proxy test: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || failBody.OK || !strings.Contains(failBody.Message, "connection refused") {
		t.Fatalf("unexpected fail proxy test response: status=%d body=%+v", resp.StatusCode, failBody)
	}
}
