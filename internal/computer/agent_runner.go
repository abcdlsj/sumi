package computer

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	mrand "math/rand/v2"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/agenthost"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func (d *Daemon) provisionAndWake(ctx context.Context, spec protocol.AssignedAgentSpec, reason string) {
	ag := d.provisionAgent(spec)
	ag.mu.Lock()
	failCode, failDetail, ok, busy, focusConvID := ag.failCode, ag.failDetail, ag.drv != nil, ag.busy, ag.focusConvID
	attachedTurnID := ag.attachedTurnID
	if attachedTurnID != "" {
		ag.attachedTurnID = ""
		ag.startBusyLocked()
		ag.dirty = true
		busy = true
	} else if ok && busy {
		// Preserve in-flight turn state across WS reconnects; mark dirty so unread items
		// accumulated during the disconnect are fetched right after the current turn ends.
		ag.dirty = true
	}
	ag.mu.Unlock()
	if !ok {
		d.logger.Warn("Agent provision failed", "agent_id", spec.MemberID, "error_code", failCode)
		d.reportAgentState(spec.MemberID, domain.RuntimeError, "", failCode, failDetail)
		return
	}
	if attachedTurnID != "" {
		d.reportAgentState(spec.MemberID, domain.RuntimeWorking, focusConvID, "", "")
		go d.resumeAttachedTurn(ctx, ag, attachedTurnID, focusConvID)
		return
	}
	if busy {
		d.reportAgentState(spec.MemberID, domain.RuntimeWorking, focusConvID, "", "")
		return
	}
	d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
	d.scheduleWake(ctx, spec.MemberID, "", reason)
}

// loadOrCreateDriverToken persists the per-agent capability token on disk (0600) so an
// agent-host sidecar and its child processes stay authenticated across Computer restarts.
func loadOrCreateDriverToken(homeDir string) string {
	tokenPath := filepath.Join(homeDir, "driver.token")
	if raw, err := os.ReadFile(tokenPath); err == nil {
		if tok := strings.TrimSpace(string(raw)); len(tok) >= 16 {
			return tok
		}
	}
	tokBuf := make([]byte, 24)
	_, _ = rand.Read(tokBuf)
	tok := hex.EncodeToString(tokBuf)
	if err := os.MkdirAll(homeDir, 0o700); err == nil {
		tmp := tokenPath + ".tmp"
		if os.WriteFile(tmp, []byte(tok+"\n"), 0o600) == nil {
			_ = os.Rename(tmp, tokenPath)
		}
	}
	return tok
}

// provisionAgent registers the agent or, when its spec changed, closes the old driver and
// rebuilds from the new spec. Workspace and MEMORY.md persist; the Runtime Session is reset.
func (d *Daemon) provisionAgent(spec protocol.AssignedAgentSpec) *hostedAgent {
	d.mu.Lock()
	ag := d.agents[spec.MemberID]
	if ag == nil {
		homeDir := filepath.Join(d.cfg.DataDir, "agents", spec.MemberID)
		clearUnassignedMarker(homeDir)
		ag = &hostedAgent{
			homeDir:     homeDir,
			workDir:     filepath.Join(homeDir, "workspace"),
			memoryDir:   filepath.Join(homeDir, "memory"),
			driverToken: loadOrCreateDriverToken(homeDir),
			wakeGuard:   newWakeLoopGuard(d.wakeLoopBackoff),
		}
		d.agents[spec.MemberID] = ag
		d.tokenToAgent[ag.driverToken] = spec.MemberID
	}
	d.mu.Unlock()

	ag.mu.Lock()
	defer ag.mu.Unlock()
	sameSpec := reflect.DeepEqual(ag.spec, spec)
	if ag.drv != nil && sameSpec {
		if ag.busy || driverHealthy(ag.drv) {
			return ag
		}
	}
	specChanged := ag.drv != nil && !sameSpec
	old := ag.drv
	drv, code, detail := d.buildAgentDriver(ag, spec)
	if drv != nil && specChanged {
		if err := drv.ResetSession(); err != nil {
			d.logger.Warn("Reset session on re-provision failed", "agent_id", spec.MemberID, "error", err.Error())
		}
	}
	ag.spec, ag.drv, ag.failCode, ag.failDetail = spec, drv, code, detail
	ag.stopRequested = false
	if specChanged {
		ag.runtimeModel = ""
		ag.pendingRetry = nil
		ag.resetWakeGuardLocked()
		ag.hygiene.reset()
	}
	ag.resetBreakerLocked()
	if old != nil {
		oldHC, oldSidecar := old.(*agenthost.Client)
		_, newSidecar := drv.(*agenthost.Client)
		if oldSidecar && newSidecar {
			// AttachOrSpawn already replaced the sidecar behind host.sock; calling old.Close()
			// would send /shutdown to the replacement sidecar listening on the same path.
			oldHC.Detach()
		} else {
			// Closing may wait for an in-flight turn; never block provisioning on it.
			go func() { _ = old.Close() }()
		}
	}
	return ag
}

// retireAgent cancels any in-flight turn, closes the sidecar/driver, and unregisters the agent locally.
func (d *Daemon) retireAgent(agentID string) {
	d.mu.Lock()
	ag := d.agents[agentID]
	if ag != nil {
		delete(d.agents, agentID)
		if ag.driverToken != "" {
			delete(d.tokenToAgent, ag.driverToken)
		}
	}
	d.mu.Unlock()
	if ag == nil {
		return
	}
	ag.mu.Lock()
	cancelTurn := ag.cancelTurn
	drv := ag.drv
	ag.drv = nil
	ag.dirty = false
	ag.stopRequested = true
	ag.pendingRetry = nil
	ag.stopSteerTimerLocked()
	ag.resetBreakerLocked()
	ag.resetWakeGuardLocked()
	ag.mu.Unlock()
	if cancelTurn != nil {
		cancelTurn(errTurnStopped)
	}
	if drv != nil {
		go func() { _ = drv.Close() }()
	}
}

// resetAgentMemory clears notes/ and resets MEMORY.md back to the blank template while preserving workspace/.
func resetAgentMemory(memoryDir string) error {
	if strings.TrimSpace(memoryDir) == "" {
		return nil
	}
	if err := os.RemoveAll(filepath.Join(memoryDir, "notes")); err != nil {
		return err
	}
	if err := os.MkdirAll(memoryDir, 0o700); err != nil {
		return err
	}
	memFile := filepath.Join(memoryDir, "MEMORY.md")
	tmp := memFile + ".tmp"
	if err := os.WriteFile(tmp, []byte(memoryTemplate), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, memFile)
}

// ensureAgentHome makes an Agent Home's storage usable again and reports whether it had to be
// rebuilt. It only runs at provisioning otherwise, so an externally removed workspace would
// fail every turn until the spec changes or the Computer restarts.
func ensureAgentHome(ag *hostedAgent) (bool, error) {
	rebuilt := false
	for _, dir := range []string{ag.workDir, ag.memoryDir} {
		if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) {
			rebuilt = true
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return rebuilt, err
		}
	}
	memFile := filepath.Join(ag.memoryDir, "MEMORY.md")
	if _, err := os.Stat(memFile); errors.Is(err, fs.ErrNotExist) {
		rebuilt = true
		_ = os.WriteFile(memFile, []byte(memoryTemplate), 0o600)
	}
	return rebuilt, nil
}

func (d *Daemon) buildAgentDriver(ag *hostedAgent, spec protocol.AssignedAgentSpec) (driver.SessionDriver, string, string) {
	return d.buildAgentDriverWithOptions(ag, spec, false)
}

func (d *Daemon) buildAgentDriverWithOptions(ag *hostedAgent, spec protocol.AssignedAgentSpec, forceRespawn bool) (driver.SessionDriver, string, string) {
	if _, err := ensureAgentHome(ag); err != nil {
		return nil, domain.AgentErrDriverStartFailed, domain.BoundErrorDetail(err.Error())
	}
	if spec.DriverKind == domain.DriverACP && spec.DriverConfig.Provider != "" {
		if err := prepareACPRuntimeDir(ag.homeDir, spec.DriverConfig); err != nil {
			return nil, domain.AgentErrDriverStartFailed, domain.BoundErrorDetail(err.Error())
		}
	}
	var drv driver.SessionDriver
	var err error
	ag.staleBuild = false
	if d.cfg.DriverFactory != nil {
		drv, err = d.cfg.DriverFactory(spec, ag.homeDir)
	} else if d.cfg.UseSidecar {
		timeout := 10 * time.Second
		if forceRespawn {
			timeout = 15 * time.Second
		}
		attachCtx, cancel := context.WithTimeout(context.Background(), timeout)
		hc, st, attachErr := agenthost.AttachOrSpawn(attachCtx, agenthost.AttachOptions{
			BinaryPath:    d.cfg.SumiBinary,
			AgentHome:     ag.homeDir,
			Spec:          spec,
			ScrubEnvToken: d.cfg.ComputerToken,
			ForceRespawn:  forceRespawn,
		})
		cancel()
		drv, err = hc, attachErr
		if err == nil && st.Busy && st.TurnID != "" {
			ag.attachedTurnID = st.TurnID
			ag.focusConvID = st.FocusConvID
		}
		if err == nil && st.Busy {
			if bin, binErr := agenthost.SpawnBinary(d.cfg.SumiBinary); binErr == nil {
				ag.staleBuild = agenthost.BuildStale(st.BuildHash, bin)
			}
		}
	} else {
		drv, err = agenthost.DefaultDriverBuilder(spec, ag.homeDir)
	}
	if err != nil {
		code, detail := failureOf(err, spec)
		if code == domain.AgentErrTurnFailed {
			code = domain.AgentErrDriverStartFailed
		}
		return nil, code, detail
	}
	return drv, "", ""
}

// failureOf maps a driver error to an agent error code and a bounded, secret-free detail.
func failureOf(err error, spec protocol.AssignedAgentSpec) (string, string) {
	code := domain.AgentErrTurnFailed
	var f *driver.Failure
	if errors.As(err, &f) && f.Code != "" {
		code = f.Code
	}
	detail := err.Error()
	if key := spec.DriverConfig.APIKey; key != "" {
		detail = strings.ReplaceAll(detail, key, "[redacted]")
	}
	return code, domain.BoundErrorDetail(detail)
}

// agentEnv builds the child environment: `sumi` first on PATH, capability socket credentials,
// HOME pointed at Agent Home for builtin, and per-agent isolated provider config dirs for ACP.
// Inherited SUMI_* variables and anything carrying the Computer token are dropped so an
// Agent can only reach the Server through its own driver token.
func (d *Daemon) agentEnv(ag *hostedAgent, kind domain.DriverKind, provider string) []string {
	d.mu.RLock()
	binDir := d.binDir
	httpProxy := d.httpProxy
	d.mu.RUnlock()
	env := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "SUMI_") {
			continue
		}
		if tok := d.cfg.ComputerToken; tok != "" && strings.Contains(kv, tok) {
			continue
		}
		env = append(env, kv)
	}
	path := os.Getenv("PATH")
	if binDir != "" {
		path = binDir + string(os.PathListSeparator) + path
	}
	env = setEnv(env, "PATH", path)
	env = setEnv(env, "SUMI_SOCKET", d.SocketPath())
	env = setEnv(env, "SUMI_DRIVER_TOKEN", ag.driverToken)
	env = setEnv(env, "SUMI_AGENT_HOME", ag.homeDir)
	env = setEnv(env, "SUMI_ATTACHMENT_DIR", filepath.Join(ag.workDir, "attachments"))
	env = setEnv(env, "SUMI_DRAFT_DIR", filepath.Join(ag.homeDir, "drafts"))
	switch kind {
	case domain.DriverBuiltin:
		env = setEnv(env, "HOME", ag.homeDir)
	case domain.DriverACP:
		if runtimeDir := acpRuntimeDir(ag.homeDir, provider); runtimeDir != "" {
			switch provider {
			case domain.ACPProviderPi:
				env = setEnv(env, "PI_CODING_AGENT_DIR", runtimeDir)
			case domain.ACPProviderCodex:
				env = unsetEnv(env, "CODEX_SANDBOX")
				env = unsetEnv(env, "CODEX_CI")
				env = setEnv(env, "CODEX_HOME", runtimeDir)
			case domain.ACPProviderClaude:
				env = unsetEnv(env, "CLAUDECODE")
				env = setEnv(env, "CLAUDE_CONFIG_DIR", runtimeDir)
				env = setEnv(env, "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")
				env = setEnv(env, "CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1")
			}
		}
	}
	env = applyHTTPProxyEnv(env, httpProxy)
	return env
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, prefix) {
			out = append(out, kv)
		}
	}
	return append(out, prefix+value)
}

func unsetEnv(env []string, key string) []string {
	prefix := key + "="
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, prefix) {
			out = append(out, kv)
		}
	}
	return out
}

func (d *Daemon) handleControl(ctx context.Context, ctrl protocol.AgentControlFrame) {
	switch ctrl.Action {
	case "upgrade_computer":
		go d.runRemoteUpgrade()
		return
	case "provision":
		if ctrl.Spec != nil {
			d.provisionAndWake(ctx, *ctrl.Spec, "provisioned")
		}
	case "reset_session":
		d.mu.RLock()
		ag := d.agents[ctrl.AgentMemberID]
		d.mu.RUnlock()
		if ag == nil {
			return
		}
		ag.mu.Lock()
		wasBusy := ag.busy
		cancelTurn := ag.cancelTurn
		loopDone := ag.loopDone
		if wasBusy {
			ag.dirty = false
			ag.stopRequested = true
		}
		ag.pendingRetry = nil
		ag.resetBreakerLocked()
		ag.resetWakeGuardLocked()
		ag.hygiene.reset()
		ag.mu.Unlock()
		if cancelTurn != nil {
			cancelTurn(errTurnStopped)
		}
		d.runAfterTurnStops(ctx, ctrl.AgentMemberID, ag, wasBusy, loopDone, func() {
			ag.mu.Lock()
			drv := ag.drv
			ag.mu.Unlock()
			if drv != nil {
				_ = drv.ResetSession()
				d.reportAgentState(ctrl.AgentMemberID, domain.RuntimeIdle, "", "", "")
				d.scheduleWake(ctx, ctrl.AgentMemberID, "", "reset_session")
			}
		})
	case "reset_memory":
		d.mu.RLock()
		ag := d.agents[ctrl.AgentMemberID]
		d.mu.RUnlock()
		if ag == nil {
			return
		}
		ag.mu.Lock()
		wasBusy := ag.busy
		cancelTurn := ag.cancelTurn
		loopDone := ag.loopDone
		memDir := ag.memoryDir
		if wasBusy {
			ag.dirty = false
			ag.stopRequested = true
		}
		ag.pendingRetry = nil
		ag.resetBreakerLocked()
		ag.resetWakeGuardLocked()
		ag.hygiene.reset()
		ag.mu.Unlock()
		if cancelTurn != nil {
			cancelTurn(errTurnStopped)
		}
		d.runAfterTurnStops(ctx, ctrl.AgentMemberID, ag, wasBusy, loopDone, func() {
			ag.mu.Lock()
			drv := ag.drv
			ag.mu.Unlock()
			if drv != nil {
				_ = drv.ResetSession()
			}
			if err := resetAgentMemory(memDir); err != nil {
				d.logger.Warn("Reset memory failed", "agent_id", ctrl.AgentMemberID, "error", err.Error())
			}
			if drv != nil {
				d.reportAgentState(ctrl.AgentMemberID, domain.RuntimeIdle, "", "", "")
				d.scheduleWake(ctx, ctrl.AgentMemberID, "", "reset_memory")
			}
		})
	case "retire":
		d.retireAgent(ctrl.AgentMemberID)
	case "restart":
		d.mu.RLock()
		ag := d.agents[ctrl.AgentMemberID]
		d.mu.RUnlock()
		if ag != nil {
			ag.mu.Lock()
			wasBusy := ag.busy
			cancelTurn := ag.cancelTurn
			loopDone := ag.loopDone
			if wasBusy {
				ag.dirty = false
				ag.stopRequested = true
			}
			ag.pendingRetry = nil
			ag.resetBreakerLocked()
			ag.resetWakeGuardLocked()
			ag.mu.Unlock()
			if cancelTurn != nil {
				cancelTurn(errTurnStopped)
			}
			d.runAfterTurnStops(ctx, ctrl.AgentMemberID, ag, wasBusy, loopDone, func() {
				ag.mu.Lock()
				if !ag.busy && ag.spec.MemberID != "" {
					old := ag.drv
					// Close non-sidecar drivers before rebuilding so any stuck subprocess is released.
					// Sidecars are gracefully shut down and replaced via ForceRespawn while preserving
					// persisted session state.
					if old != nil {
						if _, isSidecar := old.(*agenthost.Client); !isSidecar {
							if gc, ok := old.(driver.GracefulCloser); ok {
								_ = gc.GracefulClose(2)
							} else {
								_ = old.Close()
							}
						}
					}
					drv, code, detail := d.buildAgentDriverWithOptions(ag, ag.spec, true)
					ag.drv, ag.failCode, ag.failDetail = drv, code, detail
					if oldHC, ok := old.(*agenthost.Client); ok {
						if drv != nil {
							oldHC.Detach()
						} else {
							go func() { _ = oldHC.GracefulClose(2) }()
						}
					}
				}
				ok, failCode, failDetail := ag.drv != nil, ag.failCode, ag.failDetail
				ag.mu.Unlock()
				if !ok {
					d.reportAgentState(ctrl.AgentMemberID, domain.RuntimeError, "", failCode, failDetail)
					return
				}
				d.reportAgentState(ctrl.AgentMemberID, domain.RuntimeIdle, "", "", "")
				d.scheduleWake(ctx, ctrl.AgentMemberID, "", "restarted")
			})
		}
	case "stop_turn":
		d.mu.RLock()
		ag := d.agents[ctrl.AgentMemberID]
		d.mu.RUnlock()
		if ag == nil {
			return
		}
		ag.mu.Lock()
		cancelTurn := ag.cancelTurn
		wasBusy := ag.busy
		drvOK := ag.drv != nil && ag.failStreak == 0 && !ag.paused
		if wasBusy {
			ag.dirty = false
			ag.stopRequested = true
			ag.pendingRetry = nil
		} else {
			ag.pendingRetry = nil
		}
		ag.resetWakeGuardLocked()
		ag.mu.Unlock()
		if cancelTurn != nil {
			cancelTurn(errTurnStopped)
		} else if !wasBusy && drvOK {
			d.reportAgentState(ctrl.AgentMemberID, domain.RuntimeIdle, "", "", "")
		}
	}
}

// scheduleWake enforces at most one active turn per Agent; concurrent wakes coalesce into dirty=true.
func (d *Daemon) scheduleWake(ctx context.Context, agentID, convID, reason string) {
	d.mu.RLock()
	ag := d.agents[agentID]
	d.mu.RUnlock()
	if ag == nil {
		return
	}
	ag.mu.Lock()
	if ag.drv == nil {
		code, detail := ag.failCode, ag.failDetail
		ag.mu.Unlock()
		d.reportAgentState(agentID, domain.RuntimeError, "", code, detail)
		return
	}
	if ag.paused {
		ag.mu.Unlock()
		return
	}
	ag.lastReason = reason
	if convID != "" {
		ag.lastConvID = convID
	}
	if d.isDraining() {
		ag.dirty = true
		ag.mu.Unlock()
		return
	}
	if ag.busy || (ag.retryTimer != nil && reason != "retry") {
		ag.dirty = true
		if ag.busy && ag.retryTimer == nil {
			d.armBusySteerLocked(ctx, ag)
		}
		ag.mu.Unlock()
		return
	}
	ag.startBusyLocked()
	ag.dirty = false
	ag.stopRequested = false
	ag.mu.Unlock()

	go d.runAgentLoop(ctx, ag)
}

// armBusySteerLocked debounces mid-turn inbox notices while a turn is active. Caller holds ag.mu.
func (d *Daemon) armBusySteerLocked(ctx context.Context, ag *hostedAgent) {
	if !ag.busy || ag.stopRequested || ag.steerTimer != nil || ag.drv == nil {
		return
	}
	if _, isSidecar := ag.drv.(*agenthost.Client); !isSidecar {
		if _, ok := ag.drv.(driver.Steerer); !ok {
			return
		}
	}
	delay := d.steerDebounce
	if delay <= 0 {
		delay = 1500 * time.Millisecond
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		ag.mu.Lock()
		if ag.steerTimer != timer {
			ag.mu.Unlock()
			return
		}
		ag.steerTimer = nil
		ag.mu.Unlock()
		d.trySteerBusyAgent(ctx, ag)
	})
	ag.steerTimer = timer
}

func steerFingerprint(items []domain.InboxItem) string {
	if len(items) == 0 {
		return ""
	}
	parts := make([]string, 0, len(items))
	for _, it := range items {
		parts = append(parts, fmt.Sprintf("%s:%d:%d", it.ConversationID, it.LatestSeq, it.UnreadCount))
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

// trySteerBusyAgent fetches read-only unread attention items and injects a deduplicated mid-turn
// notice into drivers that support Steer. Failures are non-fatal; ag.dirty still guarantees drain.
func (d *Daemon) trySteerBusyAgent(ctx context.Context, ag *hostedAgent) {
	ag.mu.Lock()
	if !ag.busy || ag.stopRequested || ag.drv == nil || d.isDraining() {
		ag.mu.Unlock()
		return
	}
	agentID := ag.spec.MemberID
	drv := ag.drv
	turnID := ag.activeTurnID
	focusConvID := ag.focusConvID
	focusSeq := ag.focusLatestSeq
	prevFP := ag.lastSteerFP
	ag.mu.Unlock()

	fetchCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	items, err := d.fetchAgentInbox(fetchCtx, agentID)
	cancel()
	if err != nil || len(items) == 0 {
		return
	}
	relevant := make([]domain.InboxItem, 0, len(items))
	for _, it := range items {
		if it.ConversationID != focusConvID {
			relevant = append(relevant, it)
		} else if focusSeq == 0 || it.LatestSeq > focusSeq {
			relevant = append(relevant, it)
		}
	}
	if len(relevant) == 0 {
		return
	}
	relevant = orderInboxItems(relevant, nil)
	fp := steerFingerprint(relevant)
	if fp == "" || fp == prevFP {
		return
	}
	notice := buildSteerNotice(focusConvID, relevant)
	if notice == "" {
		return
	}

	ag.mu.Lock()
	stillSame := ag.busy && !ag.stopRequested && ag.drv == drv && ag.activeTurnID == turnID
	ag.mu.Unlock()
	if !stillSame {
		return
	}

	steerCtx, steerCancel := context.WithTimeout(ctx, 5*time.Second)
	defer steerCancel()
	if hc, ok := drv.(*agenthost.Client); ok {
		err = hc.SteerTurn(steerCtx, turnID, notice)
	} else if st, ok := drv.(driver.Steerer); ok {
		err = st.Steer(steerCtx, notice)
	} else {
		return
	}
	if err != nil {
		if !errors.Is(err, driver.ErrSteerUnsupported) && !errors.Is(err, driver.ErrTurnNotActive) {
			d.logger.Debug("Mid-turn steer skipped", "agent_id", agentID, "turn_id", turnID, "error", err.Error())
		}
		return
	}
	ag.mu.Lock()
	if ag.busy && ag.activeTurnID == turnID {
		ag.lastSteerFP = fp
	}
	ag.mu.Unlock()
	d.logger.Info("Mid-turn inbox notice steered", "agent_id", agentID, "turn_id", turnID, "items", len(relevant))
}

type silentNudge struct {
	focus domain.InboxItem
	held  bool
}

// draftDiscarded reports whether the CLI draft directory exists for this Agent yet no pending
// draft file remains for convID (meaning `--discard-draft` cleared it locally without hitting the proxy).
func draftDiscarded(homeDir, convID string) bool {
	if homeDir == "" || convID == "" || strings.ContainsAny(convID, `/\`) || strings.HasPrefix(convID, ".") {
		return false
	}
	draftsDir := filepath.Join(homeDir, "drafts")
	if _, err := os.Stat(draftsDir); err != nil {
		return false
	}
	_, err := os.Stat(filepath.Join(draftsDir, convID+".json"))
	return errors.Is(err, os.ErrNotExist)
}

// orderInboxItems drops items that already failed to advance read_seq and orders the rest FIFO
// (oldest LatestAt first) so earlier conversations are never starved by newer activity elsewhere.
func orderInboxItems(items []domain.InboxItem, skipped map[string]int64) []domain.InboxItem {
	out := make([]domain.InboxItem, 0, len(items))
	for _, it := range items {
		if skipSeq, ok := skipped[it.ConversationID]; ok && it.LatestSeq <= skipSeq {
			continue
		}
		out = append(out, it)
	}
	sort.SliceStable(out, func(i, j int) bool {
		ti, tj := out[i].LatestAt, out[j].LatestAt
		if ti.IsZero() != tj.IsZero() {
			return !ti.IsZero()
		}
		if ti.IsZero() {
			return false
		}
		return ti.Before(tj)
	})
	return out
}

// armWakeBackoffLocked schedules a single wake after a WakeLoopGuard backoff expires.
// Caller holds ag.mu.
func (d *Daemon) armWakeBackoffLocked(ctx context.Context, ag *hostedAgent, delay time.Duration) {
	if delay <= 0 || ag.paused || d.isDraining() {
		return
	}
	if ag.wakeBackoffTimer != nil {
		ag.wakeBackoffTimer.Stop()
	}
	agentID := ag.spec.MemberID
	// Pad slightly so the timer fires strictly after the guard's deadline.
	wait := delay + 5*time.Millisecond
	var timer *time.Timer
	timer = time.AfterFunc(wait, func() {
		ag.mu.Lock()
		if ag.wakeBackoffTimer != timer {
			ag.mu.Unlock()
			return
		}
		ag.wakeBackoffTimer = nil
		ag.mu.Unlock()
		d.scheduleWake(ctx, agentID, "", "wake_backoff")
	})
	ag.wakeBackoffTimer = timer
}

func (d *Daemon) runAgentLoop(ctx context.Context, ag *hostedAgent) {
	released := false
	defer func() {
		if !released {
			ag.mu.Lock()
			ag.finishBusyLocked()
			ag.focusConvID = ""
			ag.focusLatestSeq = 0
			ag.activeTurnID = ""
			ag.cancelTurn = nil
			ag.activeTelemetry = nil
			ag.stopRequested = false
			ag.stopSteerTimerLocked()
			ag.mu.Unlock()
			d.notifyDrainCheck()
		}
	}()

	localSkip := make(map[string]int64)
	var pendingNudge *silentNudge
	var prevConvID string
	var prevSeq int64

	for {
		d.replaceStaleSidecar(ag)
		ag.mu.Lock()
		spec, drv := ag.spec, ag.drv
		failCode, failDetail := ag.failCode, ag.failDetail
		if ag.wakeGuard == nil {
			ag.wakeGuard = newWakeLoopGuard(d.wakeLoopBackoff)
		}
		wakeGuard := ag.wakeGuard
		ag.mu.Unlock()
		if drv == nil {
			d.reportAgentState(spec.MemberID, domain.RuntimeError, "", failCode, failDetail)
			return
		}
		if d.isDraining() {
			ag.mu.Lock()
			ag.dirty = true
			ag.finishBusyLocked()
			ag.focusConvID = ""
			released = true
			ag.mu.Unlock()
			d.notifyDrainCheck()
			d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
			return
		}

		var focus domain.InboxItem
		var userPrompt string
		var inboxCount int
		var isNudge, isRecovery, recoveryReplied bool

		if pendingNudge != nil {
			nudge := pendingNudge
			pendingNudge = nil
			focus = nudge.focus
			inboxCount = 1
			isNudge = true
			userPrompt = buildSilentReplyNudgePrompt(focus, nudge.held)
		} else {
			items, err := d.fetchAgentInbox(ctx, spec.MemberID)
			if err != nil {
				d.reportAgentState(spec.MemberID, domain.RuntimeError, "", domain.AgentErrInboxUnreachable, domain.BoundErrorDetail(err.Error()))
				return
			}

			now := time.Now()
			// Detect when the previous normal turn finished without advancing read_seq on its focus.
			if prevConvID != "" {
				unchanged := false
				for _, it := range items {
					if it.ConversationID == prevConvID && it.LatestSeq == prevSeq {
						unchanged = true
						break
					}
				}
				if unchanged {
					act, backoffDur := wakeGuard.RecordZeroProgress(prevConvID, prevSeq, now)
					switch act {
					case wakeLoopSkip:
						localSkip[prevConvID] = prevSeq
					case wakeLoopBackoff:
						d.logger.Warn("WakeLoopGuard backing off zero-progress conversation", "agent_id", spec.MemberID, "conversation_id", prevConvID, "latest_seq", prevSeq, "backoff_ms", backoffDur.Milliseconds())
					case wakeLoopPark:
						d.logger.Warn("WakeLoopGuard parked zero-progress conversation until newer message", "agent_id", spec.MemberID, "conversation_id", prevConvID, "latest_seq", prevSeq)
					}
				} else {
					wakeGuard.NoteProgress(prevConvID, prevSeq)
				}
				prevConvID, prevSeq = "", 0
			}

			var recovery *retryContext
			ag.mu.Lock()
			if ag.pendingRetry != nil {
				foundFresh := false
				for _, it := range items {
					if it.ConversationID == ag.pendingRetry.focus.ConversationID {
						foundFresh = true
						break
					}
				}
				if foundFresh {
					ag.pendingRetry = nil
				} else {
					cp := *ag.pendingRetry
					recovery = &cp
				}
			}
			ag.mu.Unlock()

			ready, earliestBackoff := wakeGuard.Filter(items, localSkip, now)
			ordered := orderInboxItems(ready, nil)
			if recovery != nil {
				focus = recovery.focus
				inboxCount = len(ordered) + 1
				isRecovery = true
				recoveryReplied = recovery.replied
				userPrompt = buildRetryWakePrompt(focus, recovery.errCode, recovery.hungTool, recovery.replied, ordered)
			} else {
				if len(ordered) == 0 {
					// Check dirty and clear busy under the same lock so wakes arriving during fetchAgentInbox are never lost.
					ag.mu.Lock()
					if ag.dirty && !ag.paused && !d.isDraining() {
						ag.dirty = false
						ag.mu.Unlock()
						clear(localSkip)
						continue
					}
					if earliestBackoff > 0 {
						d.armWakeBackoffLocked(ctx, ag, earliestBackoff)
					}
					ag.finishBusyLocked()
					ag.focusConvID = ""
					released = true
					ag.mu.Unlock()
					d.notifyDrainCheck()
					d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
					return
				}
				focus = ordered[0]
				inboxCount = len(ordered)
				if wakeGuard.IsNudgeDue(focus.ConversationID, focus.LatestSeq) {
					isNudge = true
					userPrompt = buildUnreadNudgePrompt(focus)
				} else {
					userPrompt = buildWakePrompt(ordered)
				}
			}
		}

		tel := newTurnTelemetry()
		turnID := uuid.NewString()
		ag.mu.Lock()
		ag.focusConvID = focus.ConversationID
		ag.focusLatestSeq = focus.LatestSeq
		ag.activeTurnID = turnID
		ag.activeTelemetry = tel
		ag.stopSteerTimerLocked()
		retryAttempt, retryMax, retryReason := 0, 0, ""
		if ag.failStreak > 0 {
			retryAttempt = ag.failStreak + 1
			retryMax = d.breaker.threshold
			retryReason = ag.lastFailDetail
		}
		ag.mu.Unlock()
		turnStart := time.Now()
		d.logger.Info("Agent turn started", "agent_id", spec.MemberID, "conversation_id", focus.ConversationID, "inbox_items", inboxCount, "reason", focus.Reason, "nudge", isNudge, "recovery", isRecovery)
		initialAct := withRetryActivity(nil, retryAttempt, retryMax, retryReason)
		if initialAct != nil && !d.serverHas(protocol.CapAgentActivity) {
			initialAct = nil
		}
		d.reportAgentStateWith(spec.MemberID, domain.RuntimeWorking, focus.ConversationID, "", "", initialAct)

		turnCtx, cancel := context.WithCancelCause(ctx)
		stopDetachWatch := d.watchDetach(cancel)
		tracker := newWatchedTurnActivity(d.activity, func(a *domain.AgentActivity) {
			d.reportAgentStateWith(spec.MemberID, domain.RuntimeWorking, focus.ConversationID, "", "", withRetryActivity(a, retryAttempt, retryMax, retryReason))
		}, func() bool {
			ag.mu.Lock()
			dirty := ag.dirty
			ag.mu.Unlock()
			return dirty || inboxCount > 1
		}, func(cause error) { cancel(cause) })
		if spec.DriverKind == domain.DriverACP && spec.DriverConfig.Provider != "" {
			if err := prepareACPRuntimeDir(ag.homeDir, spec.DriverConfig); err != nil {
				d.logger.Warn("Refresh ACP runtime dir failed", "agent_id", spec.MemberID, "error", err.Error())
			}
		}
		if rebuilt, err := ensureAgentHome(ag); err != nil {
			d.logger.Warn("Restore agent home failed", "agent_id", spec.MemberID, "error", err.Error())
		} else if rebuilt {
			d.logger.Warn("Agent home was missing and has been rebuilt", "agent_id", spec.MemberID)
		}
		if !isNudge {
			snap := collectTurnHygieneSnapshot(spec, ag.homeDir, ag.memoryDir, time.Now())
			ag.mu.Lock()
			notices := ag.hygiene.applySnapshot(snap)
			ag.mu.Unlock()
			if len(notices) > 0 {
				userPrompt = userPrompt + "\n\n" + strings.Join(notices, "\n")
			}
		}
		startupCtx := buildStartupContext(spec, ag.memoryDir)
		if pinned, err := d.fetchAgentPinnedArtifacts(turnCtx, spec.MemberID); err == nil && len(pinned) > 0 {
			startupCtx = appendPinnedArtifactsContext(startupCtx, pinned)
		}
		if recap, err := d.fetchAgentRecap(turnCtx, spec.MemberID); err == nil {
			startupCtx = appendRecapContext(startupCtx, recap, loadLastTurns(ag.homeDir))
		} else {
			d.logger.Debug("Agent recap unavailable", "agent_id", spec.MemberID, "error", err.Error())
		}
		turnInput := driver.TurnInput{
			SystemPrompt:   buildSystemPrompt(spec, ag.workDir, ag.memoryDir, d.sharedDir()),
			StartupContext: startupCtx,
			UserPrompt:     userPrompt,
			WorkDir:        ag.workDir,
			MemoryDir:      ag.memoryDir,
			Env:            d.agentEnv(ag, spec.DriverKind, spec.DriverConfig.Provider),
			OnActivity:     observeTurnActivity(ag, tracker),
		}
		ag.mu.Lock()
		if ag.stopRequested {
			ag.stopRequested = false
			ag.finishBusyLocked()
			ag.focusConvID = ""
			ag.activeTelemetry = nil
			ag.dirty = false
			ag.pendingRetry = nil
			released = true
			ag.mu.Unlock()
			stopDetachWatch()
			cancel(nil)
			tracker.Close()
			d.logger.Info("Agent turn stopped", "agent_id", spec.MemberID, "conversation_id", focus.ConversationID, "duration_ms", time.Since(turnStart).Milliseconds())
			d.notifyDrainCheck()
			d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
			return
		}
		ag.cancelTurn = cancel
		ag.mu.Unlock()
		var turnRes driver.TurnResult
		var runErr error
		if hc, ok := drv.(*agenthost.Client); ok {
			turnRes, runErr = hc.RunTurnWithID(turnCtx, turnID, focus.ConversationID, turnInput)
			if runErr != nil && isSidecarDialError(runErr) && turnCtx.Err() == nil {
				if recovered, recErr := d.recoverDeadSidecar(ag, hc, spec); recovered != nil {
					drv = recovered
					turnRes, runErr = recovered.RunTurnWithID(turnCtx, turnID, focus.ConversationID, turnInput)
				} else if recErr != nil {
					runErr = recErr
				}
			}
		} else {
			turnRes, runErr = drv.RunTurn(turnCtx, turnInput)
		}
		cause := context.Cause(turnCtx)
		var hung *hungToolError
		switch {
		case errors.Is(cause, errTurnStalled):
			runErr = driver.Fail(domain.AgentErrTurnStalled, errTurnStalled)
		case errors.As(cause, &hung):
			runErr = driver.Fail(domain.AgentErrToolHung, hung)
		}
		stopDetachWatch()
		cancel(nil)
		tracker.Close()

		ag.mu.Lock()
		ag.cancelTurn = nil
		ag.activeTurnID = ""
		ag.focusLatestSeq = 0
		ag.activeTelemetry = nil
		ag.stopSteerTimerLocked()
		if m := strings.TrimSpace(turnRes.Model); m != "" {
			ag.runtimeModel = m
		}
		stopped := ag.stopRequested || errors.Is(cause, errTurnStopped)
		ag.stopRequested = false
		replaced := ag.drv != drv
		ag.mu.Unlock()

		if errors.Is(runErr, agenthost.ErrDetaching) || errors.Is(cause, agenthost.ErrDetaching) {
			// Daemon is detaching for hot upgrade; the turn continues inside agent-host.
			released = true
			return
		}

		d.reportTurnUsage(spec.MemberID, turnID, focus.ConversationID, turnRes, turnOutcome(stopped, runErr), time.Since(turnStart))
		if err := recordLastTurn(ag.homeDir, turnRes.FinalText, time.Now()); err != nil {
			d.logger.Debug("Record last turn failed", "agent_id", spec.MemberID, "error", err.Error())
		}
		if replaced {
			// Re-provisioned mid-turn: the old driver's outcome is moot; continue with the new one.
			continue
		}
		if stopped {
			ag.mu.Lock()
			ag.finishBusyLocked()
			ag.focusConvID = ""
			ag.dirty = false
			ag.pendingRetry = nil
			released = true
			ag.mu.Unlock()
			d.logger.Info("Agent turn stopped", "agent_id", spec.MemberID, "conversation_id", focus.ConversationID, "duration_ms", time.Since(turnStart).Milliseconds())
			d.notifyDrainCheck()
			d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
			return
		}
		if runErr != nil {
			code, detail := failureOf(runErr, spec)
			detail = d.annotateFailureDetail(ctx, detail)
			// If `sumi read` already advanced read_seq before the failure, preserve the focus so
			// retry/probe resumes this conversation instead of seeing an empty inbox — including
			// long tasks that already sent an early ownership/progress update before failing mid-turn.
			if tel.didRead(focus.ConversationID) || isRecovery {
				ag.mu.Lock()
				ag.pendingRetry = &retryContext{
					focus:   focus,
					errCode: code,
					replied: tel.didReply(focus.ConversationID) || recoveryReplied,
				}
				if hung != nil {
					ag.pendingRetry.hungTool = hung.Error()
				}
				ag.mu.Unlock()
			}
			if errors.Is(cause, errTurnStalled) {
				ag.mu.Lock()
				ag.stalledStreak++
				streak := ag.stalledStreak
				if streak > maxStalledReplacements {
					ag.paused = true
					if ag.retryTimer != nil {
						ag.retryTimer.Stop()
						ag.retryTimer = nil
					}
					if ag.probeTimer != nil {
						ag.probeTimer.Stop()
						ag.probeTimer = nil
					}
				}
				ag.mu.Unlock()
				if streak <= maxStalledReplacements {
					delay := d.armRetry(ctx, ag)
					d.logger.Warn("Agent turn stalled with queued work; retrying", "agent_id", spec.MemberID, "conversation_id", focus.ConversationID, "stalled_streak", streak, "delay_ms", delay.Milliseconds())
					detail = domain.BoundErrorDetail(fmt.Sprintf("stalled with queued work (%d/%d); retrying in %s", streak, maxStalledReplacements, delay.Round(time.Second)))
				} else {
					d.logger.Warn("Agent paused after repeated stalled turns", "agent_id", spec.MemberID, "conversation_id", focus.ConversationID, "stalled_streak", streak)
					detail = domain.BoundErrorDetail(fmt.Sprintf("stalled %d times with queued work; restart or reset session to resume", streak))
				}
				d.reportAgentState(spec.MemberID, domain.RuntimeError, focus.ConversationID, code, detail)
				return
			}
			ag.mu.Lock()
			ag.stalledStreak = 0
			ag.lastFailDetail = detail
			ag.mu.Unlock()
			d.logger.Warn("Agent turn failed", "agent_id", spec.MemberID, "error_code", code, "error", detail)
			if delay, ok := d.pauseUntilQuotaReset(ctx, ag, runErr); ok {
				d.logger.Warn("Agent paused until provider quota resets", "agent_id", spec.MemberID, "error_code", code, "probe_in", delay.String())
				d.reportQuotaPaused(spec.MemberID, focus.ConversationID, code, detail, delay)
				return
			} else if delay, paused := d.recordFailure(ctx, ag, isTransientNetworkFailure(code, detail)); paused {
				d.logger.Warn("Agent paused after consecutive failures", "agent_id", spec.MemberID, "error_code", code, "probe_in", delay.String())
				detail = domain.BoundErrorDetail(fmt.Sprintf("paused after %d failed turns, retry in %s: %s", d.breaker.threshold, delay.Round(time.Second), detail))
			} else {
				delay := d.armRetry(ctx, ag)
				detail = domain.BoundErrorDetail(fmt.Sprintf("retrying in %s: %s", delay.Round(time.Second), detail))
			}
			d.reportAgentState(spec.MemberID, domain.RuntimeError, focus.ConversationID, code, detail)
			return
		}

		ag.mu.Lock()
		ag.resetBreakerLocked()
		ag.stalledStreak = 0
		if ag.pendingRetry != nil && ag.pendingRetry.focus.ConversationID == focus.ConversationID {
			ag.pendingRetry = nil
		}
		ag.focusConvID = ""
		paused := ag.paused
		ag.mu.Unlock()
		d.logger.Info("Agent turn completed", "agent_id", spec.MemberID, "conversation_id", focus.ConversationID, "duration_ms", time.Since(turnStart).Milliseconds())

		if paused || d.isDraining() {
			ag.mu.Lock()
			ag.finishBusyLocked()
			ag.focusConvID = ""
			released = true
			ag.mu.Unlock()
			d.notifyDrainCheck()
			d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
			return
		}

		// Catch turns where the agent read the focus conversation (or hit Freshness Guard `held`)
		// and stopped without posting via `sumi send` or reacting via `sumi react`.
		// Passive `channel` wakes (notify=all) are allowed to stay silent after a light read/triage
		// (1-3 tool calls, e.g. `sumi read` + `sumi notify`), but substantive work (>= 4 tool calls)
		// without any reply still gets a one-time nudge so completed work is never dropped silently.
		readFocus := tel.didRead(focus.ConversationID)
		repliedFocus := tel.didReply(focus.ConversationID)
		heldUnresolved := tel.hasUnresolvedHeld(focus.ConversationID) && !draftDiscarded(ag.homeDir, focus.ConversationID)
		needsReplyNudge := heldUnresolved || focus.Reason == "dm" || focus.Reason == "mention" || (focus.Reason != "channel" && turnRes.ToolCalls >= 2) || (focus.Reason == "channel" && turnRes.ToolCalls >= 4)
		if !isNudge && !(isRecovery && recoveryReplied) && (readFocus || isRecovery) && !repliedFocus && needsReplyNudge {
			pendingNudge = &silentNudge{focus: focus, held: heldUnresolved}
			continue
		}

		// Remember the just-handled conversation so the next inbox drain can detect zero progress.
		if !isRecovery {
			prevConvID, prevSeq = focus.ConversationID, focus.LatestSeq
		}
		ag.mu.Lock()
		ag.dirty = false
		ag.mu.Unlock()
	}
}

// turnOutcome labels a finished turn for usage accounting.
func turnOutcome(stopped bool, runErr error) string {
	switch {
	case stopped:
		return "stopped"
	case runErr != nil:
		return "failed"
	default:
		return "completed"
	}
}

func (d *Daemon) watchDetach(cancel context.CancelCauseFunc) func() {
	done := make(chan struct{})
	go func() {
		select {
		case <-d.detachCh:
			cancel(agenthost.ErrDetaching)
		case <-done:
		}
	}()
	return func() { close(done) }
}

// resumeAttachedTurn re-attaches to a turn already running inside a surviving `sumi agent-host`
// sidecar after a hot `sumi computer` restart, then continues the normal agent loop if dirty.
func (d *Daemon) resumeAttachedTurn(ctx context.Context, ag *hostedAgent, turnID, focusConvID string) {
	ag.mu.Lock()
	spec, drv := ag.spec, ag.drv
	ag.mu.Unlock()
	hc, ok := drv.(*agenthost.Client)
	if !ok {
		ag.mu.Lock()
		ag.finishBusyLocked()
		ag.focusConvID = ""
		ag.mu.Unlock()
		d.notifyDrainCheck()
		return
	}

	turnStart := time.Now()
	d.logger.Info("Re-attached to in-flight agent turn", "agent_id", spec.MemberID, "turn_id", turnID, "conversation_id", focusConvID)
	turnCtx, cancel := context.WithCancelCause(ctx)
	stopDetachWatch := d.watchDetach(cancel)
	tracker := newWatchedTurnActivity(d.activity, func(a *domain.AgentActivity) {
		d.reportAgentStateWith(spec.MemberID, domain.RuntimeWorking, focusConvID, "", "", a)
	}, func() bool {
		ag.mu.Lock()
		defer ag.mu.Unlock()
		return ag.dirty
	}, func(cause error) { cancel(cause) })

	ag.mu.Lock()
	if ag.stopRequested {
		ag.stopRequested = false
		ag.finishBusyLocked()
		ag.focusConvID = ""
		ag.dirty = false
		ag.mu.Unlock()
		stopDetachWatch()
		cancel(nil)
		tracker.Close()
		hc.CancelTurn(turnID)
		d.logger.Info("Re-attached agent turn stopped", "agent_id", spec.MemberID, "turn_id", turnID, "duration_ms", time.Since(turnStart).Milliseconds())
		d.notifyDrainCheck()
		d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
		return
	}
	ag.cancelTurn = cancel
	ag.activeTurnID = turnID
	ag.stopSteerTimerLocked()
	ag.mu.Unlock()

	waitRes, runErr := hc.WaitTurn(turnCtx, turnID, observeTurnActivity(ag, tracker))
	cause := context.Cause(turnCtx)
	var hung *hungToolError
	switch {
	case errors.Is(cause, errTurnStalled):
		runErr = driver.Fail(domain.AgentErrTurnStalled, errTurnStalled)
	case errors.As(cause, &hung):
		runErr = driver.Fail(domain.AgentErrToolHung, hung)
	}
	stopDetachWatch()
	cancel(nil)
	tracker.Close()

	ag.mu.Lock()
	ag.cancelTurn = nil
	ag.activeTurnID = ""
	ag.stopSteerTimerLocked()
	if m := strings.TrimSpace(waitRes.Model); m != "" {
		ag.runtimeModel = m
	}
	stopped := ag.stopRequested || errors.Is(cause, errTurnStopped)
	ag.stopRequested = false
	ag.mu.Unlock()

	if errors.Is(runErr, agenthost.ErrDetaching) || errors.Is(cause, agenthost.ErrDetaching) {
		return
	}
	d.reportTurnUsage(spec.MemberID, turnID, focusConvID, waitRes, turnOutcome(stopped, runErr), time.Since(turnStart))

	if stopped {
		ag.mu.Lock()
		ag.finishBusyLocked()
		ag.focusConvID = ""
		ag.dirty = false
		ag.mu.Unlock()
		d.logger.Info("Re-attached agent turn stopped", "agent_id", spec.MemberID, "turn_id", turnID, "duration_ms", time.Since(turnStart).Milliseconds())
		d.notifyDrainCheck()
		d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
		return
	}

	if runErr != nil {
		code, detail := failureOf(runErr, spec)
		detail = d.annotateFailureDetail(ctx, detail)
		ag.mu.Lock()
		ag.lastFailDetail = detail
		ag.mu.Unlock()
		d.logger.Warn("Re-attached agent turn failed", "agent_id", spec.MemberID, "error_code", code, "error", detail)
		quotaDelay, quotaPaused := d.pauseUntilQuotaReset(ctx, ag, runErr)
		if quotaPaused {
			// Reported below, after the busy flag is released.
		} else if delay, paused := d.recordFailure(ctx, ag, isTransientNetworkFailure(code, detail)); paused {
			detail = domain.BoundErrorDetail(fmt.Sprintf("paused after %d failed turns, retry in %s: %s", d.breaker.threshold, delay.Round(time.Second), detail))
		} else {
			delay := d.armRetry(ctx, ag)
			detail = domain.BoundErrorDetail(fmt.Sprintf("retrying in %s: %s", delay.Round(time.Second), detail))
		}
		ag.mu.Lock()
		ag.finishBusyLocked()
		ag.focusConvID = ""
		ag.mu.Unlock()
		d.notifyDrainCheck()
		if quotaPaused {
			d.reportQuotaPaused(spec.MemberID, focusConvID, code, detail, quotaDelay)
			return
		}
		d.reportAgentState(spec.MemberID, domain.RuntimeError, focusConvID, code, detail)
		return
	}

	ag.mu.Lock()
	ag.resetBreakerLocked()
	ag.stalledStreak = 0
	ag.focusConvID = ""
	shouldContinue := !ag.paused && !d.isDraining()
	if !shouldContinue {
		ag.finishBusyLocked()
	} else {
		ag.dirty = false
	}
	ag.mu.Unlock()

	d.logger.Info("Re-attached agent turn completed", "agent_id", spec.MemberID, "turn_id", turnID, "duration_ms", time.Since(turnStart).Milliseconds())
	if !shouldContinue {
		d.notifyDrainCheck()
		d.reportAgentState(spec.MemberID, domain.RuntimeIdle, "", "", "")
		return
	}
	d.runAgentLoop(ctx, ag)
}

func isTransientNetworkFailure(code, detail string) bool {
	return code == domain.AgentErrModelUnreachable && classifyNetworkError(detail) != networkErrorNone
}

// recordFailure counts a failed turn and, at the threshold, pauses the Agent and arms one probe
// wake. Each failure while at the threshold doubles the probe delay up to maxProbe. Transient
// network blips start from transientFirstProbe when configured.
func (d *Daemon) recordFailure(ctx context.Context, ag *hostedAgent, transientNetwork bool) (time.Duration, bool) {
	ag.mu.Lock()
	defer ag.mu.Unlock()
	ag.failStreak++
	if ag.failStreak < d.breaker.threshold {
		return 0, false
	}
	initialProbe := d.breaker.firstProbe
	if transientNetwork && d.breaker.transientFirstProbe > 0 {
		initialProbe = d.breaker.transientFirstProbe
	}
	switch {
	case ag.probeDelay == 0:
		ag.probeDelay = initialProbe
	case ag.probeDelay < d.breaker.maxProbe:
		ag.probeDelay = min(ag.probeDelay*2, d.breaker.maxProbe)
	}
	d.armProbeLocked(ctx, ag, ag.probeDelay)
	return ag.probeDelay, true
}

// armProbeLocked pauses the Agent and schedules one probe wake after delay; caller holds ag.mu.
func (d *Daemon) armProbeLocked(ctx context.Context, ag *hostedAgent, delay time.Duration) {
	ag.paused = true
	if ag.probeTimer != nil {
		ag.probeTimer.Stop()
	}
	agentID := ag.spec.MemberID
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		ag.mu.Lock()
		if ag.probeTimer != timer {
			ag.mu.Unlock()
			return
		}
		ag.paused, ag.probeTimer = false, nil
		ag.mu.Unlock()
		d.scheduleWake(ctx, agentID, "", "probe")
	})
	ag.probeTimer = timer
}

// quotaResetGrace is added to a provider-reported quota reset time before probing again.
const quotaResetGrace = time.Minute

// maxQuotaResetWait bounds how far ahead a provider-reported reset time is trusted.
const maxQuotaResetWait = 8 * 24 * time.Hour

var quotaResetPattern = regexp.MustCompile(`(?i)\bresets? in ((?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)\b`)

// quotaResetIn extracts a plan-quota reset delay such as "Resets in 2h35m56s" (agy) or
// "resets in 3d4h" from a failure message, returning 0 when there is none.
func quotaResetIn(msg string) time.Duration {
	m := quotaResetPattern.FindStringSubmatch(msg)
	if m == nil || m[1] == "" {
		return 0
	}
	spec, days := m[1], 0
	if i := strings.IndexByte(spec, 'd'); i >= 0 {
		days, _ = strconv.Atoi(spec[:i])
		spec = spec[i+1:]
	}
	var rest time.Duration
	if spec != "" {
		var err error
		if rest, err = time.ParseDuration(spec); err != nil {
			return 0
		}
	}
	total := time.Duration(days)*24*time.Hour + rest
	if total <= 0 {
		return 0
	}
	return min(total, maxQuotaResetWait)
}

// pauseUntilQuotaReset pauses the Agent right away when the provider says its plan quota is
// exhausted and when it resets, and probes once just after that instead of retrying a turn
// that is certain to fail or walking the exponential probe ladder past the reset.
func (d *Daemon) pauseUntilQuotaReset(ctx context.Context, ag *hostedAgent, runErr error) (time.Duration, bool) {
	resetIn := quotaResetIn(runErr.Error())
	if resetIn == 0 {
		return 0, false
	}
	delay := resetIn + quotaResetGrace
	ag.mu.Lock()
	defer ag.mu.Unlock()
	ag.failStreak++
	if ag.retryTimer != nil {
		ag.retryTimer.Stop()
		ag.retryTimer = nil
	}
	d.armProbeLocked(ctx, ag, delay)
	return delay, true
}

// armRetry schedules one re-run of the loop after a failed turn below the breaker threshold, so
// triggers queued during the failed turn are redelivered without waiting for another wake.
func (d *Daemon) armRetry(ctx context.Context, ag *hostedAgent) time.Duration {
	ag.mu.Lock()
	defer ag.mu.Unlock()
	delay := d.breaker.firstRetry
	for i := 1; i < ag.failStreak && delay < d.breaker.maxRetry; i++ {
		delay *= 2
	}
	delay = min(delay, d.breaker.maxRetry)
	// ±20% jitter keeps many Agents failing on the same provider from retrying in lockstep.
	delay += time.Duration((mrand.Float64()*0.4 - 0.2) * float64(delay))
	if ag.retryTimer != nil {
		ag.retryTimer.Stop()
	}
	agentID := ag.spec.MemberID
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		ag.mu.Lock()
		if ag.retryTimer != timer {
			ag.mu.Unlock()
			return
		}
		ag.retryTimer = nil
		ag.mu.Unlock()
		d.scheduleWake(ctx, agentID, "", "retry")
	})
	ag.retryTimer = timer
	d.logger.Info("Agent retry scheduled", "agent_id", agentID, "fail_streak", ag.failStreak, "delay_ms", delay.Milliseconds())
	return delay
}

func driverHealthy(drv driver.SessionDriver) bool {
	hc, ok := drv.(*agenthost.Client)
	if !ok {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	_, err := hc.Status(ctx)
	return err == nil
}

func isSidecarDialError(err error) bool {
	var opErr *net.OpError
	return errors.As(err, &opErr) && opErr.Op == "dial"
}

// replaceStaleSidecar swaps a driver flagged staleBuild or staleEnv for a fresh instance.
// It runs at the top of each agent-loop iteration, after the previous turn has ended.
func (d *Daemon) replaceStaleSidecar(ag *hostedAgent) {
	ag.mu.Lock()
	defer ag.mu.Unlock()
	if (!ag.staleBuild && !ag.staleEnv) || ag.stopRequested || d.isDraining() {
		return
	}
	if ag.staleEnv {
		old := ag.drv
		ag.staleEnv = false
		ag.staleBuild = false
		if old != nil {
			_ = old.Close()
		}
		drv, code, detail := d.buildAgentDriver(ag, ag.spec)
		ag.drv, ag.failCode, ag.failDetail = drv, code, detail
		if drv == nil {
			d.logger.Warn("Rebuild agent driver after env update failed", "agent_id", ag.spec.MemberID, "error_code", code)
			return
		}
		d.logger.Info("Rebuilt agent driver after env update", "agent_id", ag.spec.MemberID)
		return
	}
	old, ok := ag.drv.(*agenthost.Client)
	if !ok {
		ag.staleBuild = false
		return
	}
	drv, code, detail := d.buildAgentDriver(ag, ag.spec)
	ag.drv, ag.failCode, ag.failDetail = drv, code, detail
	if drv == nil {
		d.logger.Warn("Replace stale-build agent-host sidecar failed", "agent_id", ag.spec.MemberID, "error_code", code)
		go func() { _ = old.Close() }()
		return
	}
	// AttachOrSpawn already shut the old sidecar down; Close would hit its replacement.
	old.Detach()
	d.logger.Info("Replaced agent-host sidecar running an older build", "agent_id", ag.spec.MemberID)
}

// recoverDeadSidecar respawns a missing agent-host sidecar before failing a turn whose
// initial dial never reached any process.
func (d *Daemon) recoverDeadSidecar(ag *hostedAgent, dead *agenthost.Client, spec protocol.AssignedAgentSpec) (*agenthost.Client, error) {
	ag.mu.Lock()
	defer ag.mu.Unlock()
	if ag.drv != dead || ag.stopRequested || d.isDraining() {
		return nil, nil
	}
	drv, code, detail := d.buildAgentDriver(ag, spec)
	if drv == nil {
		return nil, driver.Fail(code, errors.New(detail))
	}
	hc, ok := drv.(*agenthost.Client)
	if !ok {
		_ = drv.Close()
		return nil, nil
	}
	ag.drv = hc
	dead.Detach()
	d.logger.Warn("Respawned dead agent-host sidecar", "agent_id", spec.MemberID)
	return hc, nil
}

func (d *Daemon) fetchAgentInbox(ctx context.Context, agentID string) ([]domain.InboxItem, error) {
	url := strings.TrimRight(d.cfg.ServerURL, "/") + "/api/v1/computer/agents/" + agentID + "/inbox?filter=needs_me"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+d.cfg.ComputerToken)
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("inbox status %d", resp.StatusCode)
	}
	var out struct {
		Items []domain.InboxItem `json:"items"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out.Items, nil
}

func (d *Daemon) fetchAgentPinnedArtifacts(ctx context.Context, agentID string) ([]domain.Artifact, error) {
	u := strings.TrimRight(d.cfg.ServerURL, "/") + "/api/v1/computer/agents/" + agentID + "/artifacts?pinned=1"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+d.cfg.ComputerToken)
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("pinned artifacts status %d", resp.StatusCode)
	}
	var out struct {
		Artifacts []domain.Artifact `json:"artifacts"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out.Artifacts, nil
}

// runAfterTurnStops runs fn immediately when the agent is idle, or asynchronously right after
// the cancelled in-flight turn finishes unwinding (provided the agent is still hosted).
func (d *Daemon) runAfterTurnStops(ctx context.Context, agentID string, ag *hostedAgent, wasBusy bool, loopDone <-chan struct{}, fn func()) {
	if !wasBusy || loopDone == nil {
		fn()
		return
	}
	go func() {
		select {
		case <-loopDone:
		case <-ctx.Done():
			return
		case <-d.stopCh:
			return
		}
		d.mu.RLock()
		stillHosted := d.agents[agentID] == ag
		d.mu.RUnlock()
		if !stillHosted {
			return
		}
		fn()
	}()
}

func withRetryActivity(a *domain.AgentActivity, attempt, maxAttempts int, reason string) *domain.AgentActivity {
	if attempt <= 0 {
		return a
	}
	out := &domain.AgentActivity{}
	if a != nil {
		*out = *a
	}
	out.RetryAttempt = attempt
	out.RetryMax = maxAttempts
	out.RetryReason = reason
	return out
}
