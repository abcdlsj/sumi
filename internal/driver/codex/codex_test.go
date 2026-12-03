package codex

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
)

// TestFakeCodexAppServer acts as a fake `codex app-server --stdio` child when invoked with
// FAKE_CODEX_MODE set.
func TestFakeCodexAppServer(t *testing.T) {
	mode := os.Getenv("FAKE_CODEX_MODE")
	if mode == "" {
		return
	}
	logPath := os.Getenv("FAKE_CODEX_LOG")
	logEvent := func(s string) {
		if logPath == "" {
			return
		}
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		defer f.Close()
		_, _ = fmt.Fprintln(f, s)
	}

	writeJSON := func(v any) {
		raw, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(raw, '\n'))
	}

	// Verify argv ends with "app-server --stdio".
	n := len(os.Args)
	if n < 2 || os.Args[n-2] != "app-server" || os.Args[n-1] != "--stdio" {
		_, _ = fmt.Fprintf(os.Stderr, "unexpected argv: %v\n", os.Args)
		os.Exit(2)
	}

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)

	var (
		threadSeq int
		turnSeq   int
		mu        sync.Mutex
		curThread string
		turnDone  chan struct{}
	)

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}
		// Ignore client responses to server-originated requests.
		if req.Method == "" {
			logEvent("client_response:" + line)
			continue
		}
		logEvent(req.Method + ":" + string(req.Params))

		switch req.Method {
		case "initialize":
			writeJSON(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"userAgent": "sumi/test",
				},
			})
		case "initialized":
			// notification, no response
		case "thread/start":
			threadSeq++
			tid := fmt.Sprintf("thr_%d", threadSeq)
			mu.Lock()
			curThread = tid
			mu.Unlock()
			writeJSON(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"thread": map[string]any{"id": tid},
				},
			})
		case "thread/resume":
			if mode == "resume_fail" {
				writeJSON(map[string]any{
					"id": req.ID,
					"error": map[string]any{
						"code":    -32000,
						"message": "thread not found",
					},
				})
				continue
			}
			var p struct {
				ThreadID string `json:"threadId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			mu.Lock()
			curThread = p.ThreadID
			mu.Unlock()
			writeJSON(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"thread": map[string]any{"id": p.ThreadID},
				},
			})
		case "turn/start":
			turnSeq++
			tuid := fmt.Sprintf("turn_%d", turnSeq)
			mu.Lock()
			tid := curThread
			doneCh := make(chan struct{})
			turnDone = doneCh
			mu.Unlock()

			writeJSON(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"turn": map[string]any{"id": tuid, "status": "inProgress"},
				},
			})

			switch mode {
			case "normal", "resume_fail":
				writeJSON(map[string]any{
					"method": "item/started",
					"params": map[string]any{
						"threadId": tid,
						"turnId":   tuid,
						"item":     map[string]any{"id": "it_1", "type": "commandExecution"},
					},
				})
				writeJSON(map[string]any{
					"method": "item/completed",
					"params": map[string]any{
						"threadId": tid,
						"turnId":   tuid,
						"item":     map[string]any{"id": "it_1", "type": "commandExecution"},
					},
				})
				writeJSON(map[string]any{
					"method": "thread/tokenUsage/updated",
					"params": map[string]any{
						"threadId": tid,
						"turnId":   tuid,
						"tokenUsage": map[string]any{
							"modelContextWindow": 200000,
							"last": map[string]any{
								"inputTokens":  1200,
								"outputTokens": 300,
								"totalTokens":  1500,
							},
						},
					},
				})
				writeJSON(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{
						"threadId": tid,
						"turn":     map[string]any{"id": tuid, "status": "completed"},
					},
				})
			case "high_tokens":
				writeJSON(map[string]any{
					"method": "thread/tokenUsage/updated",
					"params": map[string]any{
						"threadId": tid,
						"turnId":   tuid,
						"tokenUsage": map[string]any{
							"modelContextWindow": 100000,
							"last": map[string]any{
								"inputTokens":  90000,
								"outputTokens": 1000,
								"totalTokens":  91000,
							},
						},
					},
				})
				writeJSON(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{
						"threadId": tid,
						"turn":     map[string]any{"id": tuid, "status": "completed"},
					},
				})
			case "steer_wait":
				// Signal readiness via an item/started, then wait for turn/steer or turn/interrupt.
				writeJSON(map[string]any{
					"method": "item/started",
					"params": map[string]any{
						"threadId": tid,
						"turnId":   tuid,
						"item":     map[string]any{"id": "it_wait", "type": "commandExecution"},
					},
				})
			case "budget_exceed":
				for i := 1; i <= 4; i++ {
					writeJSON(map[string]any{
						"method": "item/started",
						"params": map[string]any{
							"threadId": tid,
							"turnId":   tuid,
							"item":     map[string]any{"id": fmt.Sprintf("it_%d", i), "type": "commandExecution"},
						},
					})
				}
			case "server_request":
				// Send a server-originated request to verify client replies instead of deadlocking.
				writeJSON(map[string]any{
					"id":     "srv_req_1",
					"method": "item/commandExecution/requestApproval",
					"params": map[string]any{"threadId": tid, "turnId": tuid},
				})
				writeJSON(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{
						"threadId": tid,
						"turn":     map[string]any{"id": tuid, "status": "completed"},
					},
				})
			case "turn_error":
				writeJSON(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{
						"threadId": tid,
						"turn": map[string]any{
							"id":     tuid,
							"status": "failed",
							"error":  map[string]any{"message": "upstream 500"},
						},
					},
				})
			}
			_ = doneCh

		case "turn/steer":
			var p struct {
				ThreadID       string `json:"threadId"`
				ExpectedTurnID string `json:"expectedTurnId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			writeJSON(map[string]any{
				"id":     req.ID,
				"result": map[string]any{"turnId": p.ExpectedTurnID},
			})
			writeJSON(map[string]any{
				"method": "turn/completed",
				"params": map[string]any{
					"threadId": p.ThreadID,
					"turn":     map[string]any{"id": p.ExpectedTurnID, "status": "completed"},
				},
			})

		case "turn/interrupt":
			var p struct {
				ThreadID string `json:"threadId"`
				TurnID   string `json:"turnId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			writeJSON(map[string]any{
				"id":     req.ID,
				"result": map[string]any{},
			})
			writeJSON(map[string]any{
				"method": "turn/completed",
				"params": map[string]any{
					"threadId": p.ThreadID,
					"turn":     map[string]any{"id": p.TurnID, "status": "interrupted"},
				},
			})
			mu.Lock()
			if turnDone != nil {
				select {
				case <-turnDone:
				default:
					close(turnDone)
				}
			}
			mu.Unlock()
		}
	}
	os.Exit(0)
}

func fakeConfig(t *testing.T, mode string) (Config, string, []string) {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "rpc.log")
	cfg := Config{
		Binary:      os.Args[0],
		PrefixArgs:  []string{"-test.run=^TestFakeCodexAppServer$", "--"},
		SessionFile: filepath.Join(dir, "codex-session.json"),
		Fingerprint: "provider=codex;cmd=fake",
	}
	env := append(os.Environ(),
		"FAKE_CODEX_MODE="+mode,
		"FAKE_CODEX_LOG="+logPath,
	)
	return cfg, logPath, env
}

func TestResolvedCommand(t *testing.T) {
	got := (Config{}).ResolvedCommand()
	want := []string{"codex", "app-server", "--stdio"}
	if !slices.Equal(got, want) {
		t.Fatalf("default argv=%v, want %v", got, want)
	}
	got = (Config{Binary: "ak", PrefixArgs: []string{"bili-codex"}}).ResolvedCommand()
	want = []string{"ak", "bili-codex", "app-server", "--stdio"}
	if !slices.Equal(got, want) {
		t.Fatalf("wrapper argv=%v, want %v", got, want)
	}
}

func TestRunTurnLifecycleAndResume(t *testing.T) {
	cfg, logPath, env := fakeConfig(t, "normal")
	workDir := t.TempDir()
	d := New(cfg)
	defer d.Close()

	var acts []driver.Activity
	res, err := d.RunTurn(context.Background(), driver.TurnInput{
		SystemPrompt:   "You are Ink.",
		StartupContext: "MEMORY_EXCERPT",
		UserPrompt:     "Hello turn 1",
		WorkDir:        workDir,
		Env:            env,
		OnActivity:     func(a driver.Activity) { acts = append(acts, a) },
	})
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	if res.ToolCalls != 1 || res.InputTokens != 1200 || res.OutputTokens != 300 {
		t.Fatalf("unexpected TurnResult: %+v", res)
	}
	if len(acts) != 2 || acts[0].Tool != "bash" || acts[0].Done || !acts[1].Done {
		t.Fatalf("unexpected activities: %+v", acts)
	}

	// Second turn reuses live thread without StartupContext.
	if _, err := d.RunTurn(context.Background(), driver.TurnInput{
		SystemPrompt:   "You are Ink.",
		StartupContext: "MEMORY_EXCERPT",
		UserPrompt:     "Hello turn 2",
		WorkDir:        workDir,
		Env:            env,
	}); err != nil {
		t.Fatalf("turn 2: %v", err)
	}

	// Restart driver and verify thread/resume is called.
	if err := d.GracefulClose(2); err != nil {
		t.Fatalf("graceful close: %v", err)
	}
	d2 := New(cfg)
	defer d2.Close()
	if _, err := d2.RunTurn(context.Background(), driver.TurnInput{
		SystemPrompt:   "You are Ink.",
		StartupContext: "MEMORY_EXCERPT",
		UserPrompt:     "Hello turn 3",
		WorkDir:        workDir,
		Env:            env,
	}); err != nil {
		t.Fatalf("turn 3 (resumed): %v", err)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	logStr := string(raw)
	if !strings.Contains(logStr, "thread/start:") || !strings.Contains(logStr, `"developerInstructions":"You are Ink."`) {
		t.Fatalf("expected thread/start with developerInstructions, got:\n%s", logStr)
	}
	if !strings.Contains(logStr, "thread/resume:") {
		t.Fatalf("expected thread/resume on restart, got:\n%s", logStr)
	}
	if strings.Count(logStr, "MEMORY_EXCERPT") != 1 {
		t.Fatalf("StartupContext must only be sent on fresh first turn, got count=%d", strings.Count(logStr, "MEMORY_EXCERPT"))
	}
}

func TestResumeFallbackToFreshThread(t *testing.T) {
	cfg, logPath, env := fakeConfig(t, "resume_fail")
	workDir := t.TempDir()

	// Seed a stale session file.
	d := New(cfg)
	d.threadID = "thr_stale"
	if err := d.saveSession(cfg.ResolvedCommand()); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	d.threadID = ""
	defer d.Close()

	if _, err := d.RunTurn(context.Background(), driver.TurnInput{
		SystemPrompt:   "sys",
		StartupContext: "MEM",
		UserPrompt:     "hi",
		WorkDir:        workDir,
		Env:            env,
	}); err != nil {
		t.Fatalf("expected fallback to thread/start, got: %v", err)
	}
	raw, _ := os.ReadFile(logPath)
	if !strings.Contains(string(raw), "thread/resume:") || !strings.Contains(string(raw), "thread/start:") {
		t.Fatalf("expected thread/resume followed by thread/start, got:\n%s", string(raw))
	}
}

func TestSteerInFlightTurn(t *testing.T) {
	cfg, logPath, env := fakeConfig(t, "steer_wait")
	workDir := t.TempDir()
	d := New(cfg)
	defer d.Close()

	// Steer while idle returns ErrTurnNotActive.
	if err := d.Steer(context.Background(), "too early"); !errors.Is(err, driver.ErrTurnNotActive) {
		t.Fatalf("idle steer err=%v, want ErrTurnNotActive", err)
	}

	started := make(chan struct{}, 1)
	errCh := make(chan error, 1)
	go func() {
		_, err := d.RunTurn(context.Background(), driver.TurnInput{
			UserPrompt: "long task",
			WorkDir:    workDir,
			Env:        env,
			OnActivity: func(a driver.Activity) {
				select {
				case started <- struct{}{}:
				default:
				}
			},
		})
		errCh <- err
	}()

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for turn to start")
	}

	if err := d.Steer(context.Background(), "new inbox notice"); err != nil {
		t.Fatalf("steer active turn: %v", err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("turn after steer: %v", err)
	}
	raw, _ := os.ReadFile(logPath)
	if !strings.Contains(string(raw), "turn/steer:") || !strings.Contains(string(raw), "new inbox notice") {
		t.Fatalf("expected turn/steer in log, got:\n%s", string(raw))
	}
}

func TestToolBudgetExceededInterruptsTurn(t *testing.T) {
	cfg, logPath, env := fakeConfig(t, "budget_exceed")
	cfg.MaxTurnToolCalls = 2
	workDir := t.TempDir()
	d := New(cfg)
	defer d.Close()

	_, err := d.RunTurn(context.Background(), driver.TurnInput{
		UserPrompt: "loop",
		WorkDir:    workDir,
		Env:        env,
	})
	var fail *driver.Failure
	if !errors.As(err, &fail) || fail.Code != domain.AgentErrTurnBudgetExceeded {
		t.Fatalf("want turn_budget_exceeded, got %v", err)
	}
	raw, _ := os.ReadFile(logPath)
	if !strings.Contains(string(raw), "turn/interrupt:") {
		t.Fatalf("expected turn/interrupt in log, got:\n%s", string(raw))
	}
}

func TestHotHardRecycleAndColdRecycle(t *testing.T) {
	cfg, _, env := fakeConfig(t, "high_tokens")
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	cfg.Now = func() time.Time { return now }
	workDir := t.TempDir()
	d := New(cfg)
	defer d.Close()

	// 91,000 >= 85% of 100,000 (85,000) -> hot hard recycle forgets session and stops process.
	if _, err := d.RunTurn(context.Background(), driver.TurnInput{
		UserPrompt: "big turn",
		WorkDir:    workDir,
		Env:        env,
	}); err != nil {
		t.Fatalf("big turn: %v", err)
	}
	if _, err := os.Stat(cfg.SessionFile); !os.IsNotExist(err) {
		t.Fatalf("expected session file removed after hard recycle, err=%v", err)
	}
	if d.threadID != "" {
		t.Fatalf("expected threadID cleared after hard recycle, got %q", d.threadID)
	}
}

func TestServerRequestDoesNotDeadlock(t *testing.T) {
	cfg, logPath, env := fakeConfig(t, "server_request")
	workDir := t.TempDir()
	d := New(cfg)
	defer d.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := d.RunTurn(ctx, driver.TurnInput{
		UserPrompt: "trigger approval",
		WorkDir:    workDir,
		Env:        env,
	}); err != nil {
		t.Fatalf("turn with server request: %v", err)
	}
	raw, _ := os.ReadFile(logPath)
	if !strings.Contains(string(raw), "client_response:") {
		t.Fatalf("expected client error response to server request, got:\n%s", string(raw))
	}
}

func TestTurnErrorAndMissingBinary(t *testing.T) {
	cfg, _, env := fakeConfig(t, "turn_error")
	d := New(cfg)
	defer d.Close()

	_, err := d.RunTurn(context.Background(), driver.TurnInput{
		UserPrompt: "fail",
		WorkDir:    t.TempDir(),
		Env:        env,
	})
	var fail *driver.Failure
	if !errors.As(err, &fail) || fail.Code != domain.AgentErrTurnFailed || !strings.Contains(fail.Error(), "upstream 500") {
		t.Fatalf("want turn_failed with upstream 500, got %v", err)
	}

	bad := New(Config{Binary: "/nonexistent/codex-bin"})
	defer bad.Close()
	_, err = bad.RunTurn(context.Background(), driver.TurnInput{
		UserPrompt: "hi",
		WorkDir:    t.TempDir(),
	})
	if !errors.As(err, &fail) || fail.Code != domain.AgentErrDriverStartFailed {
		t.Fatalf("want driver_start_failed, got %v", err)
	}
}
