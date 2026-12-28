package computer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	mrand "math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/agenthost"
	"github.com/abcdlsj/sumi/internal/datadir"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/driver/ryndriver"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/version"
)

type Config struct {
	ServerURL     string
	ComputerToken string
	DataDir       string
	DaemonVersion string
	// SumiBinary is the executable exposed to agents as `sumi` on PATH; defaults to os.Executable().
	SumiBinary string
	// UseSidecar hosts each agent's SessionDriver in a detached `sumi agent-host` process so
	// restarting `sumi computer` does not interrupt in-flight turns.
	UseSidecar bool
	// HTTPProxy is an optional HTTP/SOCKS proxy URL injected into agent subprocess environments.
	HTTPProxy string
	// OnSuperseded is invoked when the Server closes this connection with "replaced by newer connection".
	// Returning true stops the reconnect loop (the callback is responsible for detaching/exiting).
	OnSuperseded func() bool
	// Optional factory override for deterministic scenario tests.
	DriverFactory func(spec protocol.AssignedAgentSpec, agentHome string) (driver.SessionDriver, error)
}

type hostedAgent struct {
	checks      sync.Map // active schedule IDs
	homeDir     string
	workDir     string
	memoryDir   string
	driverToken string

	mu sync.Mutex
	// spec and drv are replaced on re-provision; drv is nil when the last provision failed,
	// in which case failCode/failDetail describe why.
	spec           protocol.AssignedAgentSpec
	drv            driver.SessionDriver
	failCode       string
	failDetail     string
	runtimeModel   string
	busy           bool
	loopDone       chan struct{}
	dirty          bool
	focusConvID    string
	focusLatestSeq int64
	activeTurnID   string
	attachedTurnID string
	steerTimer     *time.Timer
	lastSteerFP    string
	// staleBuild marks a sidecar that was re-attached while busy although it runs an older
	// build than the one we would spawn; the agent loop replaces it once that turn has ended.
	staleBuild bool
	// staleEnv marks a driver whose environment (such as HTTP proxy) changed while busy;
	// the agent loop closes and rebuilds it once that turn has ended.
	staleEnv      bool
	cancelTurn    context.CancelCauseFunc
	stopRequested bool
	lastReason    string
	lastConvID    string

	// Failure breaker: after failurePauseThreshold consecutive failed turns the Agent stops
	// taking wakes until a probe timer, Restart, Reset session or a new spec. Unread triggers stay
	// on the Server, so nothing is lost while paused.
	failStreak     int
	lastFailDetail string
	paused         bool
	probeDelay     time.Duration
	probeTimer     *time.Timer
	// retryTimer re-runs the loop after a failed turn; wakes during the backoff only set dirty.
	retryTimer *time.Timer

	// activeTelemetry records proxy-observed sumi CLI side-effects for the in-flight turn.
	activeTelemetry *turnTelemetry
	// pendingRetry preserves the focus conversation if a turn fails after `sumi read` already
	// advanced read_seq on the Server before any reply was sent.
	pendingRetry *retryContext
	// wakeGuard persists zero-progress wake backoff/park state across turns for this Agent.
	wakeGuard *wakeLoopGuard
	// hygiene throttles UserPrompt notices for memory size and approaching session recycles.
	hygiene          turnHygieneTracker
	wakeBackoffTimer *time.Timer
	// stalledStreak bounds consecutive stalledWithWork auto-replacements before surfacing turn_stalled.
	stalledStreak int
}

// turnTelemetry records metadata-only capability proxy outcomes for a single active turn.
type turnTelemetry struct {
	mu         sync.Mutex
	readConvs  map[string]bool
	sentConvs  map[string]bool
	heldConvs  map[string]bool
	reacted    bool
	otherWrite bool
}

func newTurnTelemetry() *turnTelemetry {
	return &turnTelemetry{
		readConvs: make(map[string]bool),
		sentConvs: make(map[string]bool),
		heldConvs: make(map[string]bool),
	}
}

func (t *turnTelemetry) recordRead(convID string) {
	if t == nil || convID == "" {
		return
	}
	t.mu.Lock()
	t.readConvs[convID] = true
	t.mu.Unlock()
}

func (t *turnTelemetry) recordSent(convID string) {
	if t == nil || convID == "" {
		return
	}
	t.mu.Lock()
	t.sentConvs[convID] = true
	delete(t.heldConvs, convID)
	t.mu.Unlock()
}

func (t *turnTelemetry) recordHeld(convID string) {
	if t == nil || convID == "" {
		return
	}
	t.mu.Lock()
	t.heldConvs[convID] = true
	t.mu.Unlock()
}

func (t *turnTelemetry) recordReacted() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.reacted = true
	t.mu.Unlock()
}

func (t *turnTelemetry) recordOtherWrite() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.otherWrite = true
	t.mu.Unlock()
}

func (t *turnTelemetry) didRead(convID string) bool {
	if t == nil || convID == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.readConvs[convID]
}

func (t *turnTelemetry) didReply(convID string) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sentConvs[convID] || t.reacted || t.otherWrite
}

func (t *turnTelemetry) hasUnresolvedHeld(convID string) bool {
	if t == nil || convID == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.heldConvs[convID]
}

type retryContext struct {
	focus   domain.InboxItem
	errCode string
	// hungTool names the call cancelled for going silent (tool_hung), so the retry avoids rerunning it.
	hungTool string
	replied  bool
}

// stopSteerTimerLocked cancels any pending mid-turn steer timer and clears per-turn steer dedup.
// Caller holds ag.mu.
func (ag *hostedAgent) stopSteerTimerLocked() {
	if ag.steerTimer != nil {
		ag.steerTimer.Stop()
		ag.steerTimer = nil
	}
	ag.lastSteerFP = ""
}

// stopWakeBackoffTimerLocked cancels any pending WakeLoopGuard backoff timer. Caller holds ag.mu.
func (ag *hostedAgent) stopWakeBackoffTimerLocked() {
	if ag.wakeBackoffTimer != nil {
		ag.wakeBackoffTimer.Stop()
		ag.wakeBackoffTimer = nil
	}
}

// resetWakeGuardLocked clears persisted zero-progress parks/backoffs and stall streaks on operator
// intervention or spec changes. Caller holds ag.mu.
func (ag *hostedAgent) resetWakeGuardLocked() {
	ag.stopWakeBackoffTimerLocked()
	ag.stalledStreak = 0
	if ag.wakeGuard != nil {
		ag.wakeGuard.Forget()
	}
}

// startBusyLocked marks the agent busy and opens a completion channel for control actions
// that need to wait for an in-flight turn to unwind. Caller holds ag.mu.
func (ag *hostedAgent) startBusyLocked() {
	ag.busy = true
	if ag.loopDone == nil {
		ag.loopDone = make(chan struct{})
	}
}

// finishBusyLocked clears busy and unblocks any control action waiting for the turn to stop.
// Caller holds ag.mu.
func (ag *hostedAgent) finishBusyLocked() {
	ag.busy = false
	if ag.loopDone != nil {
		close(ag.loopDone)
		ag.loopDone = nil
	}
}

// resetBreakerLocked clears the failure breaker; caller holds ag.mu.
func (ag *hostedAgent) resetBreakerLocked() {
	ag.failStreak, ag.lastFailDetail, ag.paused, ag.probeDelay = 0, "", false, 0
	if ag.probeTimer != nil {
		ag.probeTimer.Stop()
		ag.probeTimer = nil
	}
	if ag.retryTimer != nil {
		ag.retryTimer.Stop()
		ag.retryTimer = nil
	}
}

type Daemon struct {
	cfg              Config
	breaker          breakerPolicy
	activity         activityPolicy
	steerDebounce    time.Duration
	wakeLoopBackoff  time.Duration
	proxyRetryDelays []time.Duration
	logger           *slog.Logger
	daemonSessionID  string
	remoteUpgrading  bool
	httpClient       *http.Client
	proxyProbeFn     func(context.Context, string) (time.Duration, error)

	mu              sync.RWMutex
	runCtx          context.Context
	agents          map[string]*hostedAgent
	tokenToAgent    map[string]string
	wsSendCh        chan protocol.Envelope
	connected       bool
	assignedSynced  bool
	connectedAt     time.Time
	serverCaps      []string
	socketPath      string
	socketServer    *http.Server
	socketLn        net.Listener
	socketFile      os.FileInfo // the socket inode this daemon bound; only that one is unlinked
	binDir          string
	httpProxy       string
	draining        bool
	drainRequestID  string
	drainDeadlineAt time.Time
	drainHoldTimer  *time.Timer
	drainCheckCh    chan struct{}
	drainHoldGrace  time.Duration
	detachCh        chan struct{}
	detachOnce      sync.Once
	stopCh          chan struct{}
	stopOnce        sync.Once
}

type breakerPolicy struct {
	threshold           int
	firstProbe          time.Duration
	transientFirstProbe time.Duration
	maxProbe            time.Duration
	// firstRetry/maxRetry back off re-running a failed turn below the threshold.
	firstRetry time.Duration
	maxRetry   time.Duration
}

var defaultBreakerPolicy = breakerPolicy{
	threshold:           3,
	firstProbe:          10 * time.Minute,
	transientFirstProbe: 2 * time.Minute,
	maxProbe:            2 * time.Hour,
	firstRetry:          10 * time.Second,
	maxRetry:            5 * time.Minute,
}

// maxStalledReplacements bounds consecutive stalledWithWork turn replacements before pausing.
const maxStalledReplacements = 2

// errTurnStalled is the cancel cause when a silent turn is cut so queued work can run.
var errTurnStalled = errors.New("turn produced no runtime events while new work was waiting")

// errTurnStopped is the cancel cause when an operator explicitly stops the in-flight turn.
var errTurnStopped = errors.New("turn stopped")

// errServerRestarting indicates the Server announced an intentional restart and expects a fast reconnect.
var errServerRestarting = errors.New("server restarting")

func NewDaemon(cfg Config, logger *slog.Logger) *Daemon {
	if logger == nil {
		logger = slog.Default()
	}
	if cfg.DaemonVersion == "" {
		cfg.DaemonVersion = version.Value()
	}
	if cfg.DataDir == "" {
		cfg.DataDir = datadir.ComputerDir(datadir.RootOrHome())
	}
	httpProxy, _ := NormalizeHTTPProxy(cfg.HTTPProxy)
	return &Daemon{
		cfg:             cfg,
		breaker:         defaultBreakerPolicy,
		activity:        defaultActivityPolicy,
		steerDebounce:   1500 * time.Millisecond,
		logger:          logger,
		daemonSessionID: uuid.NewString(),
		httpClient:      &http.Client{Timeout: 30 * time.Second},
		proxyProbeFn:    ProbeHTTPProxy,
		agents:          make(map[string]*hostedAgent),
		tokenToAgent:    make(map[string]string),
		httpProxy:       httpProxy,
		drainCheckCh:    make(chan struct{}, 1),
		drainHoldGrace:  defaultDrainHoldGrace,
		detachCh:        make(chan struct{}),
		stopCh:          make(chan struct{}),
	}
}

func (d *Daemon) HTTPProxy() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.httpProxy
}

// SetHTTPProxy updates the proxy URL injected into agent subprocesses.
// Idle agents recycle their driver immediately; busy agents recycle after their in-flight turn ends.
// Agents that were paused or backing off after prior failures have their breaker reset and are woken.
func (d *Daemon) SetHTTPProxy(raw string) error {
	normalized, err := NormalizeHTTPProxy(raw)
	if err != nil {
		return err
	}
	d.mu.Lock()
	if d.httpProxy == normalized {
		d.mu.Unlock()
		return nil
	}
	d.httpProxy = normalized
	runCtx := d.runCtx
	agents := make([]*hostedAgent, 0, len(d.agents))
	for _, ag := range d.agents {
		agents = append(agents, ag)
	}
	d.mu.Unlock()

	type failedRebuild struct {
		agentID string
		code    string
		detail  string
	}
	var wakeIDs []string
	var failed []failedRebuild

	for _, ag := range agents {
		ag.mu.Lock()
		if ag.drv == nil {
			ag.staleEnv = false
			ag.mu.Unlock()
			continue
		}
		if ag.busy {
			ag.staleEnv = true
			ag.mu.Unlock()
			continue
		}
		old := ag.drv
		spec := ag.spec
		shouldWake := ag.paused || ag.failStreak > 0 || ag.pendingRetry != nil
		ag.staleEnv = false
		_ = old.Close()
		drv, code, detail := d.buildAgentDriver(ag, spec)
		ag.drv, ag.failCode, ag.failDetail = drv, code, detail
		if drv != nil && shouldWake {
			ag.resetBreakerLocked()
			ag.resetWakeGuardLocked()
			wakeIDs = append(wakeIDs, spec.MemberID)
		} else if drv == nil && shouldWake {
			failed = append(failed, failedRebuild{agentID: spec.MemberID, code: code, detail: detail})
		}
		ag.mu.Unlock()
	}

	for _, f := range failed {
		d.reportAgentState(f.agentID, domain.RuntimeError, "", f.code, f.detail)
	}
	for _, id := range wakeIDs {
		d.reportAgentState(id, domain.RuntimeIdle, "", "", "")
		if runCtx != nil && runCtx.Err() == nil {
			d.scheduleWake(runCtx, id, "", "proxy_updated")
		}
	}
	d.logger.Info("Updated computer HTTP proxy", "configured", normalized != "", "woken_agents", len(wakeIDs))
	return nil
}

func (d *Daemon) annotateFailureDetail(ctx context.Context, detail string) string {
	return domain.BoundErrorDetail(annotateNetworkFailure(ctx, detail, d.HTTPProxy(), d.proxyProbeFn))
}

func (d *Daemon) SocketPath() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.socketPath
}

func (d *Daemon) sharedDir() string {
	if filepath.Base(d.cfg.DataDir) == "computer" {
		return datadir.SharedDir(filepath.Dir(d.cfg.DataDir))
	}
	return filepath.Join(d.cfg.DataDir, "shared")
}

func (d *Daemon) Start(ctx context.Context) error {
	d.mu.Lock()
	d.runCtx = ctx
	d.mu.Unlock()
	if err := os.MkdirAll(d.cfg.DataDir, 0o700); err != nil {
		return fmt.Errorf("create daemon data dir: %w", err)
	}
	if err := os.MkdirAll(d.sharedDir(), 0o700); err != nil {
		return fmt.Errorf("create shared dir: %w", err)
	}
	if err := d.installCLI(); err != nil {
		return err
	}
	if err := d.startCapabilitySocket(); err != nil {
		return err
	}
	go d.connectLoop(ctx)
	go d.diskHygieneLoop(ctx)
	return nil
}

// installCLI points <DataDir>/bin/sumi at the current executable so agents can run `sumi`.
func (d *Daemon) installCLI() error {
	target := d.cfg.SumiBinary
	if target == "" {
		exe, err := os.Executable()
		if err != nil {
			return fmt.Errorf("resolve daemon executable: %w", err)
		}
		target = exe
	}
	if resolved, err := filepath.EvalSymlinks(target); err == nil {
		target = resolved
	}
	binDir := filepath.Join(d.cfg.DataDir, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		return fmt.Errorf("create cli bin dir: %w", err)
	}
	link := filepath.Join(binDir, "sumi")
	tmp := link + ".tmp"
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return fmt.Errorf("link sumi cli: %w", err)
	}
	if err := os.Rename(tmp, link); err != nil {
		return fmt.Errorf("install sumi cli: %w", err)
	}
	d.mu.Lock()
	d.binDir = binDir
	d.mu.Unlock()
	return nil
}

// hostOS maps runtime.GOOS onto the protocol's os values.
func hostOS() string {
	if runtime.GOOS == "darwin" {
		return "macos"
	}
	return runtime.GOOS
}

// detectACPProviders reports providers whose default command binaries resolve on PATH.
func detectACPProviders() []string {
	out := make([]string, 0, len(domain.ACPProviders))
	for _, p := range domain.ACPProviders {
		ok := true
		for _, bin := range ryndriver.ProviderBinaries(p) {
			if _, err := exec.LookPath(bin); err != nil {
				ok = false
				break
			}
		}
		if ok {
			out = append(out, p)
		}
	}
	return out
}

func (d *Daemon) Stop() {
	d.stopWith(false, 0)
}

// StopGraceful gives each agent driver a bounded window to flush persisted session state before stopping.
func (d *Daemon) StopGraceful(timeoutSeconds int) {
	d.stopWith(true, timeoutSeconds)
}

func (d *Daemon) stopWith(graceful bool, timeoutSeconds int) {
	d.stopOnce.Do(func() {
		d.clearDrainTimerLocked()
		close(d.stopCh)
		d.closeSocketLocked()
		d.mu.Lock()
		agents := make([]*hostedAgent, 0, len(d.agents))
		for _, ag := range d.agents {
			agents = append(agents, ag)
		}
		d.mu.Unlock()
		for _, ag := range agents {
			ag.mu.Lock()
			ag.resetBreakerLocked()
			ag.stopSteerTimerLocked()
			ag.stopWakeBackoffTimerLocked()
			drv := ag.drv
			ag.mu.Unlock()
			if drv == nil {
				continue
			}
			if graceful {
				if gc, ok := drv.(driver.GracefulCloser); ok {
					_ = gc.GracefulClose(timeoutSeconds)
					continue
				}
			}
			_ = drv.Close()
		}
	})
}

// Detach stops this Daemon process for a hot upgrade while keeping every `sumi agent-host`
// sidecar and any in-flight turns running undisturbed.
func (d *Daemon) Detach() {
	d.detachOnce.Do(func() { close(d.detachCh) })
	d.stopOnce.Do(func() {
		d.clearDrainTimerLocked()
		close(d.stopCh)
		d.closeSocketLocked()
		d.mu.Lock()
		for _, ag := range d.agents {
			ag.mu.Lock()
			ag.resetBreakerLocked()
			ag.stopSteerTimerLocked()
			ag.stopWakeBackoffTimerLocked()
			if hc, ok := ag.drv.(*agenthost.Client); ok {
				hc.Detach()
			}
			ag.mu.Unlock()
		}
		d.mu.Unlock()
	})
}

func (d *Daemon) closeSocketLocked() {
	d.mu.Lock()
	srv, ln, sock, owned := d.socketServer, d.socketLn, d.socketPath, d.socketFile
	d.socketServer, d.socketLn, d.socketFile = nil, nil, nil
	d.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	} else if ln != nil {
		_ = ln.Close()
	}
	// Only unlink capability.sock while this daemon still owns the listener, and only if the
	// path still names the socket it bound. During hot upgrade a successor may already have
	// bound the same deterministic path, and deleting by path would remove its socket.
	if (srv != nil || ln != nil) && sock != "" {
		removeOwnedSocket(sock, owned)
	}
}

// removeOwnedSocket unlinks path only when it is still the same file as owned (same dev and
// inode). The check and the unlink are not atomic, but this runs synchronously inside
// ReleaseCapabilitySocket and a successor binds only after that returns.
func removeOwnedSocket(path string, owned os.FileInfo) {
	if owned == nil {
		return
	}
	cur, err := os.Lstat(path)
	if err != nil || !os.SameFile(cur, owned) {
		return
	}
	_ = os.Remove(path)
}

// RebindCapabilitySocket re-opens capability.sock after a failed hot-upgrade rollback.
func (d *Daemon) RebindCapabilitySocket() error {
	return d.startCapabilitySocket()
}

// ReleaseCapabilitySocket closes capability.sock without stopping the daemon, used during
// verified replacement handoff so the candidate daemon can bind the deterministic socket path.
func (d *Daemon) ReleaseCapabilitySocket() {
	d.closeSocketLocked()
}

func (d *Daemon) connectLoop(ctx context.Context) {
	backoff := 500 * time.Millisecond
	for {
		select {
		case <-ctx.Done():
			return
		case <-d.stopCh:
			return
		default:
		}
		connectedAt := time.Now()
		err := d.runConnection(ctx)
		if isReplacedConnectionError(err) && d.cfg.OnSuperseded != nil && d.cfg.OnSuperseded() {
			return
		}
		fastReconnect := errors.Is(err, errServerRestarting)
		if err != nil && !fastReconnect {
			d.logger.Warn("Computer connection ended", "error", err.Error())
		}
		if fastReconnect {
			backoff = 100*time.Millisecond + time.Duration(mrand.IntN(250))*time.Millisecond
		} else if time.Since(connectedAt) > 60*time.Second {
			backoff = 500 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return
		case <-d.stopCh:
			return
		case <-time.After(backoff):
			if fastReconnect {
				backoff = 500 * time.Millisecond
			} else if backoff < 15*time.Second {
				backoff *= 2
			}
		}
	}
}

func isReplacedConnectionError(err error) bool {
	if err == nil {
		return false
	}
	return websocket.CloseStatus(err) == websocket.StatusGoingAway &&
		strings.Contains(err.Error(), "replaced by newer connection")
}

func (d *Daemon) runConnection(ctx context.Context) error {
	wsURL := strings.Replace(strings.TrimRight(d.cfg.ServerURL, "/"), "http", "ws", 1) + "/ws/computer"
	dialCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + d.cfg.ComputerToken}},
	})
	cancel()
	if err != nil {
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(10 << 20)

	hostname, _ := os.Hostname()
	hello := protocol.Envelope{
		Type: protocol.TypeHello,
		Hello: &protocol.HelloFrame{
			ProtocolVersion: protocol.Version,
			DaemonSessionID: d.daemonSessionID,
			DaemonVersion:   d.cfg.DaemonVersion,
			Hostname:        hostname,
			OS:              hostOS(),
			ACPProviders:    detectACPProviders(),
			Capabilities:    protocol.Supported,
			Metrics:         collectHostMetrics(d.cfg.DataDir),
		},
	}
	helloBytes, _ := json.Marshal(hello)
	if err := conn.Write(ctx, websocket.MessageText, helloBytes); err != nil {
		return err
	}

	_, ackBytes, err := conn.Read(ctx)
	if err != nil {
		return err
	}
	var ack protocol.Envelope
	if err := json.Unmarshal(ackBytes, &ack); err != nil || ack.Type != protocol.TypeHelloAck || ack.HelloAck == nil {
		return fmt.Errorf("unexpected hello_ack")
	}

	if !protocol.Compatible(ack.HelloAck.ProtocolVersion) {
		return fmt.Errorf("server protocol version %d is not supported", ack.HelloAck.ProtocolVersion)
	}

	sendCh := make(chan protocol.Envelope, 64)
	d.mu.Lock()
	d.wsSendCh = sendCh
	d.connected = true
	d.connectedAt = time.Now().UTC()
	d.serverCaps = ack.HelloAck.Capabilities
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		if d.wsSendCh == sendCh {
			d.wsSendCh = nil
			d.connected = false
			d.assignedSynced = false
		}
		d.mu.Unlock()
	}()

	// Retire any locally tracked agents no longer assigned by the Server (e.g. retired or space deleted while offline).
	assigned := make(map[string]struct{}, len(ack.HelloAck.Agents))
	for _, sp := range ack.HelloAck.Agents {
		assigned[sp.MemberID] = struct{}{}
	}
	var staleIDs []string
	d.mu.RLock()
	for id := range d.agents {
		if _, ok := assigned[id]; !ok {
			staleIDs = append(staleIDs, id)
		}
	}
	d.mu.RUnlock()
	for _, id := range staleIDs {
		d.retireAgent(id)
	}

	// Provision all assigned agents and trigger initial inbox check on reconnect.
	for _, sp := range ack.HelloAck.Agents {
		d.provisionAndWake(ctx, sp, "reconnect")
	}
	d.mu.Lock()
	if d.wsSendCh == sendCh {
		d.assignedSynced = true
	}
	d.mu.Unlock()

	// Senders may still hold sendCh after disconnect. Cancel the writer without
	// closing its channel, and leave in-flight agent turns on the parent context.
	connCtx, stopConnection := context.WithCancel(ctx)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		defer stopConnection()
		hb := time.NewTicker(15 * time.Second)
		defer hb.Stop()
		for {
			select {
			case <-connCtx.Done():
				return
			case <-d.stopCh:
				return
			case <-hb.C:
				raw, _ := json.Marshal(protocol.Envelope{
					Type: protocol.TypeHeartbeat,
					Heartbeat: &protocol.HeartbeatFrame{
						DaemonSessionID: d.daemonSessionID,
						Metrics:         collectHostMetrics(d.cfg.DataDir),
					},
				})
				wctx, wcancel := context.WithTimeout(connCtx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, raw)
				wcancel()
				if err != nil {
					return
				}
			case env := <-sendCh:
				raw, _ := json.Marshal(env)
				wctx, wcancel := context.WithTimeout(connCtx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, raw)
				wcancel()
				if err != nil {
					return
				}
			}
		}
	}()
	defer func() {
		stopConnection()
		<-writerDone
	}()

	for {
		_, msgBytes, err := conn.Read(connCtx)
		if err != nil {
			return err
		}
		var env protocol.Envelope
		if err := json.Unmarshal(msgBytes, &env); err != nil {
			continue
		}
		switch env.Type {
		case protocol.TypeWake:
			if env.Wake != nil {
				d.scheduleWake(ctx, env.Wake.AgentMemberID, env.Wake.ConversationID, env.Wake.Reason)
			}
		case protocol.TypeAgentControl:
			if env.AgentControl != nil {
				d.handleControl(ctx, *env.AgentControl)
			}
		case protocol.TypeScheduleCheck:
			if req := env.ScheduleCheck; req != nil && d.serverHas(protocol.CapScheduleCheck) {
				go d.handleScheduleCheck(connCtx, *req)
			}
		case protocol.TypeWorkspaceList:
			if env.WorkspaceList != nil {
				req := *env.WorkspaceList
				go d.handleWorkspaceList(req)
			}
		case protocol.TypeWorkspaceRead:
			if env.WorkspaceRead != nil {
				req := *env.WorkspaceRead
				go d.handleWorkspaceRead(req)
			}
		case protocol.TypeWorkspaceResolve:
			if env.WorkspaceResolve != nil {
				req := *env.WorkspaceResolve
				go d.handleWorkspaceResolve(req)
			}
		case protocol.TypeExtensionsDiscover:
			if env.ExtensionsDiscover != nil {
				req := *env.ExtensionsDiscover
				go d.handleExtensionsDiscover(req)
			}
		case protocol.TypeRaftDiscover:
			if env.RaftDiscover != nil {
				req := *env.RaftDiscover
				go d.handleRaftDiscover(req)
			}
		case protocol.TypeRaftMigrateAgent:
			if env.RaftMigrateAgent != nil {
				req := *env.RaftMigrateAgent
				go d.handleRaftMigrateAgent(req)
			}
		case protocol.TypeShutdown:
			if env.Shutdown != nil && env.Shutdown.Reason == "server_restarting" {
				return errServerRestarting
			}
			return nil
		}
	}
}

func (d *Daemon) agentScopeDir(agentID string, scope domain.WorkspaceScope) (string, error) {
	norm, err := domain.NormalizeWorkspaceScope(scope)
	if err != nil {
		return "", err
	}
	d.mu.RLock()
	ag := d.agents[agentID]
	d.mu.RUnlock()
	if ag == nil {
		return "", domain.NewError(domain.CodeNotFound, "agent is not hosted on this computer")
	}
	if norm == domain.ScopeMemory {
		return ag.memoryDir, nil
	}
	return ag.workDir, nil
}

func workspaceErrFrame(err error) (string, string) {
	var de *domain.Error
	if errors.As(err, &de) {
		return string(de.Code), de.Message
	}
	return string(domain.CodeInternal), "workspace request failed"
}

func (d *Daemon) handleWorkspaceList(req protocol.WorkspaceListFrame) {
	res := &protocol.WorkspaceListResultFrame{RequestID: req.RequestID}
	rootDir, err := d.agentScopeDir(req.AgentMemberID, req.Scope)
	if err != nil {
		res.ErrorCode, res.Error = workspaceErrFrame(err)
	} else {
		listing, err := listWorkspaceDir(rootDir, req.Path, req.IncludeHidden)
		if err != nil {
			res.ErrorCode, res.Error = workspaceErrFrame(err)
		} else {
			res.Listing = listing
		}
	}
	d.sendWS(protocol.Envelope{
		Type:                protocol.TypeWorkspaceListResult,
		WorkspaceListResult: res,
	})
}

func (d *Daemon) handleExtensionsDiscover(req protocol.ExtensionsDiscoverFrame) {
	cat := ryndriver.DiscoverHostExtensions()
	d.sendWS(protocol.Envelope{
		Type: protocol.TypeExtensionsDiscoverResult,
		ExtensionsDiscoverResult: &protocol.ExtensionsDiscoverResultFrame{
			RequestID: req.RequestID,
			Catalog:   cat,
		},
	})
}

func (d *Daemon) handleRaftDiscover(req protocol.RaftDiscoverFrame) {
	res := &protocol.RaftDiscoverResultFrame{RequestID: req.RequestID}
	discovered, err := discoverRaftLocal(req.RaftHome)
	if err != nil {
		res.ErrorCode, res.Error = workspaceErrFrame(err)
	} else {
		res.Result = discovered
	}
	d.sendWS(protocol.Envelope{
		Type:               protocol.TypeRaftDiscoverResult,
		RaftDiscoverResult: res,
	})
}

func (d *Daemon) handleRaftMigrateAgent(req protocol.RaftMigrateAgentFrame) {
	res := &protocol.RaftMigrateAgentResultFrame{RequestID: req.RequestID}
	migrated, err := migrateRaftAgentLocal(d.cfg.DataDir, req.RaftHome, req.SourceDir, req.TargetAgentID)
	if err != nil {
		res.ErrorCode, res.Error = workspaceErrFrame(err)
	} else {
		res.Result = migrated
	}
	d.sendWS(protocol.Envelope{
		Type:                   protocol.TypeRaftMigrateAgentResult,
		RaftMigrateAgentResult: res,
	})
}

func (d *Daemon) handleWorkspaceRead(req protocol.WorkspaceReadFrame) {
	res := &protocol.WorkspaceReadResultFrame{RequestID: req.RequestID}
	norm, err := domain.NormalizeWorkspaceScope(req.Scope)
	if err != nil {
		res.ErrorCode, res.Error = workspaceErrFrame(err)
	} else if norm == domain.ScopeLocal {
		// Still confirm the referenced agent is hosted on this computer before reading.
		if _, err := d.agentScopeDir(req.AgentMemberID, domain.ScopeWorkspace); err != nil {
			res.ErrorCode, res.Error = workspaceErrFrame(err)
		} else {
			file, err := readLocalFile(req.Path)
			if err != nil {
				res.ErrorCode, res.Error = workspaceErrFrame(err)
			} else {
				res.File = file
			}
		}
	} else {
		rootDir, err := d.agentScopeDir(req.AgentMemberID, norm)
		if err != nil {
			res.ErrorCode, res.Error = workspaceErrFrame(err)
		} else {
			file, err := readWorkspaceFile(rootDir, req.Path)
			if err != nil {
				res.ErrorCode, res.Error = workspaceErrFrame(err)
			} else {
				res.File = file
			}
		}
	}
	d.sendWS(protocol.Envelope{
		Type:                protocol.TypeWorkspaceReadResult,
		WorkspaceReadResult: res,
	})
}

func (d *Daemon) handleWorkspaceResolve(req protocol.WorkspaceResolveFrame) {
	res := &protocol.WorkspaceResolveResultFrame{RequestID: req.RequestID}
	d.mu.RLock()
	ag := d.agents[req.AgentMemberID]
	d.mu.RUnlock()
	if ag == nil {
		res.ErrorCode, res.Error = workspaceErrFrame(domain.NewError(domain.CodeNotFound, "agent is not hosted on this computer"))
	} else {
		res.Results = resolveAgentFiles(ag.workDir, ag.memoryDir, req.Paths, req.LocalDirs, req.AllowLocal)
	}
	d.sendWS(protocol.Envelope{
		Type:                   protocol.TypeWorkspaceResolveResult,
		WorkspaceResolveResult: res,
	})
}

func (d *Daemon) serverHas(c string) bool {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return protocol.Has(d.serverCaps, c)
}

func (d *Daemon) sendWS(env protocol.Envelope) {
	d.mu.RLock()
	ch := d.wsSendCh
	d.mu.RUnlock()
	if ch == nil {
		return
	}
	select {
	case ch <- env:
	default:
	}
}

func (d *Daemon) reportAgentState(agentID string, state domain.RuntimeState, focusConvID, errCode, errDetail string) {
	d.reportAgentStateWith(agentID, state, focusConvID, errCode, errDetail, nil)
}

// reportTurnUsage sends the token usage of a finished turn. Turns that billed nothing
// (for example a driver that failed before its first request) are skipped.
func (d *Daemon) reportTurnUsage(agentID, turnID, convID string, res driver.TurnResult, outcome string, dur time.Duration) {
	if res.InputTokens <= 0 && res.OutputTokens <= 0 {
		return
	}
	if turnID == "" || !d.serverHas(protocol.CapAgentUsage) {
		return
	}
	model := strings.TrimSpace(res.Model)
	if model == "" {
		model = d.agentRuntimeModel(agentID)
	}
	d.sendWS(protocol.Envelope{
		Type: protocol.TypeAgentUsage,
		AgentUsage: &protocol.AgentUsageFrame{
			DaemonSessionID:       d.daemonSessionID,
			AgentMemberID:         agentID,
			TurnID:                turnID,
			ConversationID:        convID,
			Model:                 model,
			InputTokens:           int64(res.InputTokens),
			CachedInputTokens:     int64(res.CachedInputTokens),
			CacheWriteInputTokens: int64(res.CacheWriteInputTokens),
			OutputTokens:          int64(res.OutputTokens),
			ToolCalls:             res.ToolCalls,
			DurationMs:            dur.Milliseconds(),
			Outcome:               outcome,
			EndedAt:               time.Now().UTC().Format(time.RFC3339Nano),
		},
	})
}

func (d *Daemon) agentRuntimeModel(agentID string) string {
	d.mu.RLock()
	ag := d.agents[agentID]
	d.mu.RUnlock()
	if ag == nil {
		return ""
	}
	ag.mu.Lock()
	m := ag.runtimeModel
	ag.mu.Unlock()
	return m
}

// reportQuotaPaused reports an Agent waiting for its provider quota to reset as paused with
// the time it retries on its own. Servers without the paused state get the old error report.
func (d *Daemon) reportQuotaPaused(agentID, focusConvID, code, detail string, delay time.Duration) {
	if !d.serverHas(protocol.CapAgentPaused) {
		detail = domain.BoundErrorDetail(fmt.Sprintf("quota exhausted, retry in %s: %s", delay.Round(time.Second), detail))
		d.reportAgentState(agentID, domain.RuntimeError, focusConvID, code, detail)
		return
	}
	d.sendWS(protocol.Envelope{
		Type: protocol.TypeAgentState,
		AgentState: &protocol.AgentStateFrame{
			DaemonSessionID:     d.daemonSessionID,
			AgentMemberID:       agentID,
			RuntimeState:        domain.RuntimePaused,
			RuntimeModel:        d.agentRuntimeModel(agentID),
			FocusConversationID: focusConvID,
			ErrorCode:           code,
			ErrorDetail:         detail,
			ResumeAt:            time.Now().Add(delay).UTC().Format(time.RFC3339),
		},
	})
}

func (d *Daemon) reportAgentStateWith(agentID string, state domain.RuntimeState, focusConvID, errCode, errDetail string, activity *domain.AgentActivity) {
	if activity != nil && !d.serverHas(protocol.CapAgentActivity) {
		return
	}
	d.sendWS(protocol.Envelope{
		Type: protocol.TypeAgentState,
		AgentState: &protocol.AgentStateFrame{
			DaemonSessionID:     d.daemonSessionID,
			AgentMemberID:       agentID,
			RuntimeState:        state,
			RuntimeModel:        d.agentRuntimeModel(agentID),
			FocusConversationID: focusConvID,
			ErrorCode:           errCode,
			ErrorDetail:         errDetail,
			Activity:            activity,
		},
	})
}

// provisionAndWake (re)provisions an agent and reports its resulting state.
