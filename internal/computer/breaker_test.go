package computer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/protocol"
)

type failingDriver struct{ turns atomic.Int32 }

func (f *failingDriver) RunTurn(context.Context, driver.TurnInput) (driver.TurnResult, error) {
	f.turns.Add(1)
	return driver.TurnResult{}, driver.Fail(domain.AgentErrModelAuthFailed, errors.New("401 unauthorized"))
}
func (f *failingDriver) ResetSession() error { return nil }
func (f *failingDriver) Close() error        { return nil }

func TestFailureBreakerPausesProbesAndResetsOnRestart(t *testing.T) {
	inbox := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"items": []domain.InboxItem{{ConversationID: "c1", Title: "@Owner", Reason: "dm", UnreadCount: 1}}})
	}))
	defer inbox.Close()

	drv := &failingDriver{}
	d := NewDaemon(Config{
		ServerURL: inbox.URL,
		DataDir:   t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
			return drv, nil
		},
	}, nil)
	d.breaker = breakerPolicy{threshold: 2, firstProbe: 150 * time.Millisecond, maxProbe: time.Second, firstRetry: 20 * time.Millisecond, maxRetry: 40 * time.Millisecond}
	defer d.Stop()
	ctx := context.Background()
	ag := d.provisionAgent(builtinSpec("m1"))
	state := func() (bool, time.Duration) { ag.mu.Lock(); defer ag.mu.Unlock(); return ag.paused, ag.probeDelay }
	pausedWith := func(delay time.Duration) func() bool {
		return func() bool { p, dl := state(); return p && dl == delay }
	}

	// One wake: the first failure retries on its own, the second hits the threshold and pauses.
	d.scheduleWake(ctx, "agent-1", "c1", "dm")
	waitFor(t, pausedWith(150*time.Millisecond))
	if n := drv.turns.Load(); n != 2 {
		t.Fatalf("turns before pause = %d", n)
	}

	d.scheduleWake(ctx, "agent-1", "c1", "dm") // Ignored while paused: no tokens burned on a failing driver.
	if n := drv.turns.Load(); n != 2 {
		t.Fatalf("paused agent ran a turn: %d", n)
	}

	// The probe runs exactly one turn; its failure re-pauses with a doubled delay.
	waitFor(t, pausedWith(300*time.Millisecond))
	if n := drv.turns.Load(); n != 3 {
		t.Fatalf("probe turns = %d", n)
	}

	// A human Restart clears the breaker: two fresh failures pause again at the first probe delay.
	d.handleControl(ctx, protocol.AgentControlFrame{AgentMemberID: "agent-1", Action: "restart"})
	waitFor(t, pausedWith(150*time.Millisecond))
	if n := drv.turns.Load(); n != 5 {
		t.Fatalf("turns after restart = %d", n)
	}
}

// flakyDriver fails its first turn and succeeds afterwards.
type flakyDriver struct{ turns atomic.Int32 }

func (f *flakyDriver) RunTurn(context.Context, driver.TurnInput) (driver.TurnResult, error) {
	if f.turns.Add(1) == 1 {
		return driver.TurnResult{}, errors.New("transient")
	}
	return driver.TurnResult{}, nil
}
func (f *flakyDriver) ResetSession() error { return nil }
func (f *flakyDriver) Close() error        { return nil }

// pendingInbox serves one unread item until the agent has run `clearAfter` turns.
func pendingInbox(t *testing.T, turns func() int32, clearAfter int32) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		items := []domain.InboxItem{}
		if turns() < clearAfter {
			items = append(items, domain.InboxItem{ConversationID: "c1", Title: "#werewolf", Reason: "mention", UnreadCount: 1})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestFailedTurnRedeliversWithoutNewWake(t *testing.T) {
	drv := &flakyDriver{}
	srv := pendingInbox(t, drv.turns.Load, 2)
	d := NewDaemon(Config{ServerURL: srv.URL, DataDir: t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) { return drv, nil }}, nil)
	d.breaker = breakerPolicy{threshold: 3, firstProbe: time.Hour, maxProbe: time.Hour, firstRetry: 30 * time.Millisecond, maxRetry: time.Second}
	defer d.Stop()
	ag := d.provisionAgent(builtinSpec("m1"))

	d.scheduleWake(context.Background(), "agent-1", "c1", "mention")
	waitFor(t, func() bool { return drv.turns.Load() == 2 })
	waitFor(t, func() bool {
		ag.mu.Lock()
		defer ag.mu.Unlock()
		return !ag.busy && ag.failStreak == 0 && ag.retryTimer == nil
	})
}

func TestRetryBackoffHoldsWakesAndGrows(t *testing.T) {
	d := NewDaemon(Config{DataDir: t.TempDir()}, nil)
	d.breaker = breakerPolicy{threshold: 9, firstProbe: time.Hour, maxProbe: time.Hour, firstRetry: time.Second, maxRetry: 4 * time.Second}
	defer d.Stop()
	ag := d.provisionAgent(builtinSpec("m1"))
	for streak, want := range map[int]time.Duration{1: time.Second, 2: 2 * time.Second, 3: 4 * time.Second, 6: 4 * time.Second} {
		ag.mu.Lock()
		ag.failStreak = streak
		ag.mu.Unlock()
		got := d.armRetry(context.Background(), ag)
		if lo, hi := want*8/10, want*12/10; got < lo || got > hi {
			t.Fatalf("streak %d: retry in %s, want %s ±20%%", streak, got, want)
		}
	}
	// A wake during the backoff only marks dirty; the retry runs it.
	d.scheduleWake(context.Background(), "agent-1", "c1", "dm")
	ag.mu.Lock()
	busy, dirty := ag.busy, ag.dirty
	ag.resetBreakerLocked()
	stopped := ag.retryTimer == nil
	ag.mu.Unlock()
	if busy || !dirty || !stopped {
		t.Fatalf("wake during backoff: busy=%v dirty=%v timerCleared=%v", busy, dirty, stopped)
	}
}

// silentDriver blocks without emitting runtime events until its context ends.
type silentDriver struct{ turns atomic.Int32 }

func (s *silentDriver) RunTurn(ctx context.Context, _ driver.TurnInput) (driver.TurnResult, error) {
	if s.turns.Add(1) > 1 {
		return driver.TurnResult{}, nil
	}
	<-ctx.Done()
	return driver.TurnResult{}, ctx.Err()
}
func (s *silentDriver) ResetSession() error { return nil }
func (s *silentDriver) Close() error        { return nil }

func TestSilentTurnIsCancelledOnlyWhenWorkIsWaiting(t *testing.T) {
	drv := &silentDriver{}
	srv := pendingInbox(t, drv.turns.Load, 2)
	d := NewDaemon(Config{ServerURL: srv.URL, DataDir: t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) { return drv, nil }}, nil)
	d.activity = activityPolicy{minInterval: time.Millisecond, stallAfter: time.Hour, cancelIdle: 60 * time.Millisecond, cancelIdleOpenTool: time.Hour, checkEvery: 10 * time.Millisecond}
	d.breaker = breakerPolicy{threshold: 3, firstProbe: time.Hour, maxProbe: time.Hour, firstRetry: 10 * time.Millisecond, maxRetry: time.Second}
	ch := make(chan protocol.Envelope, 64)
	d.wsSendCh = ch
	d.serverCaps = []string{protocol.CapAgentActivity}
	defer d.Stop()
	ag := d.provisionAgent(builtinSpec("m1"))
	ctx := context.Background()

	d.scheduleWake(ctx, "agent-1", "c1", "mention")
	// Silent past the bound with nothing queued: the turn keeps running.
	time.Sleep(200 * time.Millisecond)
	if n := drv.turns.Load(); n != 1 {
		t.Fatalf("turns = %d", n)
	}
	ag.mu.Lock()
	busy := ag.busy
	ag.mu.Unlock()
	if !busy {
		t.Fatal("silent turn without queued work must not be cancelled")
	}

	// New work arrives: the silent turn is cut as turn_stalled and the retry handles the wake.
	d.scheduleWake(ctx, "agent-1", "c1", "mention")
	waitFor(t, func() bool { return drv.turns.Load() == 2 })
	sawStalled := false
	for len(ch) > 0 {
		if env := <-ch; env.AgentState != nil && env.AgentState.ErrorCode == domain.AgentErrTurnStalled {
			sawStalled = true
		}
	}
	if !sawStalled {
		t.Fatal("expected a turn_stalled error report")
	}
}

type stoppableDriver struct {
	started   chan struct{}
	turns     atomic.Int32
	resetCnt  atomic.Int32
	cancelled atomic.Int32
}

func (b *stoppableDriver) RunTurn(ctx context.Context, _ driver.TurnInput) (driver.TurnResult, error) {
	if b.turns.Add(1) == 1 {
		close(b.started)
		<-ctx.Done()
		b.cancelled.Add(1)
		return driver.TurnResult{}, ctx.Err()
	}
	return driver.TurnResult{}, nil
}
func (b *stoppableDriver) ResetSession() error { b.resetCnt.Add(1); return nil }
func (b *stoppableDriver) Close() error        { return nil }

func TestStopTurnCancelsInFlightTurnWithoutTrippingBreakerOrResettingSession(t *testing.T) {
	drv := &stoppableDriver{started: make(chan struct{})}
	srv := pendingInbox(t, drv.turns.Load, 2)
	d := NewDaemon(Config{
		ServerURL: srv.URL,
		DataDir:   t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
			return drv, nil
		},
	}, nil)
	ch := make(chan protocol.Envelope, 64)
	d.wsSendCh = ch
	d.serverCaps = []string{protocol.CapAgentActivity}
	defer d.Stop()
	ag := d.provisionAgent(builtinSpec("m1"))
	ctx := context.Background()

	d.scheduleWake(ctx, "agent-1", "c1", "mention")
	<-drv.started

	// Queue a wake while busy; stop_turn must cancel the turn and not immediately re-wake it.
	d.scheduleWake(ctx, "agent-1", "c1", "mention")
	d.handleControl(ctx, protocol.AgentControlFrame{AgentMemberID: "agent-1", Action: "stop_turn"})

	waitFor(t, func() bool {
		ag.mu.Lock()
		defer ag.mu.Unlock()
		return !ag.busy && ag.cancelTurn == nil
	})
	if drv.cancelled.Load() != 1 {
		t.Fatalf("cancelled = %d, want 1", drv.cancelled.Load())
	}
	if drv.resetCnt.Load() != 0 {
		t.Fatalf("stop_turn must not reset session, resetCnt = %d", drv.resetCnt.Load())
	}
	ag.mu.Lock()
	failStreak, paused, dirty, retry := ag.failStreak, ag.paused, ag.dirty, ag.retryTimer
	ag.mu.Unlock()
	if failStreak != 0 || paused || dirty || retry != nil {
		t.Fatalf("unexpected state after stop_turn: failStreak=%d paused=%v dirty=%v retry=%v", failStreak, paused, dirty, retry != nil)
	}
	if drv.turns.Load() != 1 {
		t.Fatalf("stop_turn must not immediately start a second turn, turns=%d", drv.turns.Load())
	}

	var lastState domain.RuntimeState
	for len(ch) > 0 {
		env := <-ch
		if env.AgentState != nil {
			if env.AgentState.RuntimeState == domain.RuntimeError {
				t.Fatalf("stop_turn must not report error state: %+v", env.AgentState)
			}
			lastState = env.AgentState.RuntimeState
		}
	}
	if lastState != domain.RuntimeIdle {
		t.Fatalf("last reported state = %q, want idle", lastState)
	}

	// A subsequent wake runs normally on the preserved session.
	d.scheduleWake(ctx, "agent-1", "c1", "mention")
	waitFor(t, func() bool { return drv.turns.Load() == 2 })
}

func TestBusyRestartAndResetSessionCancelInFlightTurn(t *testing.T) {
	for _, action := range []string{"restart", "reset_session"} {
		t.Run(action, func(t *testing.T) {
			drv := &stoppableDriver{started: make(chan struct{})}
			srv := pendingInbox(t, drv.turns.Load, 3)
			d := NewDaemon(Config{
				ServerURL: srv.URL,
				DataDir:   t.TempDir(),
				DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
					return drv, nil
				},
			}, nil)
			ch := make(chan protocol.Envelope, 64)
			d.wsSendCh = ch
			defer d.Stop()
			d.provisionAgent(builtinSpec("m1"))
			ctx := context.Background()

			d.scheduleWake(ctx, "agent-1", "c1", "mention")
			<-drv.started

			d.handleControl(ctx, protocol.AgentControlFrame{AgentMemberID: "agent-1", Action: action})

			// The in-flight turn must be cancelled AND a fresh turn must start after unwinding.
			waitFor(t, func() bool { return drv.cancelled.Load() == 1 && drv.turns.Load() >= 2 })
			if action == "reset_session" && drv.resetCnt.Load() != 1 {
				t.Fatalf("reset_session resetCnt = %d, want 1", drv.resetCnt.Load())
			}
		})
	}
}

func TestRetryTurnReportsRetryActivity(t *testing.T) {
	drv := &flakyDriver{}
	srv := pendingInbox(t, drv.turns.Load, 2)
	d := NewDaemon(Config{
		ServerURL: srv.URL,
		DataDir:   t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
			return drv, nil
		},
	}, nil)
	d.breaker = breakerPolicy{
		threshold:  3,
		firstProbe: 100 * time.Millisecond,
		maxProbe:   time.Second,
		firstRetry: 10 * time.Millisecond,
		maxRetry:   50 * time.Millisecond,
	}
	ch := make(chan protocol.Envelope, 64)
	d.wsSendCh = ch
	d.serverCaps = []string{protocol.CapAgentActivity}
	defer d.Stop()
	d.provisionAgent(builtinSpec("m1"))

	d.scheduleWake(context.Background(), "agent-1", "c1", "mention")
	waitFor(t, func() bool { return drv.turns.Load() >= 2 })

	var foundRetry *domain.AgentActivity
	for len(ch) > 0 {
		env := <-ch
		if env.AgentState != nil && env.AgentState.RuntimeState == domain.RuntimeWorking && env.AgentState.Activity != nil && env.AgentState.Activity.RetryAttempt > 0 {
			foundRetry = env.AgentState.Activity
		}
	}
	if foundRetry == nil {
		t.Fatal("expected retry turn to report working activity with RetryAttempt > 0")
	}
	if foundRetry.RetryAttempt != 2 || foundRetry.RetryMax != 3 || foundRetry.RetryReason == "" {
		t.Fatalf("unexpected retry activity: %+v", foundRetry)
	}
}

func TestTransientNetworkFailureUsesShorterProbeDelay(t *testing.T) {
	d := NewDaemon(Config{DataDir: t.TempDir()}, nil)
	d.breaker = breakerPolicy{
		threshold:           2,
		firstProbe:          10 * time.Minute,
		transientFirstProbe: 2 * time.Minute,
		maxProbe:            2 * time.Hour,
		firstRetry:          10 * time.Second,
		maxRetry:            time.Minute,
	}
	defer d.Stop()
	ag := d.provisionAgent(builtinSpec("m1"))
	ctx := context.Background()

	if !isTransientNetworkFailure(domain.AgentErrModelUnreachable, "Connection error.: read ECONNRESET") {
		t.Fatal("expected ECONNRESET model_unreachable to be classified as transient network failure")
	}
	if !isTransientNetworkFailure(domain.AgentErrModelUnreachable, "Request timed out.: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)") {
		t.Fatal("expected UND_ERR_CONNECT_TIMEOUT model_unreachable to be classified as transient network failure")
	}
	if isTransientNetworkFailure(domain.AgentErrModelUnreachable, "402 insufficient_balance") {
		t.Fatal("expected 402 insufficient_balance not to be classified as transient network failure")
	}

	if _, paused := d.recordFailure(ctx, ag, true); paused {
		t.Fatal("first failure should not pause")
	}
	delay, paused := d.recordFailure(ctx, ag, true)
	if !paused || delay != 2*time.Minute {
		t.Fatalf("expected transient pause with 2m delay, got paused=%v delay=%v", paused, delay)
	}
	delay2, paused2 := d.recordFailure(ctx, ag, true)
	if !paused2 || delay2 != 4*time.Minute {
		t.Fatalf("expected second transient probe delay to double to 4m, got paused=%v delay=%v", paused2, delay2)
	}
}

// hungToolDriver opens one tool call on its first turn and then blocks without further events.
type hungToolDriver struct{ turns atomic.Int32 }

func (h *hungToolDriver) RunTurn(ctx context.Context, in driver.TurnInput) (driver.TurnResult, error) {
	if h.turns.Add(1) > 1 {
		return driver.TurnResult{}, nil
	}
	in.OnActivity(driver.Activity{ToolCallID: "t1", Tool: "bash", Input: "find ~ -name x"})
	<-ctx.Done()
	return driver.TurnResult{}, ctx.Err()
}
func (h *hungToolDriver) ResetSession() error { return nil }
func (h *hungToolDriver) Close() error        { return nil }

func TestHungToolIsCancelledWithoutQueuedWork(t *testing.T) {
	drv := &hungToolDriver{}
	srv := pendingInbox(t, drv.turns.Load, 1)
	d := NewDaemon(Config{ServerURL: srv.URL, DataDir: t.TempDir(),
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) { return drv, nil }}, nil)
	d.activity = activityPolicy{minInterval: time.Millisecond, stallAfter: time.Hour, cancelIdle: time.Hour, cancelIdleOpenTool: time.Hour, hungTool: 60 * time.Millisecond, checkEvery: 10 * time.Millisecond}
	d.breaker = breakerPolicy{threshold: 3, firstProbe: time.Hour, maxProbe: time.Hour, firstRetry: time.Hour, maxRetry: time.Hour}
	ch := make(chan protocol.Envelope, 64)
	d.wsSendCh = ch
	d.serverCaps = []string{protocol.CapAgentActivity}
	defer d.Stop()
	d.provisionAgent(builtinSpec("m1"))

	d.scheduleWake(context.Background(), "agent-1", "c1", "mention")
	deadline := time.After(3 * time.Second)
	for {
		select {
		case env := <-ch:
			if st := env.AgentState; st != nil && st.ErrorCode == domain.AgentErrToolHung {
				if !strings.Contains(st.ErrorDetail, "bash") || !strings.Contains(st.ErrorDetail, "find ~") {
					t.Fatalf("detail = %q", st.ErrorDetail)
				}
				return
			}
		case <-deadline:
			t.Fatal("expected a tool_hung error report")
		}
	}
}

func TestQuotaResetIn(t *testing.T) {
	cases := map[string]time.Duration{
		"ryn[auth_or_upstream/agy/session/prompt]: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h35m56s.": 2*time.Hour + 35*time.Minute + 56*time.Second,
		"quota reached, resets in 45m":  45 * time.Minute,
		"weekly limit: resets in 3d4h":  3*24*time.Hour + 4*time.Hour,
		"limit hit. Resets in 30s":      30 * time.Second,
		"weekly limit resets in 30d":    maxQuotaResetWait,
		"Connection error.: ECONNRESET": 0,
		"resets in soon":                0,
	}
	for msg, want := range cases {
		if got := quotaResetIn(msg); got != want {
			t.Errorf("quotaResetIn(%q) = %v, want %v", msg, got, want)
		}
	}
}

func TestQuotaExhaustedPausesUntilReset(t *testing.T) {
	d := NewDaemon(Config{DataDir: t.TempDir()}, nil)
	d.breaker = breakerPolicy{threshold: 3, firstProbe: 10 * time.Minute, maxProbe: 2 * time.Hour, firstRetry: 10 * time.Second, maxRetry: time.Minute}
	defer d.Stop()
	ag := d.provisionAgent(builtinSpec("m1"))
	ctx := context.Background()

	if _, ok := d.pauseUntilQuotaReset(ctx, ag, errors.New("read ECONNRESET")); ok {
		t.Fatal("errors without a reset hint should fall through to the normal breaker")
	}
	delay, ok := d.pauseUntilQuotaReset(ctx, ag, errors.New("Individual quota reached. Resets in 2h35m56s."))
	if !ok || delay != 2*time.Hour+35*time.Minute+56*time.Second+quotaResetGrace {
		t.Fatalf("expected pause until reset + grace, got ok=%v delay=%v", ok, delay)
	}
	ag.mu.Lock()
	paused, armed, streak := ag.paused, ag.probeTimer != nil, ag.failStreak
	ag.mu.Unlock()
	if !paused || !armed || streak != 1 {
		t.Fatalf("expected paused agent with armed probe, got paused=%v armed=%v failStreak=%d", paused, armed, streak)
	}
}
