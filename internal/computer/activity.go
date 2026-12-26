package computer

import (
	"fmt"
	"sync"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
)

type activityPolicy struct {
	// minInterval coalesces tool-change reports; stall reports bypass it.
	minInterval time.Duration
	// stallAfter is how long an open tool call may go without any runtime event before it is
	// reported as stalled. Stall detection only observes; it never cancels the turn.
	stallAfter time.Duration
	// cancelIdle / cancelIdleOpenTool bound how long a turn may stay silent (no runtime event)
	// once new work is waiting for the Agent; there is no wall-clock cap on an active turn.
	cancelIdle         time.Duration
	cancelIdleOpenTool time.Duration
	// hungTool cancels the turn even with nothing queued once an open tool call has gone this
	// long without any runtime event (e.g. a command blocked on a macOS privacy prompt).
	hungTool   time.Duration
	checkEvery time.Duration
}

var defaultActivityPolicy = activityPolicy{
	minInterval:        5 * time.Second,
	stallAfter:         5 * time.Minute,
	cancelIdle:         10 * time.Minute,
	cancelIdleOpenTool: 45 * time.Minute,
	hungTool:           60 * time.Minute,
	checkEvery:         30 * time.Second,
}

type openCall struct {
	tool    string
	started time.Time
}

// turnActivity tracks one turn's open tool calls and reports the newest running tool, or a
// stall warning once per quiet span, through report.
type turnActivity struct {
	policy activityPolicy
	report func(*domain.AgentActivity)
	// pending reports whether new work is queued; cancel ends the turn with a cause
	// (errTurnStalled or a *hungToolError). Both may be nil.
	hasPending func() bool
	cancel     func(cause error)

	mu        sync.Mutex
	open      map[string]openCall
	steps     []domain.AgentActivityStep
	lastEvent time.Time
	stalled   bool
	sent      *domain.AgentActivity
	sentAt    time.Time
	pending   *time.Timer
	stop      chan struct{}
	stopOnce  sync.Once
}

func newTurnActivity(policy activityPolicy, report func(*domain.AgentActivity)) *turnActivity {
	return newWatchedTurnActivity(policy, report, nil, nil)
}

// newWatchedTurnActivity also cancels the turn via cancel when it has been silent past the
// policy's idle bound while hasPending reports queued work, or when an open tool call has been
// silent past policy.hungTool regardless of queued work.
func newWatchedTurnActivity(policy activityPolicy, report func(*domain.AgentActivity), hasPending func() bool, cancel func(cause error)) *turnActivity {
	t := &turnActivity{policy: policy, report: report, hasPending: hasPending, cancel: cancel, open: make(map[string]openCall), lastEvent: time.Now(), stop: make(chan struct{})}
	go t.watch()
	return t
}

// idleBoundLocked is the silence after which a turn with queued work is cancelled.
func (t *turnActivity) idleBoundLocked() time.Duration {
	if len(t.open) > 0 {
		return t.policy.cancelIdleOpenTool
	}
	return t.policy.cancelIdle
}

// observeTurnActivity records a model the runtime reports mid-turn on ag, so the activity
// report that follows carries it instead of waiting for the turn to end.
func observeTurnActivity(ag *hostedAgent, t *turnActivity) func(driver.Activity) {
	return func(a driver.Activity) {
		if a.Model != "" {
			ag.mu.Lock()
			ag.runtimeModel = a.Model
			ag.mu.Unlock()
		}
		t.Observe(a)
	}
}

func (t *turnActivity) Observe(a driver.Activity) {
	t.mu.Lock()
	defer t.mu.Unlock()
	select {
	case <-t.stop:
		return // The turn ended; its final state report must not be overtaken.
	default:
	}
	now := time.Now()
	t.lastEvent = now
	t.stalled = false
	if a.ToolCallID != "" {
		if a.Done {
			started := now
			if oc, ok := t.open[a.ToolCallID]; ok {
				started = oc.started
				delete(t.open, a.ToolCallID)
			}
			durMs := a.DurationMs
			if durMs <= 0 {
				durMs = max(0, time.Since(started).Milliseconds())
			}
			status := "done"
			if a.Error != "" {
				status = "error"
			}
			t.upsertStepLocked(a.ToolCallID, a.Tool, a.Input, a.Output, a.Error, status, now, durMs)
		} else {
			if _, ok := t.open[a.ToolCallID]; !ok {
				t.open[a.ToolCallID] = openCall{tool: a.Tool, started: now}
			}
			t.upsertStepLocked(a.ToolCallID, a.Tool, a.Input, a.Output, "", "running", now, 0)
		}
	}
	if a.Model != "" {
		// The state report carries the model, so send it now even if the activity is unchanged.
		t.sendLocked(t.currentLocked())
		return
	}
	t.scheduleLocked(t.currentLocked(), false)
}

const maxTurnSteps = 24
const maxStepOutputRunes = 2048

func (t *turnActivity) upsertStepLocked(id, tool, input, output, errText, status string, now time.Time, durMs int64) {
	for i := len(t.steps) - 1; i >= 0; i-- {
		if t.steps[i].ID == id {
			if tool != "" && t.steps[i].Tool == "" {
				t.steps[i].Tool = tool
			}
			if input != "" && t.steps[i].Input == "" {
				t.steps[i].Input = input
			}
			if output != "" {
				combined := t.steps[i].Output + output
				runes := []rune(combined)
				if len(runes) > maxStepOutputRunes {
					combined = string(runes[len(runes)-maxStepOutputRunes:])
				}
				t.steps[i].Output = combined
			}
			if errText != "" {
				t.steps[i].Error = errText
			}
			t.steps[i].Status = status
			if durMs > 0 {
				t.steps[i].DurationMs = durMs
			}
			return
		}
	}
	if tool == "" {
		return
	}
	t.steps = append(t.steps, domain.AgentActivityStep{
		ID:         id,
		Tool:       tool,
		Input:      input,
		Output:     output,
		Error:      errText,
		Status:     status,
		StartedAt:  now.UTC().Format(time.RFC3339),
		DurationMs: durMs,
	})
	if len(t.steps) > maxTurnSteps {
		t.steps = append([]domain.AgentActivityStep(nil), t.steps[len(t.steps)-maxTurnSteps:]...)
	}
}

func (t *turnActivity) cloneStepsLocked() []domain.AgentActivityStep {
	if len(t.steps) == 0 {
		return nil
	}
	return append([]domain.AgentActivityStep(nil), t.steps...)
}

// currentLocked names the most recently started open tool call and the turn's recent steps.
func (t *turnActivity) currentLocked() *domain.AgentActivity {
	var newest openCall
	for _, c := range t.open {
		if c.started.After(newest.started) {
			newest = c
		}
	}
	steps := t.cloneStepsLocked()
	if newest.tool == "" && len(steps) == 0 {
		return nil
	}
	return &domain.AgentActivity{Tool: newest.tool, Steps: steps}
}

func (t *turnActivity) scheduleLocked(next *domain.AgentActivity, urgent bool) {
	if sameActivity(next, t.sent) {
		if t.pending != nil {
			t.pending.Stop()
			t.pending = nil
		}
		return
	}
	wait := t.policy.minInterval - time.Since(t.sentAt)
	if urgent || wait <= 0 {
		t.sendLocked(next)
		return
	}
	if t.pending == nil {
		t.pending = time.AfterFunc(wait, func() {
			t.mu.Lock()
			defer t.mu.Unlock()
			t.pending = nil
			select {
			case <-t.stop:
				return
			default:
			}
			if cur := t.latestLocked(); !sameActivity(cur, t.sent) {
				t.sendLocked(cur)
			}
		})
	}
}

func (t *turnActivity) latestLocked() *domain.AgentActivity {
	if t.stalled {
		return t.stallLocked()
	}
	return t.currentLocked()
}

func (t *turnActivity) stallLocked() *domain.AgentActivity {
	var oldest openCall
	for _, c := range t.open {
		if oldest.tool == "" || c.started.Before(oldest.started) {
			oldest = c
		}
	}
	return &domain.AgentActivity{Tool: oldest.tool, StalledSeconds: max(1, int64(time.Since(t.lastEvent)/time.Second)), Steps: t.cloneStepsLocked()}
}

const maxHungInputRunes = 160

// hungToolError is the cancel cause when an open tool call stayed silent past policy.hungTool.
type hungToolError struct {
	tool  string
	input string
	idle  time.Duration
}

func (e *hungToolError) Error() string {
	msg := fmt.Sprintf("tool %s produced no output for %s and was cancelled", e.tool, e.idle.Round(time.Minute))
	if e.input != "" {
		msg += ": " + e.input
	}
	return msg
}

// hungLocked describes the oldest open tool call, with its input when known.
func (t *turnActivity) hungLocked(idle time.Duration) *hungToolError {
	var oldestID string
	var oldest openCall
	for id, c := range t.open {
		if oldestID == "" || c.started.Before(oldest.started) {
			oldestID, oldest = id, c
		}
	}
	e := &hungToolError{tool: oldest.tool, idle: idle}
	if e.tool == "" {
		e.tool = "call"
	}
	for i := len(t.steps) - 1; i >= 0; i-- {
		if t.steps[i].ID == oldestID {
			e.input = t.steps[i].Input
			if r := []rune(e.input); len(r) > maxHungInputRunes {
				e.input = string(r[:maxHungInputRunes-1]) + "…"
			}
			break
		}
	}
	return e
}

func (t *turnActivity) sendLocked(a *domain.AgentActivity) {
	t.sent, t.sentAt = a, time.Now()
	t.report(a)
}

func (t *turnActivity) watch() {
	tick := time.NewTicker(t.policy.checkEvery)
	defer tick.Stop()
	for {
		select {
		case <-t.stop:
			return
		case <-tick.C:
			t.mu.Lock()
			if !t.stalled && len(t.open) > 0 && time.Since(t.lastEvent) >= t.policy.stallAfter {
				t.stalled = true
				t.scheduleLocked(t.stallLocked(), true)
			}
			idle, bound := time.Since(t.lastEvent), t.idleBoundLocked()
			var hung *hungToolError
			if t.policy.hungTool > 0 && len(t.open) > 0 && idle >= t.policy.hungTool {
				hung = t.hungLocked(idle)
			}
			t.mu.Unlock()
			if t.cancel != nil && hung != nil {
				t.cancel(hung)
				return
			}
			// hasPending takes the Agent lock, so it is called without holding t.mu.
			if t.cancel != nil && bound > 0 && idle >= bound && t.hasPending != nil && t.hasPending() {
				t.cancel(errTurnStalled)
				return
			}
		}
	}
}

func (t *turnActivity) Close() {
	t.stopOnce.Do(func() {
		close(t.stop)
		t.mu.Lock()
		if t.pending != nil {
			t.pending.Stop()
		}
		t.mu.Unlock()
	})
}

func sameActivity(a, b *domain.AgentActivity) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.Tool != b.Tool || (a.StalledSeconds > 0) != (b.StalledSeconds > 0) || len(a.Steps) != len(b.Steps) {
		return false
	}
	for i := range a.Steps {
		if a.Steps[i].ID != b.Steps[i].ID ||
			a.Steps[i].Status != b.Steps[i].Status ||
			a.Steps[i].Error != b.Steps[i].Error ||
			len(a.Steps[i].Output) != len(b.Steps[i].Output) {
			return false
		}
	}
	return true
}
