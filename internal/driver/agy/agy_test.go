package agy

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
)

// TestFakeAgy is re-executed as a fake `agy acp` stdio JSON-RPC server by unit tests.
func TestFakeAgy(t *testing.T) {
	mode := os.Getenv("SUMI_FAKE_AGY")
	if mode == "" {
		t.Skip("helper process")
	}
	logPath := os.Getenv("SUMI_FAKE_AGY_LOG")
	var logMu sync.Mutex
	logLine := func(s string) {
		logMu.Lock()
		defer logMu.Unlock()
		f, _ := os.OpenFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		_, _ = fmt.Fprintln(f, s)
		_ = f.Close()
	}

	args := os.Args[1:]
	for i, a := range args {
		if a == "--" {
			args = args[i+1:]
			break
		}
	}
	logLine("ARGS:" + strings.Join(args, "\x1f"))
	logLine("COMPACT_ENV:" + os.Getenv(AutoCompactEnv))

	envInt := func(k string, def int) int {
		if v, err := strconv.Atoi(os.Getenv(k)); err == nil {
			return v
		}
		return def
	}
	tokens := envInt("SUMI_FAKE_AGY_TOKENS", 3_600)
	window := envInt("SUMI_FAKE_AGY_WINDOW", 1_048_576)
	tools := envInt("SUMI_FAKE_AGY_TOOLS", 1)
	reportedModel := os.Getenv("SUMI_FAKE_AGY_MODEL")
	if reportedModel == "" {
		reportedModel = "gemini-4-carbon-medium"
	}

	var outMu sync.Mutex
	out := json.NewEncoder(os.Stdout)
	emit := func(v map[string]any) {
		outMu.Lock()
		_ = out.Encode(v)
		outMu.Unlock()
	}

	sessionID := "agy-sess-1"
	var steerMu sync.Mutex
	var pendingSteerOldID json.RawMessage
	var pendingSteerDone chan struct{}

	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<24)
	for in.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(in.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			emit(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession": true,
						"sessionCapabilities": map[string]any{
							"resume": map[string]any{},
							"load":   map[string]any{},
						},
						"_meta": map[string]any{
							"antigravity": map[string]any{
								"systemPrompt": map[string]any{"append": true},
							},
						},
					},
				},
			})
		case "session/new":
			var p struct {
				Meta struct {
					Antigravity struct {
						SystemPrompt struct {
							Append string `json:"append"`
						} `json:"systemPrompt"`
					} `json:"antigravity"`
				} `json:"_meta"`
			}
			_ = json.Unmarshal(req.Params, &p)
			logLine("METHOD:session/new")
			if p.Meta.Antigravity.SystemPrompt.Append != "" {
				logLine("SYSPROMPT:" + strings.ReplaceAll(p.Meta.Antigravity.SystemPrompt.Append, "\n", "\\n"))
			}
			emit(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": sessionID,
					"models":    map[string]any{"currentModelId": reportedModel},
				},
			})
		case "session/resume":
			var p struct {
				SessionID string `json:"sessionId"`
				Meta      struct {
					Antigravity struct {
						SystemPrompt struct {
							Append string `json:"append"`
						} `json:"systemPrompt"`
					} `json:"antigravity"`
				} `json:"_meta"`
			}
			_ = json.Unmarshal(req.Params, &p)
			logLine("METHOD:session/resume:" + p.SessionID)
			if p.Meta.Antigravity.SystemPrompt.Append != "" {
				logLine("SYSPROMPT:" + strings.ReplaceAll(p.Meta.Antigravity.SystemPrompt.Append, "\n", "\\n"))
			}
			if mode == "stale-resume" {
				emit(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32004, "message": "session not found"},
				})
				continue
			}
			sessionID = p.SessionID
			emit(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": sessionID,
					"models":    map[string]any{"currentModelId": reportedModel},
				},
			})
		case "session/set_config_option":
			var p struct {
				ConfigID string `json:"configId"`
				Value    string `json:"value"`
			}
			_ = json.Unmarshal(req.Params, &p)
			logLine("CONFIG:" + p.ConfigID + "=" + p.Value)
			if mode == "bad-config" {
				emit(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32602, "message": "unsupported option " + p.Value},
				})
				continue
			}
			emit(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"configOptions": []any{}},
			})
		case "session/cancel":
			logLine("METHOD:session/cancel")
			steerMu.Lock()
			old := pendingSteerOldID
			pendingSteerOldID = nil
			ch := pendingSteerDone
			steerMu.Unlock()
			if len(old) > 0 {
				emit(map[string]any{
					"jsonrpc": "2.0",
					"id":      old,
					"result":  map[string]any{"stopReason": "cancelled"},
				})
			}
			if ch != nil {
				select {
				case <-ch:
				default:
					close(ch)
				}
			}
		case "session/prompt":
			var p struct {
				Prompt []struct {
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(req.Params, &p)
			text := ""
			if len(p.Prompt) > 0 {
				text = p.Prompt[0].Text
			}

			steerMu.Lock()
			inSteer := len(pendingSteerOldID) > 0
			oldID := pendingSteerOldID
			if inSteer {
				pendingSteerOldID = nil
			}
			steerMu.Unlock()

			if inSteer {
				logLine("STEER:" + strings.ReplaceAll(text, "\n", "\\n"))
				emit(map[string]any{
					"jsonrpc": "2.0",
					"id":      oldID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})
				time.Sleep(40 * time.Millisecond)
				emit(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update":    map[string]any{"sessionUpdate": "usage_update", "used": tokens, "size": window},
					},
				})
				emit(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":      100,
							"cachedReadTokens": 900,
							"outputTokens":     25,
							"thoughtTokens":    15,
							"totalTokens":      tokens,
						},
					},
				})
				continue
			}

			logLine("PROMPT:" + strings.ReplaceAll(text, "\n", "\\n"))

			if mode == "auth" {
				emit(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32000, "message": "Authentication required"},
				})
				continue
			}

			if mode == "steer" {
				steerMu.Lock()
				pendingSteerOldID = append(json.RawMessage(nil), req.ID...)
				pendingSteerDone = make(chan struct{})
				steerMu.Unlock()
				emit(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update":    map[string]any{"sessionUpdate": "tool_call", "toolCallId": "tc-steer-1", "kind": "execute", "status": "in_progress"},
					},
				})
				continue
			}

			if mode == "budget" {
				steerMu.Lock()
				pendingSteerOldID = append(json.RawMessage(nil), req.ID...)
				ch := make(chan struct{})
				pendingSteerDone = ch
				steerMu.Unlock()
				for i := 1; i <= tools; i++ {
					emit(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"sessionId": sessionID,
							"update": map[string]any{
								"sessionUpdate": "tool_call",
								"toolCallId":    fmt.Sprintf("tc-%d", i),
								"kind":          "execute",
								"status":        "completed",
							},
						},
					})
				}
				continue
			}

			for i := 1; i <= tools; i++ {
				emit(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    fmt.Sprintf("tc-%d", i),
							"kind":          "read",
							"status":        "completed",
						},
					},
				})
			}
			emit(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": sessionID,
					"update":    map[string]any{"sessionUpdate": "usage_update", "used": tokens, "size": window},
				},
			})
			emit(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"stopReason": "end_turn",
					"usage": map[string]any{
						"inputTokens":      120,
						"cachedReadTokens": 880,
						"outputTokens":     30,
						"thoughtTokens":    10,
						"totalTokens":      tokens,
					},
				},
			})
		}
	}
	os.Exit(0)
}

func newFakeDriver(t *testing.T, mode string, cfg Config, extraEnv ...string) (*Driver, driver.TurnInput, string) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	workDir := filepath.Join(dir, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "fake.log")
	if cfg.RuntimeDir == "" {
		cfg.RuntimeDir = filepath.Join(dir, "runtime", "agy")
	}
	if cfg.SessionFile == "" {
		cfg.SessionFile = filepath.Join(dir, "agy-session.json")
	}
	if cfg.Fingerprint == "" {
		cfg.Fingerprint = "provider=agy"
	}
	cfg.Binary = exe
	cfg.PrefixArgs = []string{"-test.run=^TestFakeAgy$", "--"}
	// Scrub inherited AGY_CLI_AUTO_COMPACT_OVERRIDE so tests observe deterministic env behavior.
	baseEnv := make([]string, 0, len(os.Environ())+len(extraEnv)+2)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, AutoCompactEnv+"=") {
			baseEnv = append(baseEnv, kv)
		}
	}
	env := append(baseEnv,
		"SUMI_FAKE_AGY="+mode,
		"SUMI_FAKE_AGY_LOG="+logPath,
	)
	env = append(env, extraEnv...)
	d := New(cfg)
	t.Cleanup(func() { _ = d.Close() })
	in := driver.TurnInput{
		SystemPrompt:   "standing instructions",
		StartupContext: "memory excerpt",
		UserPrompt:     "wake focus",
		WorkDir:        workDir,
		Env:            env,
	}
	return d, in, logPath
}

func readLog(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestPerModelAutoCompactAndHardRecycleDefaults(t *testing.T) {
	cases := []struct {
		model       string
		wantCompact int
		wantHard    int
	}{
		{"gemini-4-hydrogen", 120_000, 160_000},
		{"gemini-4-hydrogen-low", 120_000, 160_000},
		{"gemini-4-carbon", 160_000, 200_000},
		{"", 160_000, 200_000},
		{"gemini-4-neon", 200_000, 240_000},
		{"gemini-pro-orchestrator-neon", 200_000, 240_000},
	}
	for _, tc := range cases {
		if got := ModelAutoCompactDefault(tc.model); got != tc.wantCompact {
			t.Fatalf("ModelAutoCompactDefault(%q)=%d want %d", tc.model, got, tc.wantCompact)
		}
		if got := ModelHardRecycleDefault(tc.model); got != tc.wantHard {
			t.Fatalf("ModelHardRecycleDefault(%q)=%d want %d", tc.model, got, tc.wantHard)
		}
	}

	// Unset context_window uses per-model default when host env is unset.
	dNeon, inNeon, logNeon := newFakeDriver(t, "ok", Config{Model: "gemini-4-neon"})
	if _, err := dNeon.RunTurn(context.Background(), inNeon); err != nil {
		t.Fatalf("neon turn: %v", err)
	}
	if !strings.Contains(readLog(t, logNeon), "COMPACT_ENV:200000") {
		t.Fatalf("expected 200000 default for neon:\n%s", readLog(t, logNeon))
	}

	// Host AGY_CLI_AUTO_COMPACT_OVERRIDE is preserved when context_window is unset.
	dHost, inHost, logHost := newFakeDriver(t, "ok", Config{Model: "gemini-4-neon"}, AutoCompactEnv+"=180000")
	if _, err := dHost.RunTurn(context.Background(), inHost); err != nil {
		t.Fatalf("host env turn: %v", err)
	}
	if !strings.Contains(readLog(t, logHost), "COMPACT_ENV:180000") {
		t.Fatalf("expected host env preserved:\n%s", readLog(t, logHost))
	}

	// Explicit context_window overrides both host env and per-model default at 75%.
	dOverride, inOverride, logOverride := newFakeDriver(t, "ok", Config{
		Model:         "gemini-4-neon",
		ContextWindow: 120_000,
	}, AutoCompactEnv+"=180000")
	if _, err := dOverride.RunTurn(context.Background(), inOverride); err != nil {
		t.Fatalf("override turn: %v", err)
	}
	if !strings.Contains(readLog(t, logOverride), "COMPACT_ENV:90000") {
		t.Fatalf("expected 90000 (75%% of 120K):\n%s", readLog(t, logOverride))
	}
}

func TestRunTurnUsesIsolationFlagsSystemPromptAppendAndConfigOptions(t *testing.T) {
	d, in, logPath := newFakeDriver(t, "ok", Config{
		Model:         "gemini-4-hydrogen",
		Effort:        "low",
		ContextWindow: 200_000,
	})
	res, err := d.RunTurn(context.Background(), in)
	if err != nil {
		t.Fatalf("RunTurn: %v", err)
	}
	if res.InputTokens != 1000 || res.OutputTokens != 40 || res.ToolCalls != 1 {
		t.Fatalf("unexpected TurnResult: %+v", res)
	}
	log := readLog(t, logPath)
	for _, want := range []string{
		"acp\x1f--gemini-dir\x1f" + d.cfg.RuntimeDir,
		"--include-default-customizations=false",
		"--agent\x1fsumi",
		"--dangerously-skip-permissions",
		"--disable-telemetry",
		"COMPACT_ENV:150000",
		"SYSPROMPT:standing instructions",
		"CONFIG:model=gemini-4-hydrogen",
		"CONFIG:thought_level=low",
		"PROMPT:memory excerpt\\n\\nwake focus",
	} {
		if !strings.Contains(log, want) {
			t.Fatalf("expected %q in log:\n%s", want, log)
		}
	}
	if strings.Contains(log, "\nPROMPT:standing instructions") {
		t.Fatalf("system prompt must not be duplicated into user prompt when append is supported:\n%s", log)
	}
}

func TestSessionResumeAndStaleFallback(t *testing.T) {
	d1, in, logPath := newFakeDriver(t, "ok", Config{Fingerprint: "provider=agy;agy_model=gemini-4-hydrogen"})
	if _, err := d1.RunTurn(context.Background(), in); err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	_ = d1.GracefulClose(2)

	d2 := New(d1.cfg)
	defer d2.Close()
	if _, err := d2.RunTurn(context.Background(), in); err != nil {
		t.Fatalf("turn 2 resume: %v", err)
	}
	log := readLog(t, logPath)
	if !strings.Contains(log, "METHOD:session/resume:agy-sess-1") {
		t.Fatalf("expected session/resume, got:\n%s", log)
	}
	if strings.Contains(log, "METHOD:session/resume:agy-sess-1\nSYSPROMPT:standing instructions\nPROMPT:memory excerpt") {
		t.Fatalf("resumed turn must not resend StartupContext:\n%s", log)
	}
	_ = d2.Close()

	d3, in3, logPath3 := newFakeDriver(t, "stale-resume", Config{
		SessionFile: d1.cfg.SessionFile,
		Fingerprint: d1.cfg.Fingerprint,
	})
	if _, err := d3.RunTurn(context.Background(), in3); err != nil {
		t.Fatalf("stale resume fallback: %v", err)
	}
	log3 := readLog(t, logPath3)
	if !strings.Contains(log3, "METHOD:session/resume:agy-sess-1") || !strings.Contains(log3, "METHOD:session/new") {
		t.Fatalf("expected resume attempt followed by session/new:\n%s", log3)
	}
}

func TestInvalidModelOrEffortReturnsConfigInvalid(t *testing.T) {
	d, in, _ := newFakeDriver(t, "bad-config", Config{Model: "nonexistent-model"})
	_, err := d.RunTurn(context.Background(), in)
	var f *driver.Failure
	if !errors.As(err, &f) || f.Code != domain.AgentErrDriverConfigInvalid {
		t.Fatalf("want driver_config_invalid, got %v", err)
	}
	if _, statErr := os.Stat(d.cfg.SessionFile); !os.IsNotExist(statErr) {
		t.Fatalf("failed config session must not be persisted")
	}
}

func TestMidTurnSteerTransfersCompletionToLatestPrompt(t *testing.T) {
	d, in, logPath := newFakeDriver(t, "steer", Config{})
	if err := d.Steer(context.Background(), "idle notice"); !errors.Is(err, driver.ErrTurnNotActive) {
		t.Fatalf("want ErrTurnNotActive when idle, got %v", err)
	}

	started := make(chan struct{}, 1)
	in.OnActivity = func(a driver.Activity) {
		if a.ToolCallID == "tc-steer-1" {
			select {
			case started <- struct{}{}:
			default:
			}
		}
	}

	type turnOut struct {
		res driver.TurnResult
		err error
	}
	done := make(chan turnOut, 1)
	go func() {
		r, err := d.RunTurn(context.Background(), in)
		done <- turnOut{r, err}
	}()

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for active turn tool call")
	}

	if err := d.Steer(context.Background(), "[Sumi inbox notice] stop and pivot"); err != nil {
		t.Fatalf("Steer: %v", err)
	}

	select {
	case out := <-done:
		if out.err != nil {
			t.Fatalf("steered RunTurn failed: %v", out.err)
		}
		if out.res.InputTokens != 1000 || out.res.OutputTokens != 40 {
			t.Fatalf("expected final steered prompt usage, got %+v", out.res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for steered turn completion")
	}

	if log := readLog(t, logPath); !strings.Contains(log, "STEER:[Sumi inbox notice] stop and pivot") {
		t.Fatalf("steer notice not observed in log:\n%s", log)
	}
}

func TestHardRecyclePerModelAndColdRecycleWithoutManualCompact(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	d, in, logPath := newFakeDriver(t, "ok", Config{
		ColdRecycleIdle:      30 * time.Minute,
		ColdRecycleMinTokens: 5_000,
		Now:                  func() time.Time { return now },
	}, "SUMI_FAKE_AGY_TOKENS=180000", "SUMI_FAKE_AGY_MODEL=gemini-4-neon-high")

	if _, err := d.RunTurn(context.Background(), in); err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	// Never sends a manual /compact slash command (unsupported under --agent sumi).
	if strings.Contains(readLog(t, logPath), "/compact") {
		t.Fatalf("must not send manual /compact under --agent sumi:\n%s", readLog(t, logPath))
	}
	if d.lastContextTokens != 180_000 {
		t.Fatalf("lastContextTokens=%d want 180000", d.lastContextTokens)
	}

	// Advance clock past ColdRecycleIdle with >5k tokens -> next turn recycles to a fresh session.
	now = now.Add(45 * time.Minute)
	if _, err := d.RunTurn(context.Background(), in); err != nil {
		t.Fatalf("turn 2 cold recycle: %v", err)
	}
	if count := strings.Count(readLog(t, logPath), "METHOD:session/new"); count != 2 {
		t.Fatalf("expected 2 session/new calls after cold recycle, got %d:\n%s", count, readLog(t, logPath))
	}

	// Light model auto-detected from session/new (gemini-4-hydrogen-low) recycles above 160K.
	dLight, inLight, _ := newFakeDriver(t, "ok", Config{},
		"SUMI_FAKE_AGY_TOKENS=170000", "SUMI_FAKE_AGY_MODEL=gemini-4-hydrogen-low")
	if _, err := dLight.RunTurn(context.Background(), inLight); err != nil {
		t.Fatalf("light hard ceiling turn: %v", err)
	}
	if _, err := os.Stat(dLight.cfg.SessionFile); !os.IsNotExist(err) {
		t.Fatalf("expected light model session recycled above 160K")
	}

	// Flagship model (gemini-4-neon-high) does NOT recycle at 200K (ceiling is 240K).
	dFlagship, inFlagship, _ := newFakeDriver(t, "ok", Config{},
		"SUMI_FAKE_AGY_TOKENS=200000", "SUMI_FAKE_AGY_MODEL=gemini-4-neon-high")
	if _, err := dFlagship.RunTurn(context.Background(), inFlagship); err != nil {
		t.Fatalf("flagship turn: %v", err)
	}
	if _, err := os.Stat(dFlagship.cfg.SessionFile); err != nil {
		t.Fatalf("flagship session should stay alive at 200K (ceiling 240K), stat err=%v", err)
	}

	// Flagship model recycles once context crosses 240K.
	dFlagshipOver, inFlagshipOver, _ := newFakeDriver(t, "ok", Config{},
		"SUMI_FAKE_AGY_TOKENS=250000", "SUMI_FAKE_AGY_MODEL=gemini-4-neon-high")
	if _, err := dFlagshipOver.RunTurn(context.Background(), inFlagshipOver); err != nil {
		t.Fatalf("flagship hard ceiling turn: %v", err)
	}
	if _, err := os.Stat(dFlagshipOver.cfg.SessionFile); !os.IsNotExist(err) {
		t.Fatalf("expected flagship model session recycled above 240K")
	}
}

func TestToolCallBudgetCancelsTurn(t *testing.T) {
	d, in, logPath := newFakeDriver(t, "budget", Config{MaxTurnToolCalls: 2}, "SUMI_FAKE_AGY_TOOLS=3")
	_, err := d.RunTurn(context.Background(), in)
	var f *driver.Failure
	if !errors.As(err, &f) || f.Code != domain.AgentErrTurnBudgetExceeded {
		t.Fatalf("want turn_budget_exceeded, got %v", err)
	}
	if !strings.Contains(readLog(t, logPath), "METHOD:session/cancel") {
		t.Fatalf("expected session/cancel on budget exceeded:\n%s", readLog(t, logPath))
	}
}

func TestAuthErrorClassifiedAsModelAuthFailed(t *testing.T) {
	d, in, _ := newFakeDriver(t, "auth", Config{})
	_, err := d.RunTurn(context.Background(), in)
	var f *driver.Failure
	if !errors.As(err, &f) || f.Code != domain.AgentErrModelAuthFailed {
		t.Fatalf("want model_auth_failed, got %v", err)
	}
}

func TestSystemPromptChangeRestartsAndReappliesAppend(t *testing.T) {
	d, in, logPath := newFakeDriver(t, "ok", Config{})
	if _, err := d.RunTurn(context.Background(), in); err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	in.SystemPrompt = "updated standing instructions"
	if _, err := d.RunTurn(context.Background(), in); err != nil {
		t.Fatalf("turn 2: %v", err)
	}
	log := readLog(t, logPath)
	if !strings.Contains(log, "SYSPROMPT:updated standing instructions") {
		t.Fatalf("expected updated system prompt on restart/resume:\n%s", log)
	}
}
