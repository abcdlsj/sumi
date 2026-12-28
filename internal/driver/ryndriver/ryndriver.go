// Package ryndriver adapts github.com/abcdlsj/ryn Sessions to sumi's driver interfaces
// (SessionDriver, Steerer, GracefulCloser) and context-hygiene lifecycle semantics.
package ryndriver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/abcdlsj/ryn"
	agydriver "github.com/abcdlsj/ryn/adapter/agy"
	_ "github.com/abcdlsj/ryn/adapter/all"
	"github.com/abcdlsj/ryn/session"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
)

const (
	// DefaultHardRecycleTokens forces a clean session recycle when context grows past this ceiling.
	DefaultHardRecycleTokens = 400_000
	// DefaultColdRecycleIdle and DefaultColdRecycleMinTokens recycle large idle sessions once
	// the upstream prompt cache has cooled down.
	DefaultColdRecycleIdle      = 60 * time.Minute
	DefaultColdRecycleMinTokens = 64_000

	autoCompactWindowRatio = 0.75
	recycleWindowRatio     = 0.85

	// Providers that compact (claude, codex, pi) keep their session past compactWindowRatio of
	// a known window by compacting at a turn end instead of rotating into a fresh session.
	// Below recycleWindowRatio the compaction waits for compactQuietPeriod without a new turn,
	// so queued work runs first; above it the turn compacts before returning. A session is
	// rotated only when compaction fails or the context is past the ceiling again after one.
	compactWindowRatio = 0.70
	compactTimeout     = 10 * time.Minute
)

var compactQuietPeriod = 60 * time.Second

// CompactsBeforeRecycle reports whether sessions of this Sumi provider compact at a turn end
// instead of rotating once their context window is known.
func CompactsBeforeRecycle(provider string) bool {
	return providerCompacts(ResolveProvider(provider))
}

func providerCompacts(p ryn.Provider) bool {
	switch p {
	case ryn.ProviderClaude, ryn.ProviderCodex, ryn.ProviderPi:
		return true
	}
	return false
}

// HardRecycleCeiling computes the hard session recycle ceiling in tokens.
// When configuredWindow > 0, the user explicitly declared the agent's context window so
// the ceiling tracks 85% of min(configuredWindow, observedWindow) without clamping down
// to defaultLimit. When configuredWindow == 0, defaultLimit acts as the safety ceiling,
// further clamped to 85% of observedWindow when known.
func HardRecycleCeiling(configuredWindow, observedWindow, defaultLimit int) int {
	if defaultLimit <= 0 {
		return 0
	}
	effWindow := minPositive(configuredWindow, observedWindow)
	if configuredWindow > 0 && effWindow > 0 {
		return int(float64(effWindow) * recycleWindowRatio)
	}
	return capByWindow(effWindow, defaultLimit, recycleWindowRatio)
}

// ModelHardRecycleDefault returns the recommended turn-end session recycle ceiling for an agy model slug.
func ModelHardRecycleDefault(model string) int {
	return agydriver.ModelHardRecycleDefault(model)
}

// ResolveProvider maps a sumi ACP provider string to a ryn.Provider.
func ResolveProvider(provider string) ryn.Provider {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case domain.ACPProviderPi:
		return ryn.ProviderPi
	case domain.ACPProviderClaude:
		return ryn.ProviderClaude
	case domain.ACPProviderCodex:
		return ryn.ProviderCodex
	case domain.ACPProviderAgy:
		return ryn.ProviderAgy
	default:
		return ryn.ProviderACP
	}
}

// ProviderBinaries returns the default CLI binary names required on PATH for a known provider.
func ProviderBinaries(provider string) []string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case domain.ACPProviderPi:
		return []string{"pi"}
	case domain.ACPProviderClaude:
		return []string{"claude"}
	case domain.ACPProviderCodex:
		return []string{"codex"}
	case domain.ACPProviderAgy:
		return []string{"agy"}
	default:
		return nil
	}
}

// SessionStateFile returns the path of the persisted hygiene/session state JSON for a provider.
func SessionStateFile(homeDir, provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case domain.ACPProviderPi:
		return filepath.Join(homeDir, "pi-session.json")
	case domain.ACPProviderClaude:
		return filepath.Join(homeDir, "claude-session.json")
	case domain.ACPProviderCodex:
		return filepath.Join(homeDir, "codex-session.json")
	case domain.ACPProviderAgy:
		return filepath.Join(homeDir, "agy-session.json")
	default:
		return filepath.Join(homeDir, "acp-session.json")
	}
}

// Config configures a ryndriver.Driver wrapping a ryn.Session.
type Config struct {
	Provider      string
	Command       []string
	HomeDir       string
	SessionFile   string
	Fingerprint   string
	Model         string
	Effort        string
	ContextWindow int
	MCPServers    []ryn.MCPServer
	SkillDirs     []string

	// Optional recycle policy overrides; zero uses defaults, negative disables.
	HardRecycleTokens    int
	ColdRecycleIdle      time.Duration
	ColdRecycleMinTokens int

	// AfterOpen, if set, runs right after ryn.Open and before the first RunTurn spawns the child.
	// Used to reapply provider-specific isolated settings (e.g., pi_provider/pi_model/context_window).
	AfterOpen func() error

	// OpenFunc overrides ryn.Open for unit testing.
	OpenFunc func(ctx context.Context, cfg ryn.Config) (ryn.Session, error)
}

type persistedState struct {
	SessionID         string `json:"session_id,omitempty"`
	Fingerprint       string `json:"fingerprint,omitempty"`
	ActiveModel       string `json:"active_model,omitempty"`
	LastActiveAt      string `json:"last_active_at,omitempty"`
	LastContextTokens int    `json:"last_context_tokens,omitempty"`
	LastContextWindow int    `json:"last_context_window,omitempty"`
}

// Driver implements driver.SessionDriver, driver.Steerer, and driver.GracefulCloser via ryn.
type Driver struct {
	cfg      Config
	provider ryn.Provider
	storeKey string
	now      func() time.Time

	turnMu sync.Mutex

	mu                sync.Mutex
	sess              ryn.Session
	store             *session.FileStore
	workDir           string
	inTurn            bool
	turnCount         int
	sessionID         string
	activeModel       string
	lastContextTokens int
	lastContextWindow int
	lastActiveAt      time.Time

	// compacted is set by a successful compaction and cleared once a turn ends below the
	// compaction threshold, so an ineffective compaction is not repeated every turn.
	compacted     bool
	compactGen    uint64
	compactTimer  *time.Timer
	compactCancel context.CancelFunc
}

// New constructs a new Driver backed by github.com/abcdlsj/ryn.
func New(cfg Config) *Driver {
	p := ResolveProvider(cfg.Provider)
	if cfg.SessionFile == "" && cfg.HomeDir != "" {
		cfg.SessionFile = SessionStateFile(cfg.HomeDir, string(p))
	}
	d := &Driver{
		cfg:      cfg,
		provider: p,
		storeKey: string(p),
		now:      time.Now,
	}
	d.loadPersistedLocked()
	return d
}

// Provider returns the resolved ryn.Provider.
func (d *Driver) Provider() ryn.Provider {
	return d.provider
}

// ContextTokens returns the last observed context token count for this session.
func (d *Driver) ContextTokens() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.lastContextTokens
}

// ContextWindow returns the effective context window in tokens (0 if unknown).
func (d *Driver) ContextWindow() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return minPositive(d.cfg.ContextWindow, d.lastContextWindow)
}

// ActiveModel returns the most recently observed effective model slug.
func (d *Driver) ActiveModel() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.activeModel
}

// ShouldRecycle reports whether the session's current context usage exceeds its hard recycle ceiling.
func (d *Driver) ShouldRecycle() bool {
	d.mu.Lock()
	tokens := d.lastContextTokens
	ceiling := d.hardRecycleCeilingLocked()
	d.mu.Unlock()
	return ceiling > 0 && tokens > ceiling
}

// Compact triggers explicit context compaction on providers that support it (e.g., pi).
func (d *Driver) Compact(ctx context.Context) error {
	d.mu.Lock()
	sess := d.sess
	d.mu.Unlock()
	if sess == nil {
		return nil
	}
	if !sess.Capabilities().Compact {
		return nil
	}
	_, err := sess.Compact(ctx)
	return mapError(err)
}

// RunTurn executes one turn against the underlying ryn.Session.
func (d *Driver) RunTurn(ctx context.Context, in driver.TurnInput) (driver.TurnResult, error) {
	if err := driver.EnsureWorkDir(in.WorkDir); err != nil {
		return driver.TurnResult{}, driver.Fail(domain.AgentErrDriverStartFailed, err)
	}

	d.cancelPendingCompact()
	d.turnMu.Lock()
	defer d.turnMu.Unlock()

	sess, isFresh, err := d.ensureSession(ctx, in)
	if err != nil {
		return driver.TurnResult{}, mapError(err)
	}

	prompt := in.UserPrompt
	if isFresh && in.StartupContext != "" {
		prompt = in.StartupContext + "\n\n" + prompt
	}

	d.mu.Lock()
	d.inTurn = true
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.inTurn = false
		d.mu.Unlock()
	}()

	var toolCalls int
	sentModel := d.ActiveModel()
	res, err := sess.RunTurn(ctx, ryn.Turn{
		SystemPrompt: in.SystemPrompt,
		Prompt:       prompt,
		OnEvent: func(ev ryn.Event) {
			if m := strings.TrimSpace(ev.Model); m != "" && m != sentModel {
				sentModel = m
				d.mu.Lock()
				d.activeModel = m
				d.mu.Unlock()
				in.Emit(driver.Activity{Model: m})
			}
			switch ev.Type {
			case ryn.EventToolStarted:
				toolCalls++
				in.Emit(driver.Activity{
					ToolCallID: ev.ToolCallID,
					Tool:       ev.ToolName,
					Input:      ev.ToolInput,
				})
			case ryn.EventToolUpdated:
				in.Emit(driver.Activity{
					ToolCallID: ev.ToolCallID,
					Tool:       ev.ToolName,
					Output:     ev.Text,
				})
			case ryn.EventToolEnded:
				in.Emit(driver.Activity{
					ToolCallID: ev.ToolCallID,
					Tool:       ev.ToolName,
					Error:      ev.ToolError,
					DurationMs: ev.DurationMs,
					Done:       true,
				})
			case ryn.EventTextDelta, ryn.EventReasoningDelta, ryn.EventUsage:
				in.Emit(driver.Activity{})
			}
		},
	})
	if err != nil {
		var partial driver.TurnResult
		if res != nil {
			// Keep whatever the runtime billed before failing so usage accounting sees it.
			partial = driver.TurnResult{
				Model:                 strings.TrimSpace(res.Model),
				InputTokens:           int(res.Usage.InputTokens + res.Usage.CachedInputTokens),
				CachedInputTokens:     int(res.Usage.CachedInputTokens),
				CacheWriteInputTokens: int(res.Usage.CacheWriteInputTokens),
				OutputTokens:          int(res.Usage.OutputTokens),
				ToolCalls:             toolCalls,
			}
			if partial.Model != "" {
				d.mu.Lock()
				d.activeModel = partial.Model
				d.mu.Unlock()
			}
		}
		return partial, mapError(err)
	}

	if toolCalls == 0 && res.Metrics.ToolCalls > 0 {
		toolCalls = int(res.Metrics.ToolCalls)
	}
	billingInputTokens := int(res.Usage.InputTokens + res.Usage.CachedInputTokens)
	ctxWindow := int(res.Usage.ContextWindowTokens)
	// A Codex turn can bill many windows even when the CLI omits the window size.
	ctxTokens := int(res.Usage.ContextTokens)
	if ctxTokens <= 0 {
		ctxTokens = billingInputTokens
		if res.Usage.ContextRatio > 0 && res.Usage.ContextWindowTokens > 0 {
			if occupied := int(math.Round(res.Usage.ContextRatio * float64(res.Usage.ContextWindowTokens))); occupied > 0 {
				ctxTokens = occupied
			}
		}
	}
	model := strings.TrimSpace(res.Model)

	out := driver.TurnResult{
		FinalText:             res.Text,
		Model:                 model,
		InputTokens:           billingInputTokens,
		CachedInputTokens:     int(res.Usage.CachedInputTokens),
		CacheWriteInputTokens: int(res.Usage.CacheWriteInputTokens),
		OutputTokens:          int(res.Usage.OutputTokens),
		ToolCalls:             toolCalls,
	}

	d.mu.Lock()
	d.turnCount++
	if res.SessionID != "" {
		d.sessionID = res.SessionID
	}
	if model != "" {
		d.activeModel = model
	}
	if ctxTokens > 0 {
		d.lastContextTokens = ctxTokens
	}
	if ctxWindow > 0 {
		d.lastContextWindow = ctxWindow
	}
	d.lastActiveAt = d.now().UTC()
	action := d.turnEndActionLocked(sess.Capabilities().Compact)
	if action != turnEndRecycle {
		d.savePersistedLocked()
	}
	if action == turnEndScheduleCompact {
		d.scheduleCompactLocked()
	}
	d.mu.Unlock()

	switch action {
	case turnEndCompactNow:
		// A session closed meanwhile (stop, hot upgrade) keeps its state for resume.
		if err := d.compactSession(sess); err != nil && !errors.Is(err, errSessionGone) {
			_ = d.resetSessionInternal()
		}
	case turnEndRecycle:
		_ = d.resetSessionInternal()
	}

	return out, nil
}

// Steer injects a mid-turn notice into an active turn when supported by the provider.
func (d *Driver) Steer(ctx context.Context, message string) error {
	d.mu.Lock()
	sess := d.sess
	inTurn := d.inTurn
	d.mu.Unlock()

	if sess == nil || !inTurn {
		return driver.ErrTurnNotActive
	}
	if !sess.Capabilities().Steer {
		return driver.ErrSteerUnsupported
	}
	res, err := sess.Steer(ctx, message)
	if err != nil {
		switch ryn.CodeOf(err) {
		case ryn.ErrNoActiveTurn:
			return driver.ErrTurnNotActive
		case ryn.ErrUnsupportedCapability:
			return driver.ErrSteerUnsupported
		default:
			return mapError(err)
		}
	}
	if res.Status == ryn.ControlRejected {
		return driver.ErrTurnNotActive
	}
	return nil
}

// ResetSession closes any active ryn.Session and clears persisted session state so the next turn starts fresh.
func (d *Driver) ResetSession() error {
	d.mu.Lock()
	d.stopCompactLocked()
	d.mu.Unlock()
	d.turnMu.Lock()
	defer d.turnMu.Unlock()
	return d.resetSessionInternal()
}

func (d *Driver) resetSessionInternal() error {
	d.mu.Lock()
	d.stopCompactLocked()
	d.compacted = false
	sess := d.sess
	store := d.store
	d.sess = nil
	d.workDir = ""
	d.turnCount = 0
	d.sessionID = ""
	d.lastContextTokens = 0
	d.lastContextWindow = 0
	d.lastActiveAt = time.Time{}
	d.mu.Unlock()

	var firstErr error
	if sess != nil {
		if err := sess.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if store != nil {
		_ = store.Delete(d.storeKey)
	}
	if d.cfg.SessionFile != "" {
		_ = os.Remove(d.cfg.SessionFile)
		_ = os.Remove(rynStorePath(d.cfg.SessionFile))
	}
	return firstErr
}

// GracefulClose gives the underlying ryn.Session a bounded window to flush state before termination.
func (d *Driver) GracefulClose(timeoutSeconds int) error {
	if timeoutSeconds <= 0 {
		timeoutSeconds = 2
	}
	d.mu.Lock()
	d.stopCompactLocked()
	sess := d.sess
	d.sess = nil
	d.mu.Unlock()
	if sess == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSeconds)*time.Second)
	defer cancel()
	return sess.GracefulClose(ctx)
}

// Close terminates the underlying ryn.Session while keeping persisted session state intact for resume.
func (d *Driver) Close() error {
	d.mu.Lock()
	d.stopCompactLocked()
	sess := d.sess
	d.sess = nil
	d.mu.Unlock()
	if sess == nil {
		return nil
	}
	return sess.Close()
}

// claudeDisallowedTools removes Claude Code tools that schedule work outside a Sumi Turn (timers die with
// the process; use `sumi schedule`) or block on interactive human input that never arrives in a headless run.
var claudeDisallowedTools = []string{
	"CronCreate", "CronDelete", "CronList", "ScheduleWakeup",
	"EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree",
	"Workflow", "AskUserQuestion",
}

func (d *Driver) ensureSession(ctx context.Context, in driver.TurnInput) (ryn.Session, bool, error) {
	d.mu.Lock()
	now := d.now().UTC()
	coldRecycle := d.shouldColdRecycleLocked(now)
	ceiling := d.hardRecycleCeilingLocked()
	hardRecycle := ceiling > 0 && d.lastContextTokens > ceiling
	workDirChanged := d.sess != nil && d.workDir != "" && d.workDir != in.WorkDir
	existing := d.sess
	d.mu.Unlock()

	if coldRecycle || hardRecycle {
		_ = d.resetSessionInternal()
		existing = nil
	} else if workDirChanged {
		_ = d.Close()
		existing = nil
	}

	if existing != nil {
		return existing, false, nil
	}

	var fileStore *session.FileStore
	var hasPersistedRecord bool
	if d.cfg.SessionFile != "" {
		st, err := session.NewFileStore(rynStorePath(d.cfg.SessionFile))
		if err != nil {
			return nil, false, err
		}
		fileStore = st
		if rec, ok, getErr := st.Get(d.storeKey); getErr == nil && ok && rec != nil && rec.ProviderSessionID != "" {
			hasPersistedRecord = true
		}
	}

	envMap := sliceToEnvMap(in.Env)
	if d.provider == ryn.ProviderClaude && d.cfg.ContextWindow > 0 {
		autoLimit := max(domain.MinClaudeAutoCompactWindow, int(float64(d.cfg.ContextWindow)*autoCompactWindowRatio))
		envMap["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] = strconv.Itoa(autoLimit)
		// Gateway model IDs Claude Code does not recognize (e.g. "router") default to a 1M window;
		// declaring the real window keeps compaction working even when a launcher such as ak
		// strips the inherited auto-compact variable.
		envMap["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = strconv.Itoa(d.cfg.ContextWindow)
	}
	if d.provider == ryn.ProviderAgy && d.cfg.ContextWindow > 0 {
		autoLimit := int(float64(d.cfg.ContextWindow) * autoCompactWindowRatio)
		if autoLimit > 0 {
			envMap[agydriver.AutoCompactEnv] = strconv.Itoa(autoLimit)
		}
	}

	isoCfg := ryn.InheritHost()
	if d.provider != ryn.ProviderACP && d.cfg.HomeDir != "" {
		isoCfg = ryn.Isolated(filepath.Join(d.cfg.HomeDir, "runtime"))
	}

	effort := normalizeEffort(d.cfg.Effort)
	openCfg := ryn.Config{
		Provider:   d.provider,
		Command:    append([]string(nil), d.cfg.Command...),
		WorkDir:    in.WorkDir,
		Model:      d.cfg.Model,
		Effort:     effort,
		Env:        envMap,
		Isolation:  isoCfg,
		MCPServers: d.cfg.MCPServers,
		SkillDirs:  append([]string(nil), d.cfg.SkillDirs...),
	}
	if d.provider == ryn.ProviderClaude {
		openCfg.DisallowedTools = append([]string(nil), claudeDisallowedTools...)
	}
	if fileStore != nil {
		openCfg.SessionStore = fileStore
		openCfg.SessionKey = d.storeKey
	}

	openFn := d.cfg.OpenFunc
	if openFn == nil {
		openFn = ryn.Open
	}
	sess, err := openFn(ctx, openCfg)
	if err != nil {
		return nil, false, err
	}

	if d.cfg.AfterOpen != nil {
		if err := d.cfg.AfterOpen(); err != nil {
			_ = sess.Close()
			return nil, false, err
		}
	}

	d.mu.Lock()
	d.sess = sess
	d.store = fileStore
	d.workDir = in.WorkDir
	isFresh := !hasPersistedRecord && d.turnCount == 0
	d.mu.Unlock()

	return sess, isFresh, nil
}

func (d *Driver) loadPersistedLocked() {
	if d.cfg.SessionFile == "" {
		return
	}
	raw, err := os.ReadFile(d.cfg.SessionFile)
	if err != nil {
		return
	}
	var st persistedState
	if json.Unmarshal(raw, &st) != nil {
		return
	}
	if d.cfg.Fingerprint != "" && st.Fingerprint != "" && st.Fingerprint != d.cfg.Fingerprint {
		_ = os.Remove(d.cfg.SessionFile)
		_ = os.Remove(rynStorePath(d.cfg.SessionFile))
		return
	}
	d.sessionID = st.SessionID
	d.activeModel = st.ActiveModel
	d.lastContextTokens = st.LastContextTokens
	d.lastContextWindow = st.LastContextWindow
	if st.LastActiveAt != "" {
		if t, err := time.Parse(time.RFC3339Nano, st.LastActiveAt); err == nil {
			d.lastActiveAt = t
		}
	}
}

func (d *Driver) savePersistedLocked() {
	if d.cfg.SessionFile == "" {
		return
	}
	st := persistedState{
		SessionID:         d.sessionID,
		Fingerprint:       d.cfg.Fingerprint,
		ActiveModel:       d.activeModel,
		LastContextTokens: d.lastContextTokens,
		LastContextWindow: d.lastContextWindow,
	}
	if !d.lastActiveAt.IsZero() {
		st.LastActiveAt = d.lastActiveAt.UTC().Format(time.RFC3339Nano)
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	raw = append(raw, '\n')
	_ = os.MkdirAll(filepath.Dir(d.cfg.SessionFile), 0o700)
	tmp := d.cfg.SessionFile + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, d.cfg.SessionFile)
	}
}

func (d *Driver) resolvedModelLocked() string {
	if d.cfg.Model != "" {
		return d.cfg.Model
	}
	return d.activeModel
}

func (d *Driver) hardRecycleCeilingLocked() int {
	if d.cfg.HardRecycleTokens < 0 {
		return 0
	}
	if d.cfg.HardRecycleTokens > 0 {
		effWindow := minPositive(d.cfg.ContextWindow, d.lastContextWindow)
		return capByWindow(effWindow, d.cfg.HardRecycleTokens, recycleWindowRatio)
	}
	if w := d.compactWindowLocked(); w > 0 {
		// Compaction keeps the session small, so the fixed default ceiling does not apply.
		return int(float64(w) * recycleWindowRatio)
	}
	return HardRecycleCeiling(d.cfg.ContextWindow, d.lastContextWindow, d.defaultHardLimitForModel(d.resolvedModelLocked()))
}

func (d *Driver) defaultHardLimitForModel(model string) int {
	if d.provider == ryn.ProviderAgy {
		return agydriver.ModelHardRecycleDefault(model)
	}
	return DefaultHardRecycleTokens
}

func (d *Driver) shouldColdRecycleLocked(now time.Time) bool {
	if d.lastActiveAt.IsZero() || d.lastContextTokens <= 0 {
		return false
	}
	idle := d.cfg.ColdRecycleIdle
	if idle < 0 {
		return false
	}
	if idle == 0 {
		idle = DefaultColdRecycleIdle
	}
	minTokens := d.cfg.ColdRecycleMinTokens
	if minTokens < 0 {
		return false
	}
	if minTokens == 0 {
		minTokens = DefaultColdRecycleMinTokens
	}
	return d.lastContextTokens > minTokens && now.Sub(d.lastActiveAt) >= idle
}

func rynStorePath(sessionFile string) string {
	if strings.HasSuffix(sessionFile, ".json") {
		return strings.TrimSuffix(sessionFile, ".json") + ".ryn.json"
	}
	return sessionFile + ".ryn.json"
}

func normalizeEffort(effort string) string {
	e := strings.ToLower(strings.TrimSpace(effort))
	// ryn validates low|medium|high|xhigh; map sumi's "max" to "xhigh".
	if e == "max" {
		return "xhigh"
	}
	return e
}

func sliceToEnvMap(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			out[k] = v
		}
	}
	return out
}

func minPositive(a, b int) int {
	switch {
	case a > 0 && b > 0:
		return min(a, b)
	case a > 0:
		return a
	case b > 0:
		return b
	default:
		return 0
	}
}

func capByWindow(window, limit int, ratio float64) int {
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

func mapError(err error) error {
	if err == nil {
		return nil
	}
	var f *driver.Failure
	if errors.As(err, &f) {
		return err
	}
	switch ryn.CodeOf(err) {
	case ryn.ErrInvalidConfig, ryn.ErrUnsupportedCapability, ryn.ErrModelMismatch:
		return driver.Fail(domain.AgentErrDriverConfigInvalid, err)
	case ryn.ErrBinaryNotFound, ryn.ErrWorkDirInvalid, ryn.ErrProcessStartFailed:
		return driver.Fail(domain.AgentErrDriverStartFailed, err)
	case ryn.ErrBudgetExceeded:
		return driver.Fail(domain.AgentErrTurnBudgetExceeded, err)
	case ryn.ErrAuthOrUpstream:
		msg := strings.ToLower(err.Error())
		var re *ryn.Error
		if errors.As(err, &re) {
			msg = strings.ToLower(re.Message)
			if re.Cause != nil {
				msg += " " + strings.ToLower(re.Cause.Error())
			}
		}
		if strings.Contains(msg, "401") ||
			strings.Contains(msg, "403") ||
			strings.Contains(msg, "unauthorized") ||
			strings.Contains(msg, "authentication") ||
			strings.Contains(msg, "api key") ||
			strings.Contains(msg, "api_key") ||
			strings.Contains(msg, "login") ||
			strings.Contains(msg, "credential") {
			return driver.Fail(domain.AgentErrModelAuthFailed, err)
		}
		return driver.Fail(domain.AgentErrModelUnreachable, err)
	default:
		return driver.Fail(domain.AgentErrTurnFailed, fmt.Errorf("%w", err))
	}
}

type turnEndAction int

const (
	turnEndNone turnEndAction = iota
	turnEndScheduleCompact
	turnEndCompactNow
	turnEndRecycle
)

// compactWindowLocked returns the context window the compaction policy works against, or 0
// when it does not apply (provider cannot compact, or the window is unknown).
func (d *Driver) compactWindowLocked() int {
	if !providerCompacts(d.provider) {
		return 0
	}
	return minPositive(d.cfg.ContextWindow, d.lastContextWindow)
}

func (d *Driver) turnEndActionLocked(canCompact bool) turnEndAction {
	ceiling := d.hardRecycleCeilingLocked()
	tokens := d.lastContextTokens
	if w := d.compactWindowLocked(); w > 0 && canCompact {
		if tokens <= int(float64(w)*compactWindowRatio) {
			d.compacted = false
			return turnEndNone
		}
		if ceiling > 0 && tokens > ceiling {
			if d.compacted {
				return turnEndRecycle
			}
			return turnEndCompactNow
		}
		if d.compacted {
			return turnEndNone
		}
		return turnEndScheduleCompact
	}
	if ceiling > 0 && tokens > ceiling {
		return turnEndRecycle
	}
	return turnEndNone
}

var errSessionGone = errors.New("session closed during compaction")

// compactSession compacts sess. The caller must hold turnMu.
func (d *Driver) compactSession(sess ryn.Session) error {
	ctx, cancel := context.WithTimeout(context.Background(), compactTimeout)
	defer cancel()
	d.mu.Lock()
	d.compactCancel = cancel
	d.mu.Unlock()

	_, err := sess.Compact(ctx)

	d.mu.Lock()
	defer d.mu.Unlock()
	d.compactCancel = nil
	if d.sess != sess {
		return errSessionGone
	}
	if err != nil {
		return err
	}
	d.compacted = true
	// Occupancy is unknown until the next turn reports it.
	d.lastContextTokens = 0
	d.savePersistedLocked()
	return nil
}

func (d *Driver) scheduleCompactLocked() {
	d.stopCompactLocked()
	gen := d.compactGen
	d.compactTimer = time.AfterFunc(compactQuietPeriod, func() { d.runDeferredCompact(gen) })
}

// runDeferredCompact compacts after a quiet period. A turn that is running or starting wins:
// its own turn end decides again.
func (d *Driver) runDeferredCompact(gen uint64) {
	if !d.turnMu.TryLock() {
		return
	}
	defer d.turnMu.Unlock()
	d.mu.Lock()
	sess := d.sess
	stale := gen != d.compactGen || sess == nil || d.compacted
	d.mu.Unlock()
	if stale {
		return
	}
	_ = d.compactSession(sess)
}

// cancelPendingCompact stops a scheduled compaction that has not started yet.
func (d *Driver) cancelPendingCompact() {
	d.mu.Lock()
	if d.compactTimer != nil {
		d.compactTimer.Stop()
		d.compactTimer = nil
	}
	d.compactGen++
	d.mu.Unlock()
}

// stopCompactLocked stops a scheduled compaction and cancels one in progress.
func (d *Driver) stopCompactLocked() {
	if d.compactTimer != nil {
		d.compactTimer.Stop()
		d.compactTimer = nil
	}
	d.compactGen++
	if d.compactCancel != nil {
		d.compactCancel()
	}
}
