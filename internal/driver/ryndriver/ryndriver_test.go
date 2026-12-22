package ryndriver

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/abcdlsj/ryn"
	ryntesting "github.com/abcdlsj/ryn/testing"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
)

func TestRunTurnSurfacesModelActivityAndPersistsHygieneState(t *testing.T) {
	home := t.TempDir()
	workDir := filepath.Join(home, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var prompts []string
	fake := ryntesting.NewFakeSession(context.Background(), ryntesting.FakeConfig{
		Provider: ryn.ProviderCodex,
		Model:    "gpt-5.6-sol",
		Turns: []ryntesting.ScriptedTurn{
			{
				Events: []ryn.Event{
					{Type: ryn.EventToolStarted, ToolCallID: "tc-1", ToolName: "run_command"},
					{Type: ryn.EventToolEnded, ToolCallID: "tc-1", ToolName: "run_command"},
					{Type: ryn.EventTextDelta, Text: "hello"},
				},
				Text: "hello",
				Usage: ryn.Usage{
					InputTokens:         12_000,
					CachedInputTokens:   3_000,
					OutputTokens:        450,
					ContextWindowTokens: 200_000,
				},
			},
			{
				Text: "second",
				Usage: ryn.Usage{
					InputTokens:         18_000,
					OutputTokens:        200,
					ContextWindowTokens: 200_000,
				},
			},
		},
	}, ryn.Config{Provider: ryn.ProviderCodex, WorkDir: workDir})

	wrapped := &promptCaptureSession{Session: fake, onTurn: func(p string) { prompts = append(prompts, p) }}
	drv := New(Config{
		Provider:    domain.ACPProviderCodex,
		HomeDir:     home,
		SessionFile: filepath.Join(home, "codex-session.json"),
		Fingerprint: "fp-1",
		OpenFunc: func(context.Context, ryn.Config) (ryn.Session, error) {
			return wrapped, nil
		},
	})
	defer drv.Close()

	var acts []driver.Activity
	res, err := drv.RunTurn(context.Background(), driver.TurnInput{
		SystemPrompt:   "sys",
		StartupContext: "MEMORY_EXCERPT",
		UserPrompt:     "turn 1",
		WorkDir:        workDir,
		OnActivity:     func(a driver.Activity) { acts = append(acts, a) },
	})
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	if res.Model != "gpt-5.6-sol" || res.FinalText != "hello" || res.ToolCalls != 1 || res.InputTokens != 15_000 || res.CachedInputTokens != 3_000 || res.OutputTokens != 450 {
		t.Fatalf("unexpected turn 1 result: %+v", res)
	}
	if len(acts) < 3 || acts[0].Tool != "run_command" || acts[0].Done || !acts[1].Done {
		t.Fatalf("unexpected activities: %+v", acts)
	}
	if !strings.HasPrefix(prompts[0], "MEMORY_EXCERPT\n\n") {
		t.Fatalf("first fresh turn should prepend StartupContext, got %q", prompts[0])
	}
	if drv.ContextTokens() != 15_000 || drv.ContextWindow() != 200_000 || drv.ActiveModel() != "gpt-5.6-sol" {
		t.Fatalf("hygiene state mismatch: tokens=%d window=%d model=%q", drv.ContextTokens(), drv.ContextWindow(), drv.ActiveModel())
	}

	// Persisted session file should be readable by context_hygiene.go.
	raw, err := os.ReadFile(filepath.Join(home, "codex-session.json"))
	if err != nil {
		t.Fatalf("read session file: %v", err)
	}
	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("parse session file: %v", err)
	}
	if st.ActiveModel != "gpt-5.6-sol" || st.LastContextTokens != 15_000 || st.LastContextWindow != 200_000 {
		t.Fatalf("unexpected persisted state: %+v", st)
	}

	// Second turn must NOT re-prepend StartupContext.
	res2, err := drv.RunTurn(context.Background(), driver.TurnInput{
		SystemPrompt:   "sys",
		StartupContext: "MEMORY_EXCERPT",
		UserPrompt:     "turn 2",
		WorkDir:        workDir,
	})
	if err != nil {
		t.Fatalf("turn 2: %v", err)
	}
	if res2.FinalText != "second" || strings.Contains(prompts[1], "MEMORY_EXCERPT") {
		t.Fatalf("second turn should not prepend StartupContext, got prompt=%q res=%+v", prompts[1], res2)
	}
}

func TestSteerAndGracefulClose(t *testing.T) {
	home := t.TempDir()
	workDir := filepath.Join(home, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	started := make(chan struct{})
	release := make(chan struct{})
	var steeredMu sync.Mutex
	var steeredMsg string

	sess := &blockingFakeSession{
		Session: ryntesting.NewFakeSession(context.Background(), ryntesting.FakeConfig{
			Provider: ryn.ProviderPi,
			Turns:    []ryntesting.ScriptedTurn{{Text: "ok"}},
		}, ryn.Config{Provider: ryn.ProviderPi, WorkDir: workDir}),
		started: started,
		release: release,
		onSteer: func(msg string) (ryn.ControlResult, error) {
			steeredMu.Lock()
			steeredMsg = msg
			steeredMu.Unlock()
			return ryn.ControlResult{Status: ryn.ControlAccepted}, nil
		},
	}
	drv := New(Config{
		Provider: domain.ACPProviderPi,
		HomeDir:  home,
		OpenFunc: func(context.Context, ryn.Config) (ryn.Session, error) { return sess, nil },
	})

	// Idle steer returns ErrTurnNotActive.
	if err := drv.Steer(context.Background(), "hello"); !errors.Is(err, driver.ErrTurnNotActive) {
		t.Fatalf("idle Steer = %v, want ErrTurnNotActive", err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := drv.RunTurn(context.Background(), driver.TurnInput{UserPrompt: "go", WorkDir: workDir})
		done <- err
	}()
	<-started

	if err := drv.Steer(context.Background(), "[Sumi inbox notice]"); err != nil {
		t.Fatalf("active Steer: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("RunTurn: %v", err)
	}
	steeredMu.Lock()
	got := steeredMsg
	steeredMu.Unlock()
	if got != "[Sumi inbox notice]" {
		t.Fatalf("steered = %q", got)
	}
	if err := drv.GracefulClose(1); err != nil {
		t.Fatalf("GracefulClose: %v", err)
	}
}

func TestAgyPerModelHardRecycleAndColdRecycle(t *testing.T) {
	home := t.TempDir()
	workDir := filepath.Join(home, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	if ModelHardRecycleDefault("gemini-4-hydrogen") != 160_000 {
		t.Fatalf("light tier hard recycle = %d, want 160000", ModelHardRecycleDefault("gemini-4-hydrogen"))
	}
	if ModelHardRecycleDefault("gemini-4-neon") != 240_000 {
		t.Fatalf("flagship tier hard recycle = %d, want 240000", ModelHardRecycleDefault("gemini-4-neon"))
	}

	opens := 0
	drv := New(Config{
		Provider:    domain.ACPProviderAgy,
		HomeDir:     home,
		SessionFile: filepath.Join(home, "agy-session.json"),
		Model:       "gemini-4-hydrogen",
		OpenFunc: func(ctx context.Context, cfg ryn.Config) (ryn.Session, error) {
			opens++
			return ryntesting.NewFakeSession(ctx, ryntesting.FakeConfig{
				Provider: ryn.ProviderAgy,
				Model:    "gemini-4-hydrogen",
				Turns: []ryntesting.ScriptedTurn{{
					Text:  "big",
					Usage: ryn.Usage{InputTokens: 170_000, ContextWindowTokens: 1_000_000},
				}},
			}, cfg), nil
		},
	})
	defer drv.Close()

	// Exceeding 160k for hydrogen triggers post-turn hard recycle.
	if _, err := drv.RunTurn(context.Background(), driver.TurnInput{UserPrompt: "1", WorkDir: workDir}); err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, "agy-session.json")); !os.IsNotExist(err) {
		t.Fatalf("expected session file removed after hard recycle, err=%v", err)
	}
	// Next turn opens a fresh session.
	if _, err := drv.RunTurn(context.Background(), driver.TurnInput{UserPrompt: "2", WorkDir: workDir}); err != nil {
		t.Fatalf("turn 2: %v", err)
	}
	if opens != 2 {
		t.Fatalf("expected 2 session opens after hard recycle, got %d", opens)
	}
}

func TestClaudeContextWindowAutoCompactAndOccupancyTracking(t *testing.T) {
	home := t.TempDir()
	workDir := filepath.Join(home, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var capturedEnv map[string]string
	opens := 0
	drv := New(Config{
		Provider:      domain.ACPProviderClaude,
		HomeDir:       home,
		SessionFile:   filepath.Join(home, "claude-session.json"),
		ContextWindow: 600_000,
		OpenFunc: func(ctx context.Context, cfg ryn.Config) (ryn.Session, error) {
			opens++
			capturedEnv = cfg.Env
			if !slices.Contains(cfg.DisallowedTools, "CronCreate") || !slices.Contains(cfg.DisallowedTools, "ScheduleWakeup") {
				t.Errorf("claude session must disallow runtime-local schedulers, got %v", cfg.DisallowedTools)
			}
			return ryntesting.NewFakeSession(ctx, ryntesting.FakeConfig{
				Provider: ryn.ProviderClaude,
				Model:    "claude-sonnet-4-6",
				Turns: []ryntesting.ScriptedTurn{
					{
						// Cumulative billing tokens (650k) exceed 510k hard ceiling,
						// but true context occupancy via ContextRatio is 420k (<= 510k): must NOT recycle.
						Text: "turn 1",
						Usage: ryn.Usage{
							InputTokens:         50_000,
							CachedInputTokens:   600_000,
							OutputTokens:        1_200,
							ContextWindowTokens: 1_000_000,
							ContextRatio:        0.42,
						},
					},
					{
						// Occupancy reaches 520k (> 85% of configured 600k = 510k): must recycle.
						Text: "turn 2",
						Usage: ryn.Usage{
							InputTokens:         20_000,
							CachedInputTokens:   500_000,
							OutputTokens:        800,
							ContextWindowTokens: 1_000_000,
							ContextRatio:        0.52,
						},
					},
				},
			}, cfg), nil
		},
	})
	defer drv.Close()

	res1, err := drv.RunTurn(context.Background(), driver.TurnInput{UserPrompt: "1", WorkDir: workDir})
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	if capturedEnv["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] != "450000" {
		t.Fatalf("CLAUDE_CODE_AUTO_COMPACT_WINDOW = %q, want 450000 (75%% of 600k)", capturedEnv["CLAUDE_CODE_AUTO_COMPACT_WINDOW"])
	}
	if capturedEnv["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] != "600000" {
		t.Fatalf("CLAUDE_CODE_MAX_CONTEXT_TOKENS = %q, want 600000", capturedEnv["CLAUDE_CODE_MAX_CONTEXT_TOKENS"])
	}
	if res1.InputTokens != 650_000 {
		t.Fatalf("TurnResult.InputTokens = %d, want 650000 billing total", res1.InputTokens)
	}
	if drv.ContextTokens() != 420_000 {
		t.Fatalf("ContextTokens = %d, want 420000 from ContextRatio*ContextWindowTokens", drv.ContextTokens())
	}
	if drv.ShouldRecycle() {
		t.Fatalf("420k occupancy should stay below 510k hard ceiling for explicit 600k window")
	}

	// Turn 2 crosses 510k -> recycles session and removes session file.
	if _, err := drv.RunTurn(context.Background(), driver.TurnInput{UserPrompt: "2", WorkDir: workDir}); err != nil {
		t.Fatalf("turn 2: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, "claude-session.json")); !os.IsNotExist(err) {
		t.Fatalf("expected claude session recycled above 510k, err=%v", err)
	}
	if opens != 1 {
		t.Fatalf("expected 1 open across both turns before recycle, got %d", opens)
	}
}

func TestAgyContextWindowOverridesHostAutoCompactEnv(t *testing.T) {
	home := t.TempDir()
	workDir := filepath.Join(home, "workspace")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var capturedEnv map[string]string
	drv := New(Config{
		Provider:      domain.ACPProviderAgy,
		HomeDir:       home,
		Model:         "gemini-4-neon",
		ContextWindow: 300_000,
		OpenFunc: func(ctx context.Context, cfg ryn.Config) (ryn.Session, error) {
			capturedEnv = cfg.Env
			return ryntesting.NewFakeSession(ctx, ryntesting.FakeConfig{
				Provider: ryn.ProviderAgy,
				Model:    "gemini-4-neon",
				Turns:    []ryntesting.ScriptedTurn{{Text: "ok"}},
			}, cfg), nil
		},
	})
	defer drv.Close()

	_, err := drv.RunTurn(context.Background(), driver.TurnInput{
		UserPrompt: "hi",
		WorkDir:    workDir,
		Env:        []string{"AGY_CLI_AUTO_COMPACT_OVERRIDE=999999"},
	})
	if err != nil {
		t.Fatalf("RunTurn: %v", err)
	}
	if capturedEnv["AGY_CLI_AUTO_COMPACT_OVERRIDE"] != "225000" {
		t.Fatalf("AGY_CLI_AUTO_COMPACT_OVERRIDE = %q, want 225000 (75%% of 300k overriding host env)", capturedEnv["AGY_CLI_AUTO_COMPACT_OVERRIDE"])
	}
}

func TestMapErrorClassifications(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{ryn.NewError(ryn.ErrBinaryNotFound, ryn.ProviderCodex, "open", "not found"), domain.AgentErrDriverStartFailed},
		{ryn.NewError(ryn.ErrModelMismatch, ryn.ProviderAgy, "open", "bad model"), domain.AgentErrDriverConfigInvalid},
		{ryn.NewError(ryn.ErrBudgetExceeded, ryn.ProviderPi, "turn", "max tools"), domain.AgentErrTurnBudgetExceeded},
		{ryn.NewError(ryn.ErrAuthOrUpstream, ryn.ProviderClaude, "turn", "401 unauthorized"), domain.AgentErrModelAuthFailed},
		{ryn.NewError(ryn.ErrAuthOrUpstream, ryn.ProviderCodex, "turn", "502 bad gateway"), domain.AgentErrModelUnreachable},
		{ryn.NewError(ryn.ErrProtocolError, ryn.ProviderACP, "turn", "bad frame"), domain.AgentErrTurnFailed},
	}
	for _, tc := range cases {
		mapped := mapError(tc.err)
		var f *driver.Failure
		if !errors.As(mapped, &f) || f.Code != tc.want {
			t.Errorf("mapError(%v) = %v, want code %s", tc.err, mapped, tc.want)
		}
	}
}

type promptCaptureSession struct {
	ryn.Session
	onTurn func(prompt string)
}

func (p *promptCaptureSession) RunTurn(ctx context.Context, turn ryn.Turn) (*ryn.TurnResult, error) {
	if p.onTurn != nil {
		p.onTurn(turn.Prompt)
	}
	return p.Session.RunTurn(ctx, turn)
}

type blockingFakeSession struct {
	ryn.Session
	started chan struct{}
	release chan struct{}
	onSteer func(string) (ryn.ControlResult, error)
}

func (b *blockingFakeSession) RunTurn(ctx context.Context, turn ryn.Turn) (*ryn.TurnResult, error) {
	close(b.started)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-b.release:
	}
	return b.Session.RunTurn(ctx, turn)
}

func (b *blockingFakeSession) Steer(_ context.Context, text string) (ryn.ControlResult, error) {
	return b.onSteer(text)
}
