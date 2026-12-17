package app

import (
	"context"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestAgentTurnUsageRecordAndSummarize(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	frame := func(turn string, at time.Time, in, cached, out int64, outcome string) protocol.AgentUsageFrame {
		return protocol.AgentUsageFrame{
			AgentMemberID: lin.ID, TurnID: turn, ConversationID: "conv-1", Model: "m1",
			InputTokens: in, CachedInputTokens: cached, CacheWriteInputTokens: cached / 10, OutputTokens: out, ToolCalls: 3,
			DurationMs: 1200, Outcome: outcome, EndedAt: at.Format(time.RFC3339Nano),
		}
	}
	for _, f := range []protocol.AgentUsageFrame{
		frame("old", now.Add(-30*time.Hour), 900_000, 800_000, 1_000, "completed"),
		frame("t1", now.Add(-2*time.Hour), 120_000, 100_000, 2_000, "completed"),
		frame("t2", now.Add(-1*time.Hour), 50_000, 60_000, 500, "failed"), // cached clamps to input
	} {
		if err := svc.RecordAgentTurnUsage(ctx, comp.ID, f); err != nil {
			t.Fatalf("record %s: %v", f.TurnID, err)
		}
	}
	// Re-reporting a turn overwrites instead of double counting.
	if err := svc.RecordAgentTurnUsage(ctx, comp.ID, frame("t1", now.Add(-2*time.Hour), 130_000, 100_000, 2_500, "completed")); err != nil {
		t.Fatal(err)
	}
	// Another computer cannot report usage for this agent.
	bad := frame("t3", now, 1, 0, 1, "completed")
	if err := svc.RecordAgentTurnUsage(ctx, "other-computer", bad); err == nil {
		t.Fatal("expected unassigned computer to be rejected")
	}

	sum, err := svc.AgentUsage(ctx, owner, lin.ID, now.Add(-24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	// t1 writes 10_000; t2 reports 6_000 writes but only 50_000 cached, still within the clamp.
	want := AgentUsageTotals{Turns: 2, InputTokens: 180_000, CachedInputTokens: 150_000, CacheWriteTokens: 16_000, OutputTokens: 3_000}
	if sum.Totals != want {
		t.Fatalf("totals = %+v, want %+v", sum.Totals, want)
	}
	if sum.LastTurn == nil || sum.LastTurn.TurnID != "t2" || sum.LastTurn.Outcome != "failed" || sum.LastTurn.CachedInputTokens != 50_000 {
		t.Fatalf("last turn = %+v", sum.LastTurn)
	}

	// Retention GC drops rows past the usage window.
	if err := svc.RecordAgentTurnUsage(ctx, comp.ID, frame("ancient", now.Add(-DefaultUsageRetentionAge-time.Hour), 1, 0, 1, "completed")); err != nil {
		t.Fatal(err)
	}
	res, err := svc.GCStaleMetadata(ctx, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if res.UsageRemoved != 1 {
		t.Fatalf("UsageRemoved = %d, want 1", res.UsageRemoved)
	}
}
