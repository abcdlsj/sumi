package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/computer"
)

type desktopServerState struct {
	ServerURL        string `json:"server_url"`
	DefaultLocalURL  string `json:"default_local_url"`
	IsLocal          bool   `json:"is_local"`
	ComputerStatus   string `json:"computer_status"`
	HasComputerToken bool   `json:"has_computer_token"`
	Hostname         string `json:"hostname"`
	OS               string `json:"os"`
	HTTPProxy        string `json:"http_proxy,omitempty"`
	SystemHTTPProxy  string `json:"system_http_proxy,omitempty"`
}

type desktopPairingTicket struct {
	ID        string    `json:"id"`
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expires_at"`
	Hostname  string    `json:"hostname"`
	OS        string    `json:"os"`
}

// controlServer exposes a loopback-only endpoint so the Web UI inside the desktop
// window can read and switch the active Server URL or open external links in the
// system browser without touching remote servers.
type controlServer struct {
	baseURL           string
	token             string
	httpSrv           *http.Server
	rt                *runtime
	onSwitch          func(ctx context.Context, rawURL string) (desktopServerState, error)
	onSetProxy        func(ctx context.Context, rawProxy string) (desktopServerState, error)
	detectSystemProxy func(ctx context.Context) string
	probeProxy        func(ctx context.Context, rawProxy string) (time.Duration, error)
	onReconnect       func(ctx context.Context) error
	onPair            func(ctx context.Context) (desktopPairingTicket, error)
	onOpenURL         func(rawURL string) error
	onHideWindow      func() error
	onRevealWindow    func() error
	onSaveFile        func(ctx context.Context, filename string, data []byte) (bool, error)
	onCopyImage       func(data []byte) error
	updater           *updaterManager
	listener          *listener
	logger            *slog.Logger
}

func startControlServer(
	rt *runtime,
	onSwitch func(ctx context.Context, rawURL string) (desktopServerState, error),
	onOpenURL func(rawURL string) error,
	onHideWindow func() error,
	onRevealWindow func() error,
	updater *updaterManager,
	logger *slog.Logger,
) (*controlServer, error) {
	rawToken := make([]byte, 32)
	if _, err := rand.Read(rawToken); err != nil {
		return nil, fmt.Errorf("generate control token: %w", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen control server: %w", err)
	}
	cs := &controlServer{
		baseURL:           "http://" + ln.Addr().String(),
		token:             hex.EncodeToString(rawToken),
		rt:                rt,
		onSwitch:          onSwitch,
		detectSystemProxy: detectSystemHTTPProxy,
		probeProxy:        computer.ProbeHTTPProxy,
		onOpenURL:         onOpenURL,
		onHideWindow:      onHideWindow,
		onRevealWindow:    onRevealWindow,
		updater:           updater,
		logger:            logger,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/desktop/server", cs.handleServer)
	mux.HandleFunc("/desktop/proxy", cs.handleProxy)
	mux.HandleFunc("/desktop/proxy/test", cs.handleProxyTest)
	mux.HandleFunc("/desktop/offline", cs.handleOfflinePage)
	mux.HandleFunc("/desktop/reconnect", cs.handleReconnect)
	mux.HandleFunc("/desktop/computer/pair", cs.handleComputerPair)
	mux.HandleFunc("/desktop/open-url", cs.handleOpenURL)
	mux.HandleFunc("/desktop/hide-window", cs.handleHideWindow)
	mux.HandleFunc("/desktop/reveal-window", cs.handleRevealWindow)
	mux.HandleFunc("/desktop/save-file", cs.handleSaveFile)
	mux.HandleFunc("/desktop/copy-image", cs.handleCopyImage)
	mux.HandleFunc("/desktop/listen", cs.handleListenStatus)
	mux.HandleFunc("/desktop/listen/prepare", cs.handleListenPrepare)
	mux.HandleFunc("/desktop/listen/start", cs.handleListenStart)
	mux.HandleFunc("/desktop/listen/stop", cs.handleListenStop)
	mux.HandleFunc("/desktop/listen/dictate", cs.handleListenDictate)
	mux.HandleFunc("/desktop/listen/events", cs.handleListenEvents)
	mux.HandleFunc("/desktop/listen/file", cs.handleListenFile)
	mux.HandleFunc("/desktop/listen/discard", cs.handleListenDiscard)
	mux.HandleFunc("/desktop/update", cs.handleUpdateStatus)
	mux.HandleFunc("/desktop/update/check", cs.handleUpdateCheck)
	mux.HandleFunc("/desktop/update/apply", cs.handleUpdateApply)
	mux.HandleFunc("/desktop/update/commit", cs.handleUpdateCommit)
	mux.HandleFunc("/desktop/update/handoff", cs.handleUpdateHandoff)
	cs.httpSrv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		if err := cs.httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("Desktop control server stopped", "error", err.Error())
		}
	}()
	return cs, nil
}

func (c *controlServer) shutdown() {
	if c == nil {
		return
	}
	if c.listener != nil {
		c.listener.shutdown()
	}
	if c.httpSrv == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = c.httpSrv.Shutdown(ctx)
}

// attachBridge appends the loopback control coordinates in the URL fragment so they
// are never transmitted to remote servers in HTTP requests.
func (c *controlServer) attachBridge(rawURL string) string {
	if c == nil {
		return rawURL
	}
	frag := url.Values{}
	frag.Set("desktop_control", c.baseURL)
	frag.Set("desktop_token", c.token)
	return rawURL + "#" + frag.Encode()
}

func (c *controlServer) setProxyHandler(fn func(ctx context.Context, rawProxy string) (desktopServerState, error)) {
	if c == nil {
		return
	}
	c.onSetProxy = fn
}

func (c *controlServer) setPairHandler(fn func(ctx context.Context) (desktopPairingTicket, error)) {
	if c == nil {
		return
	}
	c.onPair = fn
}

func (c *controlServer) setReconnectHandler(fn func(ctx context.Context) error) {
	if c == nil {
		return
	}
	c.onReconnect = fn
}

func (c *controlServer) setSaveFileHandler(fn func(ctx context.Context, filename string, data []byte) (bool, error)) {
	if c == nil {
		return
	}
	c.onSaveFile = fn
}

func (c *controlServer) setListener(l *listener) {
	if c == nil {
		return
	}
	c.listener = l
}

func (c *controlServer) setCopyImageHandler(fn func(data []byte) error) {
	if c == nil {
		return
	}
	c.onCopyImage = fn
}

func (c *controlServer) currentState() desktopServerState {
	cur := c.rt.serverURL()
	host, err := os.Hostname()
	if err != nil || host == "" {
		host = "sumi-desktop"
	}
	var sysProxy string
	if c.detectSystemProxy != nil {
		sysProxy = c.detectSystemProxy(context.Background())
	}
	return desktopServerState{
		ServerURL:        cur,
		DefaultLocalURL:  defaultServerURL,
		IsLocal:          cur == defaultServerURL,
		ComputerStatus:   c.rt.status(),
		HasComputerToken: c.rt.hasComputerToken(),
		Hostname:         host,
		OS:               detectOS(),
		HTTPProxy:        c.rt.httpProxy(),
		SystemHTTPProxy:  sysProxy,
	}
}

func (c *controlServer) authorize(w http.ResponseWriter, r *http.Request) bool {
	// Only the currently active Sumi origin (or our own loopback offline page) may call the control bridge.
	origin := strings.TrimRight(strings.TrimSpace(r.Header.Get("Origin")), "/")
	allowedOrigin := c.rt.serverURL()
	if origin != "" {
		if origin != allowedOrigin && origin != c.baseURL {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return false
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return false
	}

	auth := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if auth == r.Header.Get("Authorization") || subtle.ConstantTimeCompare([]byte(auth), []byte(c.token)) != 1 {
		writeControlJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized", "message": "Invalid desktop control token"})
		return false
	}
	return true
}

func validateExternalURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 {
		return "", errors.New("invalid URL")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", errors.New("invalid URL")
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
		if parsed.Host == "" {
			return "", errors.New("URL host is required")
		}
	case "mailto":
		if strings.TrimSpace(parsed.Opaque) == "" && strings.TrimSpace(parsed.Path) == "" {
			return "", errors.New("mailto address is required")
		}
	default:
		return "", errors.New("unsupported URL scheme")
	}
	return parsed.String(), nil
}

func (c *controlServer) handleServer(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}

	switch r.Method {
	case http.MethodGet:
		writeControlJSON(w, http.StatusOK, c.currentState())
	case http.MethodPost:
		var req struct {
			ServerURL string `json:"server_url"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid JSON body"})
			return
		}
		state, err := c.onSwitch(r.Context(), req.ServerURL)
		if err != nil {
			status := http.StatusBadRequest
			code := "invalid_argument"
			if errors.Is(err, errServerUnreachable) {
				status = http.StatusBadGateway
				code = "server_unreachable"
			}
			writeControlJSON(w, status, map[string]string{"error": code, "message": err.Error()})
			return
		}
		writeControlJSON(w, http.StatusOK, state)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (c *controlServer) handleProxy(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onSetProxy == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Proxy handler unavailable"})
		return
	}
	var req struct {
		HTTPProxy string `json:"http_proxy"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid JSON body"})
		return
	}
	state, err := c.onSetProxy(r.Context(), req.HTTPProxy)
	if err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": err.Error()})
		return
	}
	writeControlJSON(w, http.StatusOK, state)
}

func (c *controlServer) handleProxyTest(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		HTTPProxy string `json:"http_proxy"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid JSON body"})
		return
	}
	normalized, err := computer.NormalizeHTTPProxy(req.HTTPProxy)
	if err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": err.Error()})
		return
	}
	if normalized == "" {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Enter a proxy URL to test"})
		return
	}
	probe := c.probeProxy
	if probe == nil {
		probe = computer.ProbeHTTPProxy
	}
	latency, err := probe(r.Context(), normalized)
	if err != nil {
		writeControlJSON(w, http.StatusOK, map[string]any{
			"ok":         false,
			"http_proxy": normalized,
			"message":    err.Error(),
		})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"http_proxy": normalized,
		"latency_ms": max(int64(1), latency.Milliseconds()),
	})
}

func (c *controlServer) handleReconnect(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onReconnect == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Reconnect handler unavailable"})
		return
	}
	if err := c.onReconnect(r.Context()); err != nil {
		status := http.StatusBadGateway
		code := "server_unreachable"
		if !errors.Is(err, errServerUnreachable) {
			status = http.StatusInternalServerError
			code = "reconnect_failed"
		}
		writeControlJSON(w, status, map[string]string{"error": code, "message": err.Error()})
		return
	}
	writeControlJSON(w, http.StatusOK, c.currentState())
}

func (c *controlServer) handleComputerPair(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onPair == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Computer pairing unavailable"})
		return
	}
	ticket, err := c.onPair(r.Context())
	if err != nil {
		c.logger.Warn("Cannot start computer pairing", "error", err.Error())
		writeControlJSON(w, http.StatusBadGateway, map[string]string{"error": "pairing_failed", "message": err.Error()})
		return
	}
	writeControlJSON(w, http.StatusOK, ticket)
}

func (c *controlServer) handleOpenURL(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid JSON body"})
		return
	}
	target, err := validateExternalURL(req.URL)
	if err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": err.Error()})
		return
	}
	if c.onOpenURL == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Browser launcher unavailable"})
		return
	}
	if err := c.onOpenURL(target); err != nil {
		c.logger.Warn("Cannot open external URL in browser", "error", err.Error())
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "open_failed", "message": "Unable to open URL in browser"})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleHideWindow lets the Web UI dismiss the window after it closed its own
// overlays, so the close shortcut hides Sumi instead of quitting it.
func (c *controlServer) handleHideWindow(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onHideWindow == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Window control unavailable"})
		return
	}
	if err := c.onHideWindow(); err != nil {
		c.logger.Warn("Cannot hide the desktop window", "error", err.Error())
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "hide_failed", "message": "Unable to hide the window"})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleRevealWindow signals that the Web UI has painted its first styled frame so
// the hidden main window can be revealed without a cold-start flash.
func (c *controlServer) handleRevealWindow(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onRevealWindow == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Window control unavailable"})
		return
	}
	if err := c.onRevealWindow(); err != nil {
		c.logger.Warn("Cannot reveal the desktop window", "error", err.Error())
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "reveal_failed", "message": "Unable to reveal the window"})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

const (
	maxDesktopSaveFileBytes  = 100 << 20 // 100 MiB
	maxDesktopCopyImageBytes = 50 << 20  // 50 MiB
)

func sanitizeDownloadFilename(raw string) string {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "download"
	}
	// Strip path components and control characters so Save dialogs always receive a bare filename.
	if idx := strings.LastIndexAny(name, `/\`); idx >= 0 {
		name = name[idx+1:]
	}
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == ':' {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." {
		return "download"
	}
	return name
}

func readBoundedBody(body io.Reader, maxBytes int64) ([]byte, bool, error) {
	if body == nil {
		return nil, false, nil
	}
	data, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(data)) > maxBytes {
		return nil, true, nil
	}
	return data, false, nil
}

// handleSaveFile prompts the native Save dialog and writes the downloaded payload to disk
// because WKWebView does not perform browser downloads for `<a download>` links.
func (c *controlServer) handleSaveFile(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onSaveFile == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "File saving unavailable"})
		return
	}
	data, tooLarge, err := readBoundedBody(r.Body, maxDesktopSaveFileBytes)
	if err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Unable to read file body"})
		return
	}
	if tooLarge {
		writeControlJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "too_large", "message": "File exceeds maximum desktop download size"})
		return
	}
	filename := sanitizeDownloadFilename(r.URL.Query().Get("filename"))
	saved, err := c.onSaveFile(r.Context(), filename, data)
	if err != nil {
		c.logger.Warn("Cannot save downloaded file", "filename", filename, "error", err.Error())
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "save_failed", "message": "Unable to save file"})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]any{"ok": true, "saved": saved})
}

// handleCopyImage writes an image directly to the OS clipboard so pasting into another
// conversation works reliably inside WKWebView regardless of origin or image format.
func (c *controlServer) handleCopyImage(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.onCopyImage == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Image clipboard unavailable"})
		return
	}
	data, tooLarge, err := readBoundedBody(r.Body, maxDesktopCopyImageBytes)
	if err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Unable to read image body"})
		return
	}
	if tooLarge {
		writeControlJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "too_large", "message": "Image exceeds maximum clipboard size"})
		return
	}
	if len(data) == 0 {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Image payload is empty"})
		return
	}
	if err := c.onCopyImage(data); err != nil {
		c.logger.Warn("Cannot copy image to clipboard", "error", err.Error())
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "copy_failed", "message": "Unable to copy image"})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (c *controlServer) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.updater == nil {
		writeControlJSON(w, http.StatusOK, updateStatus{State: updateStateIdle})
		return
	}
	writeControlJSON(w, http.StatusOK, c.updater.currentStatus())
}

func (c *controlServer) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.updater == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Updater unavailable"})
		return
	}
	writeControlJSON(w, http.StatusOK, c.updater.checkManual(r.Context()))
}

func (c *controlServer) handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.updater == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Updater unavailable"})
		return
	}
	if err := c.updater.apply(); err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "update_unavailable", "message": err.Error()})
		return
	}
	writeControlJSON(w, http.StatusOK, c.updater.currentStatus())
}

func (c *controlServer) handleUpdateCommit(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.updater == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Updater unavailable"})
		return
	}
	var req struct {
		AppState map[string]any `json:"app_state"`
	}
	// Cap handoff payload size; never log app_state because it may include unsaved drafts.
	if r.Body != nil {
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid JSON body"})
			return
		}
	}
	if err := c.updater.commitRestart(req.AppState); err != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "commit_failed", "message": err.Error()})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (c *controlServer) handleUpdateHandoff(w http.ResponseWriter, r *http.Request) {
	if !c.authorize(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if c.updater == nil {
		writeControlJSON(w, http.StatusOK, map[string]any{"handoff": nil})
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]any{"handoff": c.updater.takeStartupHandoff()})
}

func writeControlJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
