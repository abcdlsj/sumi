package computer

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
)

type activityLog struct {
	mu   sync.Mutex
	sent []*domain.AgentActivity
}

func (l *activityLog) add(a *domain.AgentActivity) {
	l.mu.Lock()
	l.sent = append(l.sent, a)
	l.mu.Unlock()
}
func (l *activityLog) snapshot() []*domain.AgentActivity {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]*domain.AgentActivity(nil), l.sent...)
}

func TestTurnActivityReportsToolsAndStallOnce(t *testing.T) {
	log := &activityLog{}
	ta := newTurnActivity(activityPolicy{minInterval: 0, stallAfter: 80 * time.Millisecond, checkEvery: 10 * time.Millisecond}, log.add)
	defer ta.Close()

	ta.Observe(driver.Activity{ToolCallID: "t1", Tool: "execute"})
	ta.Observe(driver.Activity{}) // Generic progress keeps the same tool: no new report.
	if got := log.snapshot(); len(got) != 1 || got[0].Tool != "execute" || got[0].StalledSeconds != 0 {
		t.Fatalf("tool start report: %+v", got)
	}

	waitFor(t, func() bool { return len(log.snapshot()) == 2 })
	time.Sleep(100 * time.Millisecond)
	got := log.snapshot()
	if len(got) != 2 || got[1].Tool != "execute" || got[1].StalledSeconds < 1 {
		t.Fatalf("a quiet open call must be reported stalled exactly once: %+v", got)
	}
	ta.mu.Lock()
	stalled := ta.stalled
	ta.mu.Unlock()
	if !stalled {
		t.Fatalf("tracker must be in stalled state")
	}

	// Any runtime event clears the stall; finishing the tool clears the active tool while retaining turn steps.
	ta.Observe(driver.Activity{ToolCallID: "t1", Tool: "execute", Done: true})
	got = log.snapshot()
	if last := got[len(got)-1]; last == nil || last.Tool != "" || last.StalledSeconds != 0 || len(last.Steps) != 1 || last.Steps[0].Status != "done" {
		t.Fatalf("finished tool must clear active tool and record completed step, got %+v", last)
	}

	ta.Close()
	before := len(log.snapshot())
	ta.Observe(driver.Activity{ToolCallID: "t2", Tool: "read"})
	if len(log.snapshot()) != before {
		t.Fatalf("observations after the turn ended must be dropped")
	}
}

func TestTurnActivityCoalescesToolChanges(t *testing.T) {
	log := &activityLog{}
	ta := newTurnActivity(activityPolicy{minInterval: 100 * time.Millisecond, stallAfter: time.Hour, checkEvery: time.Hour}, log.add)
	defer ta.Close()
	ta.Observe(driver.Activity{ToolCallID: "a", Tool: "read"})
	ta.Observe(driver.Activity{ToolCallID: "a", Tool: "read", Done: true})
	ta.Observe(driver.Activity{ToolCallID: "b", Tool: "edit"})
	ta.Observe(driver.Activity{ToolCallID: "b", Tool: "edit", Done: true})
	ta.Observe(driver.Activity{ToolCallID: "c", Tool: "execute"})
	waitFor(t, func() bool { return len(log.snapshot()) == 2 })
	time.Sleep(150 * time.Millisecond)
	got := log.snapshot()
	if len(got) != 2 || got[0].Tool != "read" || got[1].Tool != "execute" {
		t.Fatalf("bursts must coalesce to the latest tool: %+v", got)
	}
}

func TestSanitizeActivityNormalizesAndBoundsTool(t *testing.T) {
	a := domain.SanitizeActivity(&domain.AgentActivity{Tool: "  node\t-e  \"const http = require('http')\"\n"})
	if a == nil || a.Tool != `node -e "const http = require('http')"` {
		t.Fatalf("expected readable tool with spaces preserved, got %+v", a)
	}
	ctrl := domain.SanitizeActivity(&domain.AgentActivity{Tool: "execute\x00\x07  test"})
	if ctrl == nil || ctrl.Tool != "execute test" {
		t.Fatalf("expected control chars dropped, got %+v", ctrl)
	}
	long := domain.SanitizeActivity(&domain.AgentActivity{Tool: "node -e 'const http = require(\"http\"); const fs = require(\"fs\"); console.log(123)'"})
	if long == nil || len([]rune(long.Tool)) > 64 || long.Tool[len(long.Tool)-len("…"):] != "…" {
		t.Fatalf("expected long tool bounded with ellipsis, got %+v", long)
	}
	if domain.SanitizeActivity(&domain.AgentActivity{Tool: "  \t\n\x00 "}) != nil {
		t.Fatalf("empty activity must be nil")
	}
}

func TestTurnActivityRecordsStepsAndSanitizesOutput(t *testing.T) {
	log := &activityLog{}
	ta := newTurnActivity(activityPolicy{minInterval: 0, stallAfter: time.Hour, checkEvery: time.Hour}, log.add)
	defer ta.Close()

	ta.Observe(driver.Activity{ToolCallID: "c1", Tool: "bash", Input: "lane-cli renew 14835"})
	ta.Observe(driver.Activity{ToolCallID: "c1", Tool: "bash", Output: "Pushing card...\n"})
	ta.Observe(driver.Activity{ToolCallID: "c1", Tool: "bash", Output: "Waiting...\n"})
	ta.Observe(driver.Activity{ToolCallID: "c1", Tool: "bash", Error: "exit 1", DurationMs: 420, Done: true})

	got := log.snapshot()
	last := got[len(got)-1]
	if last == nil || len(last.Steps) != 1 {
		t.Fatalf("expected 1 recorded step, got %+v", last)
	}
	step := last.Steps[0]
	if step.Tool != "bash" || step.Input != "lane-cli renew 14835" || step.Status != "error" || step.Error != "exit 1" || step.DurationMs != 420 {
		t.Fatalf("unexpected step fields: %+v", step)
	}
	if step.Output != "Pushing card...\nWaiting...\n" {
		t.Fatalf("unexpected step output: %q", step.Output)
	}

	sanitized := domain.SanitizeActivity(last)
	if sanitized == nil || len(sanitized.Steps) != 1 || sanitized.Steps[0].Output != "Pushing card...\nWaiting..." {
		t.Fatalf("unexpected sanitized activity: %+v", sanitized)
	}
}

func TestTurnActivityCancelsHungToolWithoutQueuedWork(t *testing.T) {
	causes := make(chan error, 1)
	policy := activityPolicy{minInterval: 0, stallAfter: time.Hour, cancelIdle: time.Hour, cancelIdleOpenTool: time.Hour, hungTool: 60 * time.Millisecond, checkEvery: 10 * time.Millisecond}
	ta := newWatchedTurnActivity(policy, func(*domain.AgentActivity) {}, func() bool { return false }, func(cause error) { causes <- cause })
	defer ta.Close()

	// Silent with no open call: never cancelled, even past the hung bound.
	time.Sleep(100 * time.Millisecond)
	select {
	case c := <-causes:
		t.Fatalf("silent turn without an open tool must not be cancelled: %v", c)
	default:
	}

	ta.Observe(driver.Activity{ToolCallID: "t1", Tool: "bash", Input: "find /Users/me -name homebrew-tap"})
	select {
	case c := <-causes:
		var hung *hungToolError
		if !errors.As(c, &hung) || hung.tool != "bash" || !strings.Contains(c.Error(), "find /Users/me") {
			t.Fatalf("cause = %v", c)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("open tool silent past hungTool must cancel the turn")
	}
}

func TestObserveTurnActivityRecordsModelAndReportsAtOnce(t *testing.T) {
	log := &activityLog{}
	ta := newTurnActivity(activityPolicy{minInterval: time.Hour, stallAfter: time.Hour, checkEvery: time.Hour}, log.add)
	defer ta.Close()
	ag := &hostedAgent{}
	observe := observeTurnActivity(ag, ta)

	observe(driver.Activity{ToolCallID: "t1", Tool: "execute"})
	observe(driver.Activity{Model: "gpt-6.3-astra"})
	ag.mu.Lock()
	got := ag.runtimeModel
	ag.mu.Unlock()
	if got != "gpt-6.3-astra" {
		t.Fatalf("runtime model = %q", got)
	}
	if sent := log.snapshot(); len(sent) != 2 || sent[1] == nil || sent[1].Tool != "execute" {
		t.Fatalf("model change must report immediately despite the coalescing window: %+v", sent)
	}
}
