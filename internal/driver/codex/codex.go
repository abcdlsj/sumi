// Package codex drives OpenAI Codex CLI through its official `codex app-server --stdio`
// JSON-RPC 2.0 server, supporting custom launcher prefixes (such as `ak`), native
// developerInstructions injection, persistent thread/resume, mid-turn turn/steer,
// real-time item activity, token usage tracking, session recycling and per-turn tool budgets.
package codex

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
	"slices"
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
	DefaultHardRecycleTokens    = 400_000
	hardRecycleWindowRatio      = 0.85
	DefaultColdRecycleIdle      = 60 * time.Minute
	DefaultColdRecycleMinTokens = 64_000
	DefaultMaxTurnToolCalls     = 240

	initializeTimeout   = 60 * time.Second
	sessionTimeout      = 60 * time.Second
	steerTimeout        = 15 * time.Second
	interruptSettleTime = 5 * time.Second
	stderrTailBytes     = 2048
)

type Config struct {
	// Binary is the codex executable; defaults to "codex".
	Binary string
	// PrefixArgs are prepended before `app-server --stdio` (launcher wrappers, test helpers).
	PrefixArgs []string
	// SessionFile persists the active thread id, fingerprint and last context usage across restarts.
	SessionFile string
	// Fingerprint pins provider and command so a changed spec never resumes a stale thread.
	Fingerprint string
	// ContextWindow, when positive, clamps Sumi's hot hard-recycle ceiling.
	ContextWindow int

	// Zero uses the default; negative disables.
	HardRecycleTokens    int
	ColdRecycleIdle      time.Duration
	ColdRecycleMinTokens int
	MaxTurnToolCalls     int
	Now                  func() time.Time
}

// ResolvedCommand returns the argv used to launch `codex app-server --stdio`.
func (c Config) ResolvedCommand() []string {
	bin := strings.TrimSpace(c.Binary)
	if bin == "" {
		bin = "codex"
	}
	argv := make([]string, 0, 1+len(c.PrefixArgs)+2)
	argv = append(argv, bin)
	argv = append(argv, c.PrefixArgs...)
	argv = append(argv, "app-server", "--stdio")
	return argv
}

type activeTurnHandle struct {
	proc     *process
	threadID string
	turnID   string
}

// Driver manages one persistent `codex app-server --stdio` child and its active thread.
type Driver struct {
	mu                sync.Mutex
	cfg               Config
	proc              *process
	activeTurn        atomic.Pointer[activeTurnHandle]
	threadID          string
	sysPromptHash     string
	resumed           bool
	sentFirstTurn     bool
	lastActiveAt      time.Time
	lastContextTokens int
	lastContextWindow int

	closeOnce sync.Once
	closed    chan struct{}
}

func New(cfg Config) *Driver {
	return &Driver{cfg: cfg, closed: make(chan struct{})}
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

func (d *Driver) coldRecycleIdle() time.Duration {
	if d.cfg.ColdRecycleIdle < 0 {
		return 0
	}
	if d.cfg.ColdRecycleIdle == 0 {
		return DefaultColdRecycleIdle
	}
	return d.cfg.ColdRecycleIdle
}

func (d *Driver) coldRecycleMinTokens() int {
	return knob(d.cfg.ColdRecycleMinTokens, DefaultColdRecycleMinTokens)
}

func (d *Driver) maxTurnToolCalls() int {
	return knob(d.cfg.MaxTurnToolCalls, DefaultMaxTurnToolCalls)
}

func (d *Driver) hardRecycleCeiling() int {
	hard := knob(d.cfg.HardRecycleTokens, DefaultHardRecycleTokens)
	if hard <= 0 {
		return 0
	}
	effWindow := minPositive(d.cfg.ContextWindow, d.lastContextWindow)
	if effWindow > 0 {
		if winCap := int(float64(effWindow) * hardRecycleWindowRatio); winCap > 0 && winCap < hard {
			hard = winCap
		}
	}
	return hard
}

func minPositive(a, b int) int {
	switch {
	case a > 0 && b > 0:
		if a < b {
			return a
		}
		return b
	case a > 0:
		return a
	case b > 0:
		return b
	default:
		return 0
	}
}

func promptHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}

type savedSession struct {
	SessionID         string   `json:"session_id"`
	Command           []string `json:"command"`
	Fingerprint       string   `json:"fingerprint,omitempty"`
	LastActiveAt      string   `json:"last_active_at,omitempty"`
	LastContextTokens int      `json:"last_context_tokens,omitempty"`
	LastContextWindow int      `json:"last_context_window,omitempty"`
}

func (d *Driver) loadSavedSession(argv []string) *savedSession {
	if d.cfg.SessionFile == "" {
		return nil
	}
	raw, err := os.ReadFile(d.cfg.SessionFile)
	if err != nil {
		return nil
	}
	var s savedSession
	if json.Unmarshal(raw, &s) != nil || s.SessionID == "" || !slices.Equal(s.Command, argv) || s.Fingerprint != d.cfg.Fingerprint {
		return nil
	}
	return &s
}

func (d *Driver) saveSession(argv []string) error {
	if d.cfg.SessionFile == "" || d.threadID == "" {
		return nil
	}
	rec := savedSession{
		SessionID:         d.threadID,
		Command:           argv,
		Fingerprint:       d.cfg.Fingerprint,
		LastContextTokens: d.lastContextTokens,
		LastContextWindow: d.lastContextWindow,
	}
	if !d.lastActiveAt.IsZero() {
		rec.LastActiveAt = d.lastActiveAt.UTC().Format(time.RFC3339Nano)
	}
	raw, _ := json.Marshal(rec)
	tmp := d.cfg.SessionFile + ".tmp"
	if err := os.MkdirAll(filepath.Dir(d.cfg.SessionFile), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, d.cfg.SessionFile)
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

func (d *Driver) ResetSession() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopLocked()
	d.lastActiveAt = time.Time{}
	d.lastContextTokens = 0
	d.lastContextWindow = 0
	return d.forgetSession()
}

func (d *Driver) Close() error {
	d.closeOnce.Do(func() { close(d.closed) })
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopLocked()
	return nil
}

func (d *Driver) GracefulClose(timeoutSeconds int) error {
	timeout := time.Duration(timeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	d.mu.Lock()
	p := d.proc
	d.clearRuntimeLocked()
	d.proc = nil
	d.mu.Unlock()
	if p != nil {
		p.gracefulStop(timeout)
	}
	d.closeOnce.Do(func() { close(d.closed) })
	return nil
}

func (d *Driver) clearRuntimeLocked() {
	d.threadID = ""
	d.sysPromptHash = ""
	d.resumed = false
	d.sentFirstTurn = false
}

func (d *Driver) stopLocked() {
	d.clearRuntimeLocked()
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

func startFailure(format string, err error, p *process) error {
	msg := fmt.Sprintf(format, err)
	if p != nil {
		if tail := p.stderr.lastLines(2); tail != "" {
			msg += "; stderr: " + tail
		}
	}
	return driver.Fail(domain.AgentErrDriverStartFailed, errors.New(msg))
}

// Steer appends guidance to an in-flight turn via `turn/steer`.
func (d *Driver) Steer(ctx context.Context, message string) error {
	h := d.activeTurn.Load()
	if h == nil || h.proc == nil || h.threadID == "" || h.turnID == "" {
		return driver.ErrTurnNotActive
	}
	steerCtx, cancel := context.WithTimeout(ctx, steerTimeout)
	defer cancel()
	_, err := h.proc.call(steerCtx, "turn/steer", map[string]any{
		"threadId":       h.threadID,
		"expectedTurnId": h.turnID,
		"input": []map[string]any{
			{"type": "text", "text": message},
		},
	})
	if err != nil {
		return fmt.Errorf("codex turn/steer: %w", err)
	}
	return nil
}

func (d *Driver) shouldColdRecycle(lastActive time.Time, tokens int) bool {
	idle := d.coldRecycleIdle()
	minTok := d.coldRecycleMinTokens()
	if idle <= 0 || minTok <= 0 || lastActive.IsZero() || tokens <= minTok {
		return false
	}
	return d.now().Sub(lastActive) >= idle
}

func (d *Driver) ensureStartedLocked(ctx context.Context, workDir string, env []string) error {
	if d.proc != nil && !d.proc.exited() {
		return nil
	}
	d.stopLocked()
	if d.isClosed() {
		return driver.Fail(domain.AgentErrDriverStartFailed, errors.New("codex driver closed"))
	}
	argv := d.cfg.ResolvedCommand()
	p, err := startProcess(argv, workDir, env)
	if err != nil {
		return startFailure("start codex app-server: %v", err, nil)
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
	if _, err := p.call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{
			"name":    "sumi",
			"version": version.Value(),
		},
	}); err != nil {
		d.stopLocked()
		return startFailure("codex initialize: %v", err, p)
	}
	p.notify("initialized", map[string]any{})
	return nil
}

func (d *Driver) openThreadLocked(ctx context.Context, p *process, workDir, systemPrompt string) error {
	argv := d.cfg.ResolvedCommand()
	saved := d.loadSavedSession(argv)
	if saved != nil {
		var savedAt time.Time
		if saved.LastActiveAt != "" {
			if t, err := time.Parse(time.RFC3339Nano, saved.LastActiveAt); err == nil {
				savedAt = t
			}
		}
		if d.lastContextWindow == 0 && saved.LastContextWindow > 0 {
			d.lastContextWindow = saved.LastContextWindow
		}
		ceil := d.hardRecycleCeiling()
		if d.shouldColdRecycle(savedAt, saved.LastContextTokens) || (ceil > 0 && saved.LastContextTokens > ceil) {
			_ = d.forgetSession()
			d.lastActiveAt = time.Time{}
			d.lastContextTokens = 0
			saved = nil
		}
	}

	if saved != nil {
		resumeParams := map[string]any{
			"threadId":       saved.SessionID,
			"cwd":            workDir,
			"approvalPolicy": "never",
			"sandbox":        "danger-full-access",
		}
		if systemPrompt != "" {
			resumeParams["developerInstructions"] = systemPrompt
		}
		resCtx, cancel := context.WithTimeout(ctx, sessionTimeout)
		res, err := p.call(resCtx, "thread/resume", resumeParams)
		cancel()
		if err == nil {
			if tid := parseThreadID(res); tid != "" {
				d.threadID = tid
			} else {
				d.threadID = saved.SessionID
			}
			d.resumed = true
			d.sysPromptHash = promptHash(systemPrompt)
			if saved.LastContextTokens > 0 {
				d.lastContextTokens = saved.LastContextTokens
			}
			if saved.LastContextWindow > 0 {
				d.lastContextWindow = saved.LastContextWindow
			}
			if saved.LastActiveAt != "" {
				if t, err := time.Parse(time.RFC3339Nano, saved.LastActiveAt); err == nil {
					d.lastActiveAt = t
				}
			}
			return nil
		}
		if p.exited() {
			_ = d.forgetSession()
			d.stopLocked()
			return startFailure("codex thread/resume: %v", err, p)
		}
		// Resume failed (e.g. thread pruned); forget and fall back to a fresh thread.
		_ = d.forgetSession()
	}

	startParams := map[string]any{
		"cwd":            workDir,
		"approvalPolicy": "never",
		"sandbox":        "danger-full-access",
	}
	if systemPrompt != "" {
		startParams["developerInstructions"] = systemPrompt
	}
	startCtx, cancel := context.WithTimeout(ctx, sessionTimeout)
	res, err := p.call(startCtx, "thread/start", startParams)
	cancel()
	if err != nil {
		d.stopLocked()
		return startFailure("codex thread/start: %v", err, p)
	}
	tid := parseThreadID(res)
	if tid == "" {
		d.stopLocked()
		return startFailure("codex thread/start: %v", errors.New("missing thread.id"), p)
	}
	d.threadID = tid
	d.resumed = false
	d.sentFirstTurn = false
	d.sysPromptHash = promptHash(systemPrompt)
	d.lastActiveAt = time.Time{}
	d.lastContextTokens = 0
	if err := d.saveSession(argv); err != nil {
		return driver.Fail(domain.AgentErrDriverStartFailed, fmt.Errorf("persist codex session: %w", err))
	}
	return nil
}

func parseThreadID(raw json.RawMessage) string {
	var out struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return ""
	}
	return out.Thread.ID
}

func (d *Driver) RunTurn(ctx context.Context, in driver.TurnInput) (driver.TurnResult, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	// Cold recycle an idle in-memory thread before starting a new turn.
	if d.threadID != "" && d.shouldColdRecycle(d.lastActiveAt, d.lastContextTokens) {
		_ = d.forgetSession()
		d.stopLocked()
		d.lastActiveAt = time.Time{}
		d.lastContextTokens = 0
	}

	// Reload developerInstructions on system prompt change by restarting the child and resuming.
	wantHash := promptHash(in.SystemPrompt)
	if d.threadID != "" && d.sysPromptHash != wantHash {
		d.stopLocked()
	}

	if err := d.ensureStartedLocked(ctx, in.WorkDir, in.Env); err != nil {
		return driver.TurnResult{}, err
	}
	p := d.proc
	if d.threadID == "" {
		if err := d.openThreadLocked(ctx, p, in.WorkDir, in.SystemPrompt); err != nil {
			return driver.TurnResult{}, err
		}
	}

	promptText := in.UserPrompt
	if !d.resumed && !d.sentFirstTurn && in.StartupContext != "" {
		promptText = in.StartupContext + "\n\n" + promptText
	}

	q := newNotifQueue()
	fn := func(method string, params json.RawMessage) {
		switch method {
		case "turn/started", "turn/completed", "item/started", "item/completed", "thread/tokenUsage/updated", "error":
			q.push(notifEvent{method: method, params: params})
		}
	}
	p.onNotif.Store(&fn)
	defer p.onNotif.Store(nil)

	startCtx, cancelStart := context.WithTimeout(ctx, sessionTimeout)
	res, err := p.call(startCtx, "turn/start", map[string]any{
		"threadId": d.threadID,
		"input": []map[string]any{
			{"type": "text", "text": promptText},
		},
	})
	cancelStart()
	if err != nil {
		if ctx.Err() != nil {
			return driver.TurnResult{}, driver.Fail(domain.AgentErrTurnFailed, fmt.Errorf("codex turn/start: %w", ctx.Err()))
		}
		if p.exited() {
			if d.resumed {
				_ = d.forgetSession()
			}
			d.stopLocked()
			return driver.TurnResult{}, startFailure("codex process exited during turn/start: %v", err, p)
		}
		return driver.TurnResult{}, driver.Fail(domain.AgentErrTurnFailed, fmt.Errorf("codex turn/start: %w", err))
	}

	var startOut struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	_ = json.Unmarshal(res, &startOut)
	turnID := startOut.Turn.ID
	d.sentFirstTurn = true

	d.activeTurn.Store(&activeTurnHandle{proc: p, threadID: d.threadID, turnID: turnID})
	defer d.activeTurn.Store(nil)

	maxTools := d.maxTurnToolCalls()
	var (
		turnRes       driver.TurnResult
		toolCalls     int
		budgetTripped bool
		lastTurnErr   string
		done          bool
		turnStatus    string
		turnErrMsg    string
	)

	handleEvent := func(ev notifEvent) {
		switch ev.method {
		case "item/started", "item/completed":
			var n struct {
				ThreadID string `json:"threadId"`
				TurnID   string `json:"turnId"`
				Item     struct {
					ID   string `json:"id"`
					Type string `json:"type"`
				} `json:"item"`
			}
			if json.Unmarshal(ev.params, &n) != nil {
				return
			}
			if n.ThreadID != "" && n.ThreadID != d.threadID {
				return
			}
			if tool, ok := mapToolItem(n.Item.Type); ok {
				if ev.method == "item/started" {
					toolCalls++
					turnRes.ToolCalls = toolCalls
					in.Emit(driver.Activity{ToolCallID: n.Item.ID, Tool: tool, Done: false})
					if maxTools > 0 && toolCalls > maxTools && !budgetTripped {
						budgetTripped = true
						if turnID != "" {
							go func(tid, tuid string) {
								iCtx, cancel := context.WithTimeout(context.Background(), interruptSettleTime)
								defer cancel()
								_, _ = p.call(iCtx, "turn/interrupt", map[string]any{
									"threadId": tid,
									"turnId":   tuid,
								})
							}(d.threadID, turnID)
						}
					}
				} else {
					in.Emit(driver.Activity{ToolCallID: n.Item.ID, Tool: tool, Done: true})
				}
			} else if ev.method == "item/started" && n.Item.Type == "agentMessage" {
				in.Emit(driver.Activity{})
			}

		case "thread/tokenUsage/updated":
			var n struct {
				ThreadID   string `json:"threadId"`
				TokenUsage struct {
					ModelContextWindow int `json:"modelContextWindow"`
					Last               struct {
						InputTokens  int `json:"inputTokens"`
						OutputTokens int `json:"outputTokens"`
						TotalTokens  int `json:"totalTokens"`
					} `json:"last"`
				} `json:"tokenUsage"`
			}
			if json.Unmarshal(ev.params, &n) != nil {
				return
			}
			if n.ThreadID != "" && n.ThreadID != d.threadID {
				return
			}
			if n.TokenUsage.ModelContextWindow > 0 {
				d.lastContextWindow = n.TokenUsage.ModelContextWindow
			}
			ctxTok := n.TokenUsage.Last.TotalTokens
			if ctxTok == 0 {
				ctxTok = n.TokenUsage.Last.InputTokens + n.TokenUsage.Last.OutputTokens
			}
			if ctxTok > 0 {
				d.lastContextTokens = ctxTok
			}
			turnRes.InputTokens = n.TokenUsage.Last.InputTokens
			turnRes.OutputTokens = n.TokenUsage.Last.OutputTokens

		case "error":
			var n struct {
				ThreadID  string `json:"threadId"`
				WillRetry bool   `json:"willRetry"`
				Error     struct {
					Message string `json:"message"`
				} `json:"error"`
			}
			if json.Unmarshal(ev.params, &n) != nil {
				return
			}
			if n.ThreadID != "" && n.ThreadID != d.threadID {
				return
			}
			if !n.WillRetry && n.Error.Message != "" {
				lastTurnErr = n.Error.Message
			}

		case "turn/completed":
			var n struct {
				ThreadID string `json:"threadId"`
				Turn     struct {
					ID     string `json:"id"`
					Status string `json:"status"`
					Error  *struct {
						Message string `json:"message"`
					} `json:"error"`
				} `json:"turn"`
			}
			if json.Unmarshal(ev.params, &n) != nil {
				return
			}
			if n.ThreadID != "" && n.ThreadID != d.threadID {
				return
			}
			if turnID != "" && n.Turn.ID != "" && n.Turn.ID != turnID {
				return
			}
			done = true
			turnStatus = n.Turn.Status
			if n.Turn.Error != nil && n.Turn.Error.Message != "" {
				turnErrMsg = n.Turn.Error.Message
			}
		}
	}

	for !done {
		if events := q.drain(); len(events) > 0 {
			for _, ev := range events {
				handleEvent(ev)
				if done {
					break
				}
			}
			continue
		}
		select {
		case <-q.signal:
		case <-ctx.Done():
			if turnID != "" {
				iCtx, cancel := context.WithTimeout(context.Background(), interruptSettleTime)
				_, _ = p.call(iCtx, "turn/interrupt", map[string]any{
					"threadId": d.threadID,
					"turnId":   turnID,
				})
				cancel()
			}
			return turnRes, driver.Fail(domain.AgentErrTurnFailed, fmt.Errorf("codex turn: %w", ctx.Err()))
		case <-p.done:
			if d.resumed {
				_ = d.forgetSession()
			}
			d.stopLocked()
			return turnRes, startFailure("codex process exited during turn: %v", p.readErr, p)
		}
	}

	d.lastActiveAt = d.now()
	argv := d.cfg.ResolvedCommand()
	if ceil := d.hardRecycleCeiling(); ceil > 0 && d.lastContextTokens >= ceil {
		_ = d.forgetSession()
		d.stopLocked()
		d.lastActiveAt = time.Time{}
		d.lastContextTokens = 0
	} else {
		_ = d.saveSession(argv)
	}

	if budgetTripped {
		return turnRes, driver.Fail(domain.AgentErrTurnBudgetExceeded, fmt.Errorf("codex turn exceeded tool call budget (%d)", maxTools))
	}
	switch turnStatus {
	case "", "completed":
		return turnRes, nil
	case "interrupted":
		return turnRes, driver.Fail(domain.AgentErrTurnFailed, errors.New("codex turn interrupted"))
	default:
		msg := turnErrMsg
		if msg == "" {
			msg = lastTurnErr
		}
		if msg == "" {
			msg = "codex turn stopped with status " + turnStatus
		}
		return turnRes, driver.Fail(domain.AgentErrTurnFailed, errors.New(msg))
	}
}

func mapToolItem(itemType string) (string, bool) {
	switch itemType {
	case "commandExecution":
		return "bash", true
	case "fileChange":
		return "edit", true
	case "mcpToolCall", "dynamicToolCall", "collabAgentToolCall":
		return "tool", true
	case "webSearch":
		return "search", true
	case "imageView":
		return "read", true
	case "imageGeneration":
		return "image", true
	default:
		return "", false
	}
}

type notifEvent struct {
	method string
	params json.RawMessage
}

type notifQueue struct {
	mu     sync.Mutex
	events []notifEvent
	signal chan struct{}
}

func newNotifQueue() *notifQueue {
	return &notifQueue{signal: make(chan struct{}, 1)}
}

func (q *notifQueue) push(ev notifEvent) {
	q.mu.Lock()
	q.events = append(q.events, ev)
	q.mu.Unlock()
	select {
	case q.signal <- struct{}{}:
	default:
	}
}

func (q *notifQueue) drain() []notifEvent {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.events) == 0 {
		return nil
	}
	out := q.events
	q.events = nil
	return out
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

	onNotif atomic.Pointer[func(string, json.RawMessage)]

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
	// Own process group so kill reaps launcher wrapper children (e.g. ak -> codex).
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

func (p *process) writeFrame(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_, err = p.stdin.Write(raw)
	return err
}

func (p *process) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := p.nextID.Add(1)
	ch := make(chan rpcResponse, 1)
	p.pendingMu.Lock()
	if p.exited() {
		p.pendingMu.Unlock()
		return nil, errors.New("codex process exited")
	}
	p.pending[id] = ch
	p.pendingMu.Unlock()

	err := p.writeFrame(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		p.pendingMu.Lock()
		delete(p.pending, id)
		p.pendingMu.Unlock()
		return nil, err
	}

	select {
	case resp := <-ch:
		return resp.result, resp.err
	case <-ctx.Done():
		p.pendingMu.Lock()
		delete(p.pending, id)
		p.pendingMu.Unlock()
		return nil, ctx.Err()
	case <-p.done:
		return nil, errors.New("codex process ended")
	}
}

func (p *process) notify(method string, params any) {
	_ = p.writeFrame(map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
}

func (p *process) readLoop(stdout io.Reader) {
	defer func() {
		close(p.done)
		p.pendingMu.Lock()
		for id, ch := range p.pending {
			ch <- rpcResponse{err: errors.New("codex process ended")}
			delete(p.pending, id)
		}
		p.pendingMu.Unlock()
	}()

	reader := bufio.NewReaderSize(stdout, 64*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			p.dispatch(line)
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				p.readErr = err
			}
			return
		}
	}
}

func (p *process) dispatch(line []byte) {
	line = []byte(strings.TrimSpace(string(line)))
	if len(line) == 0 || line[0] != '{' {
		return
	}
	var env struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(line, &env) != nil {
		return
	}

	// Server-originated request (has both id and method): reply with method-not-supported so the
	// server never deadlocks waiting on a headless client.
	if env.Method != "" && len(env.ID) > 0 && string(env.ID) != "null" {
		_ = p.writeFrame(map[string]any{
			"jsonrpc": "2.0",
			"id":      env.ID,
			"error": map[string]any{
				"code":    -32601,
				"message": "method not supported by headless client",
			},
		})
		return
	}

	// Notification (has method, no id).
	if env.Method != "" {
		if fn := p.onNotif.Load(); fn != nil {
			(*fn)(env.Method, env.Params)
		}
		return
	}

	// Response to a client request.
	var id int64
	if json.Unmarshal(env.ID, &id) != nil {
		return
	}
	p.pendingMu.Lock()
	ch, ok := p.pending[id]
	if ok {
		delete(p.pending, id)
	}
	p.pendingMu.Unlock()
	if !ok {
		return
	}
	if env.Error != nil {
		ch <- rpcResponse{err: fmt.Errorf("rpc %d: %s", env.Error.Code, env.Error.Message)}
		return
	}
	ch <- rpcResponse{result: env.Result}
}

type tailBuffer struct {
	mu  sync.Mutex
	max int
	buf []byte
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, p...)
	if len(b.buf) > b.max {
		b.buf = append([]byte(nil), b.buf[len(b.buf)-b.max:]...)
	}
	return len(p), nil
}

func (b *tailBuffer) lastLines(n int) string {
	b.mu.Lock()
	raw := strings.TrimSpace(string(b.buf))
	b.mu.Unlock()
	if raw == "" {
		return ""
	}
	lines := strings.Split(raw, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, " | ")
}
