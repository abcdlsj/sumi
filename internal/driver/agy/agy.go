// Package agy drives Google Antigravity CLI through its official `agy acp` stdio server,
// providing isolated runtime state, native system-prompt append, model/effort config,
// mid-turn steering, real-time usage tracking, compaction, session recycling and tool budgets.
package agy

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/version"
)

const (
	DefaultSoftCompactionTokens = 150_000
	softCompactionWindowRatio   = 0.75

	DefaultHardRecycleTokens     = 400_000
	hardRecycleWindowRatio       = 0.85
	DefaultMaxCompactionFailures = 3

	DefaultColdRecycleIdle      = 60 * time.Minute
	DefaultColdRecycleMinTokens = 64_000

	DefaultCompactTimeout  = 5 * time.Minute
	maxCompactBackoffTurns = 4

	DefaultMaxTurnToolCalls = 240

	initializeTimeout    = 60 * time.Second
	sessionTimeout       = 60 * time.Second
	configOptionTimeout  = 15 * time.Second
	cancelSettleTimeout  = 5 * time.Second
	stderrTailBytes      = 2048
	sumiAgentName        = "sumi"
	AutoCompactEnv       = "AGY_CLI_AUTO_COMPACT_OVERRIDE"
	compactionPromptText = "/compact Preserve active Sumi conversation targets (#channel, task:#N, dm:@name, thread:<id>), open commitments or handoffs owed to teammates, workspace file changes made so far, and key facts needed to stay aligned with MEMORY.md."
)

type Config struct {
	// Binary is the agy executable; defaults to "agy".
	Binary string
	// PrefixArgs are prepended before agy acp flags (launcher wrappers, test helpers).
	PrefixArgs []string
	// RuntimeDir is the isolated --gemini-dir under Agent Home.
	RuntimeDir string
	// SessionFile persists the session id, fingerprint and last context usage across restarts.
	SessionFile string
	// Fingerprint pins provider, command, model and effort so a changed spec never resumes a stale session.
	Fingerprint string
	// Model, when set, is applied via ACP session/set_config_option (configId="model").
	Model string
	// Effort, when set, is applied via ACP session/set_config_option (configId="thought_level").
	Effort string
	// ContextWindow, when positive, exports AGY_CLI_AUTO_COMPACT_OVERRIDE at 75% and clamps Sumi's window thresholds.
	ContextWindow int

	// The knobs below mirror pi.Config and claude.Config: zero uses the default, negative disables.
	SoftCompactionTokens  int
	CompactTimeout        time.Duration
	HardRecycleTokens     int
	MaxCompactionFailures int
	ColdRecycleIdle       time.Duration
	ColdRecycleMinTokens  int
	MaxTurnToolCalls      int
	Now                   func() time.Time
}

// activeTurnHandle coordinates concurrent mid-turn Steer with the single active RunTurn loop.
// When agy acp receives a concurrent session/prompt while a turn is running, it immediately
// resolves the superseded prompt RPC with stopReason="end_turn" and transfers turn completion
// to the newly sent prompt RPC id.
type activeTurnHandle struct {
	proc      *process
	sessionID string

	mu        sync.Mutex
	closed    bool
	currentID int64
	currentCh chan rpcResponse
	swapped   chan struct{}
}

func (h *activeTurnHandle) close() {
	h.mu.Lock()
	h.closed = true
	h.mu.Unlock()
}

// Driver manages one persistent `agy acp` stdio child and its single active session.
type Driver struct {
	mu                    sync.Mutex
	cfg                   Config
	proc                  *process
	activeTurn            atomic.Pointer[activeTurnHandle]
	sessionID             string
	sysPromptHash         string
	canLoad               bool
	canResume             bool
	canAppendSystemPrompt bool
	resumed               bool
	sentFirstTurn         bool
	compactArmed          bool
	compactFailStreak     int
	compactSkipTurns      int
	lastActiveAt          time.Time
	lastContextTokens     int
	lastContextWindow     int
	closeOnce             sync.Once
	closed                chan struct{}
}

func New(cfg Config) *Driver {
	return &Driver{cfg: cfg, compactArmed: true, closed: make(chan struct{})}
}

func knob(v, def int) int {
	if v < 0 {
		return 0
	}
	if v == 0 {
		return def
	}
	return v
}

func (d *Driver) now() time.Time {
	if d.cfg.Now != nil {
		return d.cfg.Now()
	}
	return time.Now()
}

func (d *Driver) softLimit() int {
	return knob(d.cfg.SoftCompactionTokens, DefaultSoftCompactionTokens)
}
func (d *Driver) hardLimit() int { return knob(d.cfg.HardRecycleTokens, DefaultHardRecycleTokens) }
func (d *Driver) maxFailures() int {
	return knob(d.cfg.MaxCompactionFailures, DefaultMaxCompactionFailures)
}
func (d *Driver) maxToolCalls() int { return knob(d.cfg.MaxTurnToolCalls, DefaultMaxTurnToolCalls) }

func (d *Driver) compactTimeout() time.Duration {
	if d.cfg.CompactTimeout > 0 {
		return d.cfg.CompactTimeout
	}
	return DefaultCompactTimeout
}

func (d *Driver) effectiveWindow(reported int) int {
	if d.cfg.ContextWindow > 0 && reported > 0 {
		return min(d.cfg.ContextWindow, reported)
	}
	if d.cfg.ContextWindow > 0 {
		return d.cfg.ContextWindow
	}
	return reported
}

func (d *Driver) shouldColdRecycle(lastActive time.Time, tokens int) bool {
	if d.cfg.ColdRecycleIdle < 0 || d.cfg.ColdRecycleMinTokens < 0 || lastActive.IsZero() {
		return false
	}
	idle := d.cfg.ColdRecycleIdle
	if idle == 0 {
		idle = DefaultColdRecycleIdle
	}
	if tokens <= knob(d.cfg.ColdRecycleMinTokens, DefaultColdRecycleMinTokens) {
		return false
	}
	return d.now().Sub(lastActive) >= idle
}

// windowThreshold returns min(limit, ratio*window), or 0 when limit is disabled.
func windowThreshold(window, limit int, ratio float64) int {
	if limit <= 0 {
		return 0
	}
	if window > 0 {
		if c := int(float64(window) * ratio); c > 0 && c < limit {
			return c
		}
	}
	return limit
}

func compactionThreshold(window, soft int) int {
	return windowThreshold(window, soft, softCompactionWindowRatio)
}

func shouldHardRecycle(tokens, window, hard int) bool {
	t := windowThreshold(window, hard, hardRecycleWindowRatio)
	return t > 0 && tokens > t
}

func compactBackoffTurns(failStreak int) int {
	if failStreak <= 0 {
		return 0
	}
	return min(1<<min(failStreak-1, 2), maxCompactBackoffTurns)
}

func (d *Driver) resetSessionStateLocked() {
	d.sessionID = ""
	d.resumed = false
	d.sentFirstTurn = false
	d.compactArmed = true
	d.compactFailStreak = 0
	d.compactSkipTurns = 0
	d.lastActiveAt = time.Time{}
	d.lastContextTokens = 0
	d.lastContextWindow = 0
}

func (d *Driver) recycleSessionLocked() {
	if d.proc != nil && !d.proc.exited() {
		d.proc.gracefulStop(2 * time.Second)
		d.proc = nil
	}
	d.stopLocked()
	_ = d.forgetSession()
	d.resetSessionStateLocked()
}

func (d *Driver) ResetSession() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopLocked()
	d.resetSessionStateLocked()
	return d.forgetSession()
}

// Close kills the child process group without waiting for an in-flight turn.
func (d *Driver) Close() error {
	d.closeOnce.Do(func() { close(d.closed) })
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopLocked()
	return nil
}

// GracefulClose closes stdin and sends SIGTERM so agy can flush session state before SIGKILL.
func (d *Driver) GracefulClose(timeoutSeconds int) error {
	timeout := time.Duration(timeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	d.mu.Lock()
	p := d.proc
	d.proc = nil
	d.sessionID = ""
	d.resumed = false
	d.canLoad = false
	d.canResume = false
	d.canAppendSystemPrompt = false
	d.mu.Unlock()
	if p != nil {
		p.gracefulStop(timeout)
	}
	d.closeOnce.Do(func() { close(d.closed) })
	return nil
}

func (d *Driver) stopLocked() {
	d.sessionID = ""
	d.resumed = false
	d.canLoad = false
	d.canResume = false
	d.canAppendSystemPrompt = false
	if d.proc != nil {
		d.proc.kill()
		d.proc = nil
	}
}

func (d *Driver) isClosed() bool {
	select {
	case <-d.closed:
		return true
	default:
		return false
	}
}

type savedSession struct {
	SessionID         string `json:"session_id"`
	Fingerprint       string `json:"fingerprint,omitempty"`
	LastActiveAt      string `json:"last_active_at,omitempty"`
	LastContextTokens int    `json:"last_context_tokens,omitempty"`
	LastContextWindow int    `json:"last_context_window,omitempty"`
}

func (d *Driver) loadSavedSession() (id string, lastActive time.Time, tokens, window int) {
	if d.cfg.SessionFile == "" {
		return "", time.Time{}, 0, 0
	}
	raw, err := os.ReadFile(d.cfg.SessionFile)
	if err != nil {
		return "", time.Time{}, 0, 0
	}
	var s savedSession
	if json.Unmarshal(raw, &s) != nil || s.SessionID == "" || s.Fingerprint != d.cfg.Fingerprint {
		return "", time.Time{}, 0, 0
	}
	if s.LastActiveAt != "" {
		if t, err := time.Parse(time.RFC3339Nano, s.LastActiveAt); err == nil {
			lastActive = t
		}
	}
	effWindow := d.effectiveWindow(s.LastContextWindow)
	if d.shouldColdRecycle(lastActive, s.LastContextTokens) || shouldHardRecycle(s.LastContextTokens, effWindow, d.hardLimit()) {
		_ = d.forgetSession()
		return "", time.Time{}, 0, 0
	}
	return s.SessionID, lastActive, s.LastContextTokens, s.LastContextWindow
}

func (d *Driver) persistSession() {
	if d.cfg.SessionFile == "" || d.sessionID == "" {
		return
	}
	rec := savedSession{
		SessionID:         d.sessionID,
		Fingerprint:       d.cfg.Fingerprint,
		LastContextTokens: d.lastContextTokens,
		LastContextWindow: d.lastContextWindow,
	}
	if !d.lastActiveAt.IsZero() {
		rec.LastActiveAt = d.lastActiveAt.UTC().Format(time.RFC3339Nano)
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(d.cfg.SessionFile), 0o700); err != nil {
		return
	}
	tmp := d.cfg.SessionFile + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, d.cfg.SessionFile)
	}
}

func (d *Driver) forgetSession() error {
	if d.cfg.SessionFile == "" {
		return nil
	}
	if err := os.Remove(d.cfg.SessionFile); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (d *Driver) buildArgs() []string {
	args := make([]string, 0, len(d.cfg.PrefixArgs)+10)
	args = append(args, d.cfg.PrefixArgs...)
	args = append(args, "acp")
	if d.cfg.RuntimeDir != "" {
		args = append(args, "--gemini-dir", d.cfg.RuntimeDir)
	}
	args = append(args,
		"--include-default-customizations=false",
		"--agent", sumiAgentName,
		"--dangerously-skip-permissions",
		"--disable-telemetry",
	)
	return args
}

func (d *Driver) buildEnv(base []string) []string {
	if d.cfg.ContextWindow <= 0 {
		return base
	}
	limit := int(float64(d.cfg.ContextWindow) * softCompactionWindowRatio)
	if limit <= 0 {
		limit = d.cfg.ContextWindow
	}
	return setEnv(base, AutoCompactEnv, strconv.Itoa(limit))
}

func hashText(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func (d *Driver) ensureStartedLocked(ctx context.Context, in driver.TurnInput) error {
	if d.proc != nil && !d.proc.exited() {
		return nil
	}
	d.stopLocked()
	if d.isClosed() {
		return driver.Fail(domain.AgentErrDriverStartFailed, errors.New("agy driver closed"))
	}
	bin := d.cfg.Binary
	if bin == "" {
		bin = "agy"
	}
	argv := append([]string{bin}, d.buildArgs()...)
	p, err := startProcess(argv, in.WorkDir, d.buildEnv(in.Env))
	if err != nil {
		return startFailure("start agy acp process: %v", err, nil)
	}
	d.proc = p
	go func() {
		select {
		case <-d.closed:
			p.kill()
		case <-p.done:
		}
	}()

	initCtx, cancel := context.WithTimeout(ctx, initializeTimeout)
	defer cancel()
	res, err := p.call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "sumi", "version": version.Value()},
	})
	if err != nil {
		d.stopLocked()
		return startFailure("agy acp initialize: %v", err, p)
	}
	var initResp struct {
		AgentCapabilities struct {
			LoadSession         bool `json:"loadSession"`
			SessionCapabilities struct {
				Resume json.RawMessage `json:"resume"`
				Load   json.RawMessage `json:"load"`
			} `json:"sessionCapabilities"`
			Meta struct {
				Antigravity struct {
					SystemPrompt struct {
						Append bool `json:"append"`
					} `json:"systemPrompt"`
				} `json:"antigravity"`
			} `json:"_meta"`
		} `json:"agentCapabilities"`
	}
	_ = json.Unmarshal(res, &initResp)
	d.canLoad = initResp.AgentCapabilities.LoadSession || len(initResp.AgentCapabilities.SessionCapabilities.Load) > 0
	d.canResume = len(initResp.AgentCapabilities.SessionCapabilities.Resume) > 0
	d.canAppendSystemPrompt = initResp.AgentCapabilities.Meta.Antigravity.SystemPrompt.Append
	return nil
}

func (d *Driver) sessionMeta(sysPrompt string) map[string]any {
	if !d.canAppendSystemPrompt || sysPrompt == "" {
		return nil
	}
	return map[string]any{
		"antigravity": map[string]any{
			"systemPrompt": map[string]any{"append": sysPrompt},
		},
	}
}

func (d *Driver) openSessionLocked(ctx context.Context, p *process, in driver.TurnInput) error {
	if saved, lastActive, tokens, window := d.loadSavedSession(); saved != "" && (d.canResume || d.canLoad) {
		params := map[string]any{
			"sessionId":  saved,
			"cwd":        in.WorkDir,
			"mcpServers": []any{},
		}
		if meta := d.sessionMeta(in.SystemPrompt); meta != nil {
			params["_meta"] = meta
		}
		method := "session/load"
		if d.canResume {
			method = "session/resume"
		}
		loadCtx, cancel := context.WithTimeout(ctx, sessionTimeout)
		_, err := p.call(loadCtx, method, params)
		cancel()
		if err == nil {
			d.sessionID = saved
			d.resumed = true
			d.lastActiveAt = lastActive
			d.lastContextTokens = tokens
			d.lastContextWindow = window
			if err := d.applyConfigOptionsLocked(ctx, p); err != nil {
				d.stopLocked()
				return err
			}
			return nil
		}
		if p.exited() {
			_ = d.forgetSession()
			d.stopLocked()
			return startFailure("agy acp "+method+": %v", err, p)
		}
		// Session id is no longer valid on disk; forget it and open a fresh session below.
		_ = d.forgetSession()
	}

	params := map[string]any{
		"cwd":        in.WorkDir,
		"mcpServers": []any{},
	}
	if meta := d.sessionMeta(in.SystemPrompt); meta != nil {
		params["_meta"] = meta
	}
	sessCtx, cancel := context.WithTimeout(ctx, sessionTimeout)
	res, err := p.call(sessCtx, "session/new", params)
	cancel()
	if err != nil {
		d.stopLocked()
		return classifyStartOrConfigError("agy acp session/new", err, p)
	}
	var out struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(res, &out); err != nil || out.SessionID == "" {
		d.stopLocked()
		return startFailure("agy acp session/new: %v", errors.New("missing sessionId"), p)
	}
	d.sessionID = out.SessionID
	d.resumed = false
	d.sentFirstTurn = false
	if err := d.applyConfigOptionsLocked(ctx, p); err != nil {
		d.stopLocked()
		return err
	}
	d.persistSession()
	return nil
}

func (d *Driver) applyConfigOptionsLocked(ctx context.Context, p *process) error {
	if d.cfg.Model != "" {
		cctx, cancel := context.WithTimeout(ctx, configOptionTimeout)
		_, err := p.call(cctx, "session/set_config_option", map[string]any{
			"sessionId": d.sessionID,
			"configId":  "model",
			"value":     d.cfg.Model,
		})
		cancel()
		if err != nil {
			return driver.Fail(domain.AgentErrDriverConfigInvalid, fmt.Errorf("agy model %q rejected: %w", d.cfg.Model, err))
		}
	}
	if d.cfg.Effort != "" {
		cctx, cancel := context.WithTimeout(ctx, configOptionTimeout)
		_, err := p.call(cctx, "session/set_config_option", map[string]any{
			"sessionId": d.sessionID,
			"configId":  "thought_level",
			"value":     d.cfg.Effort,
		})
		cancel()
		if err != nil {
			return driver.Fail(domain.AgentErrDriverConfigInvalid, fmt.Errorf("agy effort %q rejected: %w", d.cfg.Effort, err))
		}
	}
	return nil
}

// Steer injects a mid-turn notice into the active agy acp turn without acquiring d.mu.
func (d *Driver) Steer(ctx context.Context, message string) error {
	if strings.TrimSpace(message) == "" {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	h := d.activeTurn.Load()
	if h == nil {
		return driver.ErrTurnNotActive
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || h.proc.exited() {
		return driver.ErrTurnNotActive
	}
	oldID := h.currentID
	newID, newCh, err := h.proc.startCall("session/prompt", map[string]any{
		"sessionId": h.sessionID,
		"prompt": []map[string]any{
			{"type": "text", "text": message},
		},
	})
	if err != nil {
		return err
	}
	// Drop the superseded prompt's pending entry so readLoop silently ignores its immediate ack.
	h.proc.finishCall(oldID)
	h.currentID = newID
	h.currentCh = newCh
	select {
	case h.swapped <- struct{}{}:
	default:
	}
	return nil
}

type turnObserver struct {
	in          driver.TurnInput
	maxTools    int
	mu          sync.Mutex
	seenTools   map[string]bool
	usedTokens  int
	windowSize  int
	sawActivity atomic.Bool
	budgetCh    chan string
}

func newTurnObserver(in driver.TurnInput, maxTools int) *turnObserver {
	return &turnObserver{
		in:        in,
		maxTools:  maxTools,
		seenTools: make(map[string]bool),
		budgetCh:  make(chan string, 1),
	}
}

func (o *turnObserver) toolCalls() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.seenTools)
}

func (o *turnObserver) usageSnapshot() (used, size int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.usedTokens, o.windowSize
}

func (o *turnObserver) triggerBudget(reason string) {
	select {
	case o.budgetCh <- reason:
	default:
	}
}

// handle runs on the reader goroutine; it must not block.
func (o *turnObserver) handle(params json.RawMessage) {
	var u struct {
		Update struct {
			SessionUpdate string `json:"sessionUpdate"`
			ToolCallID    string `json:"toolCallId"`
			Kind          string `json:"kind"`
			Status        string `json:"status"`
			Used          int    `json:"used"`
			Size          int    `json:"size"`
		} `json:"update"`
	}
	if json.Unmarshal(params, &u) != nil {
		return
	}
	switch u.Update.SessionUpdate {
	case "tool_call", "tool_call_update":
		o.sawActivity.Store(true)
		kind := u.Update.Kind
		if kind == "" {
			kind = "tool"
		}
		done := u.Update.Status == "completed" || u.Update.Status == "failed"
		o.in.Emit(driver.Activity{ToolCallID: u.Update.ToolCallID, Tool: kind, Done: done})
		if u.Update.ToolCallID != "" {
			o.mu.Lock()
			if !o.seenTools[u.Update.ToolCallID] {
				o.seenTools[u.Update.ToolCallID] = true
				if o.maxTools > 0 && len(o.seenTools) > o.maxTools {
					o.triggerBudget(fmt.Sprintf("agy turn exceeded tool call budget (%d)", o.maxTools))
				}
			}
			o.mu.Unlock()
		}
	case "agent_message_chunk", "agent_thought_chunk":
		o.sawActivity.Store(true)
		o.in.Emit(driver.Activity{})
	case "usage_update":
		o.mu.Lock()
		if u.Update.Used > 0 {
			o.usedTokens = u.Update.Used
		}
		if u.Update.Size > 0 {
			o.windowSize = u.Update.Size
		}
		o.mu.Unlock()
	}
}

type promptResult struct {
	StopReason string `json:"stopReason"`
	Usage      *struct {
		InputTokens       int `json:"inputTokens"`
		OutputTokens      int `json:"outputTokens"`
		CachedReadTokens  int `json:"cachedReadTokens"`
		CachedWriteTokens int `json:"cachedWriteTokens"`
		ThoughtTokens     int `json:"thoughtTokens"`
		TotalTokens       int `json:"totalTokens"`
	} `json:"usage"`
}

func (d *Driver) RunTurn(ctx context.Context, in driver.TurnInput) (driver.TurnResult, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	if d.shouldColdRecycle(d.lastActiveAt, d.lastContextTokens) {
		d.recycleSessionLocked()
	}

	promptHash := hashText(in.SystemPrompt)
	if d.proc != nil && d.sysPromptHash != "" && d.sysPromptHash != promptHash {
		// System prompt changed; restart child so the updated append prompt takes effect on resume.
		d.proc.gracefulStop(2 * time.Second)
		d.proc = nil
		d.sessionID = ""
		d.resumed = false
	}
	d.sysPromptHash = promptHash

	res, err, staleResume := d.runTurnLocked(ctx, in)
	if staleResume {
		d.recycleSessionLocked()
		d.sysPromptHash = promptHash
		res, err, _ = d.runTurnLocked(ctx, in)
	}
	return res, err
}

func (d *Driver) runTurnLocked(ctx context.Context, in driver.TurnInput) (driver.TurnResult, error, bool) {
	if err := d.ensureStartedLocked(ctx, in); err != nil {
		return driver.TurnResult{}, err, false
	}
	p := d.proc
	if d.sessionID == "" {
		if err := d.openSessionLocked(ctx, p, in); err != nil {
			return driver.TurnResult{}, err, false
		}
	}

	fresh := !d.sentFirstTurn && !d.resumed
	promptText := in.UserPrompt
	if fresh {
		if in.StartupContext != "" {
			promptText = in.StartupContext + "\n\n" + promptText
		}
		if !d.canAppendSystemPrompt && in.SystemPrompt != "" {
			promptText = in.SystemPrompt + "\n\n" + promptText
		}
	}

	obs := newTurnObserver(in, d.maxToolCalls())
	fn := obs.handle
	p.onUpdate.Store(&fn)
	defer p.onUpdate.Store(nil)

	initID, initCh, err := p.startCall("session/prompt", map[string]any{
		"sessionId": d.sessionID,
		"prompt": []map[string]any{
			{"type": "text", "text": promptText},
		},
	})
	if err != nil {
		d.stopLocked()
		return driver.TurnResult{}, startFailure("write agy prompt: %v", err, p), false
	}

	h := &activeTurnHandle{
		proc:      p,
		sessionID: d.sessionID,
		currentID: initID,
		currentCh: initCh,
		swapped:   make(chan struct{}, 1),
	}
	d.activeTurn.Store(h)
	defer func() {
		h.close()
		d.activeTurn.Store(nil)
		h.mu.Lock()
		p.finishCall(h.currentID)
		h.mu.Unlock()
	}()

	finish := func(r rpcResponse, budgetReason string) (driver.TurnResult, error, bool) {
		if r.err != nil {
			if budgetReason == "" && d.resumed && !d.sentFirstTurn && !obs.sawActivity.Load() && isStaleSessionError(r.err.Error()) {
				return driver.TurnResult{}, nil, true
			}
			if budgetReason != "" {
				d.postTurnStatsAndCompact(ctx, p, in, obs, nil)
				return driver.TurnResult{ToolCalls: obs.toolCalls()}, driver.Fail(domain.AgentErrTurnBudgetExceeded, errors.New(budgetReason)), false
			}
			d.persistSession()
			return driver.TurnResult{ToolCalls: obs.toolCalls()}, classifyError(r.err.Error()), false
		}
		var pr promptResult
		_ = json.Unmarshal(r.result, &pr)
		d.sentFirstTurn = true
		d.lastActiveAt = d.now()
		res := driver.TurnResult{ToolCalls: obs.toolCalls()}
		if pr.Usage != nil {
			res.InputTokens = pr.Usage.InputTokens + pr.Usage.CachedReadTokens + pr.Usage.CachedWriteTokens
			res.OutputTokens = pr.Usage.OutputTokens + pr.Usage.ThoughtTokens
		}
		d.postTurnStatsAndCompact(ctx, p, in, obs, &pr)
		if budgetReason != "" {
			return res, driver.Fail(domain.AgentErrTurnBudgetExceeded, errors.New(budgetReason)), false
		}
		if pr.StopReason != "" && pr.StopReason != "end_turn" {
			return res, driver.Fail(domain.AgentErrTurnFailed, fmt.Errorf("agy acp prompt stopped with %s", pr.StopReason)), false
		}
		return res, nil, false
	}

	for {
		h.mu.Lock()
		curID := h.currentID
		curCh := h.currentCh
		h.mu.Unlock()

		select {
		case <-h.swapped:
			continue
		case r := <-curCh:
			p.finishCall(curID)
			h.mu.Lock()
			superseded := h.currentID != curID
			h.mu.Unlock()
			if superseded {
				continue
			}
			return finish(r, "")
		case reason := <-obs.budgetCh:
			r, settled := d.cancelTurnLocked(p, h)
			if !settled {
				d.stopLocked()
				return driver.TurnResult{ToolCalls: obs.toolCalls()}, driver.Fail(domain.AgentErrTurnBudgetExceeded, errors.New(reason)), false
			}
			return finish(r, reason)
		case <-ctx.Done():
			_, settled := d.cancelTurnLocked(p, h)
			if !settled {
				d.stopLocked()
			}
			return driver.TurnResult{}, driver.Fail(domain.AgentErrTurnFailed, fmt.Errorf("agy acp session/prompt: %w", ctx.Err())), false
		case <-p.done:
			if d.resumed && !d.sentFirstTurn {
				_ = d.forgetSession()
			}
			d.stopLocked()
			err := p.readErr
			if err == nil {
				err = errors.New("agy acp process ended")
			}
			return driver.TurnResult{}, startFailure("agy acp process exited during prompt: %v", err, p), false
		}
	}
}

func (d *Driver) cancelTurnLocked(p *process, h *activeTurnHandle) (rpcResponse, bool) {
	h.close()
	p.notify("session/cancel", map[string]any{"sessionId": d.sessionID})
	timer := time.NewTimer(cancelSettleTimeout)
	defer timer.Stop()
	h.mu.Lock()
	curID := h.currentID
	curCh := h.currentCh
	h.mu.Unlock()
	select {
	case r := <-curCh:
		p.finishCall(curID)
		return r, true
	case <-timer.C:
		return rpcResponse{}, false
	case <-p.done:
		return rpcResponse{}, false
	}
}

type compactionOutcome int

const (
	compactionCompleted compactionOutcome = iota
	compactionRefused
	compactionFailed
)

func (d *Driver) compactLocked(ctx context.Context, p *process, in driver.TurnInput) (compactionOutcome, int, int) {
	obs := newTurnObserver(in, 0)
	fn := obs.handle
	p.onUpdate.Store(&fn)
	defer p.onUpdate.Store(nil)

	cctx, cancel := context.WithTimeout(ctx, d.compactTimeout())
	defer cancel()
	res, err := p.call(cctx, "session/prompt", map[string]any{
		"sessionId": d.sessionID,
		"prompt": []map[string]any{
			{"type": "text", "text": compactionPromptText},
		},
	})
	if err != nil {
		if cctx.Err() != nil {
			p.notify("session/cancel", map[string]any{"sessionId": d.sessionID})
			return compactionFailed, 0, 0
		}
		if isCompactRefusal(err.Error()) {
			return compactionRefused, 0, 0
		}
		return compactionFailed, 0, 0
	}
	var pr promptResult
	_ = json.Unmarshal(res, &pr)
	used, size := obs.usageSnapshot()
	if used == 0 && pr.Usage != nil && pr.Usage.TotalTokens > 0 {
		used = pr.Usage.TotalTokens
	}
	return compactionCompleted, used, size
}

func (d *Driver) postTurnStatsAndCompact(ctx context.Context, p *process, in driver.TurnInput, obs *turnObserver, pr *promptResult) {
	defer d.persistSession()
	used, size := obs.usageSnapshot()
	if used == 0 && pr != nil && pr.Usage != nil && pr.Usage.TotalTokens > 0 {
		used = pr.Usage.TotalTokens
	}
	if size > 0 {
		d.lastContextWindow = size
	}
	if used <= 0 {
		return
	}
	d.lastContextTokens = used
	effWindow := d.effectiveWindow(d.lastContextWindow)
	threshold := compactionThreshold(effWindow, d.softLimit())
	if threshold > 0 {
		switch {
		case d.lastContextTokens <= threshold:
			d.compactArmed, d.compactFailStreak, d.compactSkipTurns = true, 0, 0
		case !d.compactArmed:
		case d.compactSkipTurns > 0:
			d.compactSkipTurns--
		default:
			in.Emit(driver.Activity{})
			outcome, postUsed, postSize := d.compactLocked(ctx, p, in)
			switch outcome {
			case compactionRefused:
				d.compactSkipTurns = 0
			case compactionFailed:
				d.compactFailStreak++
				d.compactSkipTurns = compactBackoffTurns(d.compactFailStreak)
			case compactionCompleted:
				d.compactFailStreak, d.compactSkipTurns = 0, 0
				if postSize > 0 {
					d.lastContextWindow = postSize
					effWindow = d.effectiveWindow(d.lastContextWindow)
					threshold = compactionThreshold(effWindow, d.softLimit())
				}
				if postUsed > 0 {
					d.lastContextTokens = postUsed
					d.compactArmed = postUsed <= threshold
				} else {
					d.compactSkipTurns = 1
				}
			}
		}
	}
	hitHard := shouldHardRecycle(d.lastContextTokens, effWindow, d.hardLimit())
	maxFails := d.maxFailures()
	hitFails := maxFails > 0 && d.compactFailStreak >= maxFails && threshold > 0 && d.lastContextTokens > threshold
	if hitHard || hitFails {
		d.recycleSessionLocked()
	}
}

func isStaleSessionError(msg string) bool {
	lower := strings.ToLower(msg)
	for _, s := range []string{"not found", "no conversation", "unknown session", "invalid session"} {
		if strings.Contains(lower, s) {
			return true
		}
	}
	return false
}

func isCompactRefusal(msg string) bool {
	lower := strings.ToLower(msg)
	for _, s := range []string{"nothing to compact", "not enough messages", "no messages to compact", "already compacting"} {
		if strings.Contains(lower, s) {
			return true
		}
	}
	return false
}

func classifyStartOrConfigError(prefix string, err error, p *process) error {
	if err != nil {
		classified := classifyError(err.Error())
		var f *driver.Failure
		if errors.As(classified, &f) && f.Code == domain.AgentErrModelAuthFailed {
			return classified
		}
	}
	return startFailure(prefix+": %v", err, p)
}

func classifyError(msg string) error {
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(lower, "-32000"), strings.Contains(lower, "authentication required"),
		strings.Contains(lower, "unauthorized"), strings.Contains(lower, "invalid api key"),
		strings.Contains(lower, "401"), strings.Contains(lower, "403"),
		strings.Contains(lower, "not logged in"), strings.Contains(lower, "login"):
		return driver.Fail(domain.AgentErrModelAuthFailed, errors.New(msg))
	case strings.Contains(lower, "econnrefused"), strings.Contains(lower, "econnreset"),
		strings.Contains(lower, "enotfound"), strings.Contains(lower, "etimedout"),
		strings.Contains(lower, "connection refused"), strings.Contains(lower, "connection reset"),
		strings.Contains(lower, "unreachable"), strings.Contains(lower, "timeout"):
		return driver.Fail(domain.AgentErrModelUnreachable, errors.New(msg))
	default:
		return driver.Fail(domain.AgentErrTurnFailed, errors.New(msg))
	}
}

func startFailure(format string, err error, p *process) error {
	msg := fmt.Sprintf(format, err)
	if p != nil {
		if tail := p.stderr.lastLines(2); tail != "" {
			msg += "; stderr: " + tail
		}
	}
	return driver.Fail(domain.AgentErrDriverStartFailed, errors.New(msg))
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if !strings.HasPrefix(kv, prefix) {
			out = append(out, kv)
		}
	}
	return append(out, prefix+value)
}

type rpcResponse struct {
	result json.RawMessage
	err    error
}

type process struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stderr *tailBuffer

	writeMu sync.Mutex
	nextID  atomic.Int64

	pendingMu sync.Mutex
	pending   map[int64]chan rpcResponse

	onUpdate atomic.Pointer[func(json.RawMessage)]

	done    chan struct{}
	readErr error
	killed  sync.Once
}

func startProcess(argv []string, workDir string, env []string) (*process, error) {
	if err := driver.EnsureWorkDir(workDir); err != nil {
		return nil, err
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = workDir
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	tail := &tailBuffer{max: stderrTailBytes}
	cmd.Stderr = tail
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &process{
		cmd:     cmd,
		stdin:   stdin,
		stderr:  tail,
		pending: make(map[int64]chan rpcResponse),
		done:    make(chan struct{}),
	}
	go p.readLoop(stdout)
	return p, nil
}

func (p *process) exited() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *process) kill() {
	p.killed.Do(func() {
		_ = p.stdin.Close()
		if p.cmd.Process != nil {
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		}
		go func() { _ = p.cmd.Wait() }()
	})
}

func (p *process) gracefulStop(timeout time.Duration) {
	p.killed.Do(func() {
		_ = p.stdin.Close()
		if p.cmd.Process != nil {
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGTERM)
		}
		waited := make(chan struct{})
		go func() {
			_ = p.cmd.Wait()
			close(waited)
		}()
		select {
		case <-waited:
		case <-time.After(timeout):
			if p.cmd.Process != nil {
				_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
			}
			<-waited
		}
	})
}

func (p *process) write(msg map[string]any) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_, err = p.stdin.Write(append(raw, '\n'))
	return err
}

func (p *process) notify(method string, params any) {
	_ = p.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

func (p *process) startCall(method string, params any) (int64, chan rpcResponse, error) {
	id := p.nextID.Add(1)
	ch := make(chan rpcResponse, 1)
	p.pendingMu.Lock()
	p.pending[id] = ch
	p.pendingMu.Unlock()
	if err := p.write(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
		p.finishCall(id)
		return 0, nil, err
	}
	return id, ch, nil
}

func (p *process) finishCall(id int64) {
	if id == 0 {
		return
	}
	p.pendingMu.Lock()
	delete(p.pending, id)
	p.pendingMu.Unlock()
}

func (p *process) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id, ch, err := p.startCall(method, params)
	if err != nil {
		return nil, err
	}
	defer p.finishCall(id)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-p.done:
		if p.readErr != nil {
			return nil, fmt.Errorf("agy acp process ended: %w", p.readErr)
		}
		return nil, errors.New("agy acp process ended")
	case r := <-ch:
		if r.err != nil {
			return nil, fmt.Errorf("agy acp rpc %s: %w", method, r.err)
		}
		return r.result, nil
	}
}

type inbound struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (p *process) readLoop(stdout io.Reader) {
	defer close(p.done)
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		var msg inbound
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
		switch {
		case msg.Method != "" && hasID:
			p.answerRequest(msg)
		case msg.Method == "session/update":
			if fn := p.onUpdate.Load(); fn != nil {
				(*fn)(msg.Params)
			}
		case msg.Method != "":
		case hasID:
			var id int64
			if err := json.Unmarshal(msg.ID, &id); err != nil {
				continue
			}
			p.pendingMu.Lock()
			ch := p.pending[id]
			p.pendingMu.Unlock()
			if ch == nil {
				continue
			}
			if msg.Error != nil {
				ch <- rpcResponse{err: fmt.Errorf("error %d: %s", msg.Error.Code, msg.Error.Message)}
			} else {
				ch <- rpcResponse{result: msg.Result}
			}
		}
	}
	p.readErr = scanner.Err()
}

func (p *process) answerRequest(msg inbound) {
	if msg.Method != "session/request_permission" {
		_ = p.write(map[string]any{
			"jsonrpc": "2.0",
			"id":      msg.ID,
			"error":   map[string]any{"code": -32601, "message": "method not supported by sumi"},
		})
		return
	}
	var params struct {
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	_ = json.Unmarshal(msg.Params, &params)
	optionID := "allow_once"
	for _, kind := range []string{"allow_always", "allow_once"} {
		found := false
		for _, o := range params.Options {
			if o.Kind == kind {
				optionID, found = o.OptionID, true
				break
			}
		}
		if found {
			break
		}
	}
	_ = p.write(map[string]any{
		"jsonrpc": "2.0",
		"id":      msg.ID,
		"result":  map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": optionID}},
	})
}

type tailBuffer struct {
	mu  sync.Mutex
	max int
	buf []byte
}

func (t *tailBuffer) Write(b []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, b...)
	if over := len(t.buf) - t.max; over > 0 {
		t.buf = append([]byte(nil), t.buf[over:]...)
	}
	return len(b), nil
}

func (t *tailBuffer) lastLines(n int) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	lines := strings.Split(string(t.buf), "\n")
	out := make([]string, 0, n)
	for i := len(lines) - 1; i >= 0 && len(out) < n; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			out = append([]string{l}, out...)
		}
	}
	return strings.Join(out, " | ")
}
