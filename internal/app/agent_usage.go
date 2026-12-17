package app

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/store"
)

// DefaultUsageRetentionAge bounds how long per-turn token usage rows are kept.
const DefaultUsageRetentionAge = 90 * 24 * time.Hour

// AgentUsageTotals sums token usage over a set of turns. InputTokens includes
// CachedInputTokens, which includes CacheWriteTokens.
type AgentUsageTotals struct {
	Turns             int   `json:"turns"`
	InputTokens       int64 `json:"input_tokens"`
	CachedInputTokens int64 `json:"cached_input_tokens"`
	CacheWriteTokens  int64 `json:"cache_write_tokens"`
	OutputTokens      int64 `json:"output_tokens"`
}

// AgentTurnUsage is one finished turn's token usage.
type AgentTurnUsage struct {
	TurnID            string `json:"turn_id"`
	ConversationID    string `json:"conversation_id,omitempty"`
	Model             string `json:"model,omitempty"`
	InputTokens       int64  `json:"input_tokens"`
	CachedInputTokens int64  `json:"cached_input_tokens"`
	CacheWriteTokens  int64  `json:"cache_write_tokens"`
	OutputTokens      int64  `json:"output_tokens"`
	ToolCalls         int    `json:"tool_calls"`
	DurationMs        int64  `json:"duration_ms"`
	Outcome           string `json:"outcome"`
	EndedAt           string `json:"ended_at"`
}

// AgentUsageSummary is what the agent detail pane shows: totals since a caller-chosen
// instant (the viewer's local midnight) plus the most recent turn.
type AgentUsageSummary struct {
	Since    string           `json:"since"`
	Totals   AgentUsageTotals `json:"totals"`
	LastTurn *AgentTurnUsage  `json:"last_turn,omitempty"`
}

// RecordAgentTurnUsage stores one turn's usage reported by the Computer the agent runs on.
// Re-reports of the same turn overwrite the earlier row.
func (s *Service) RecordAgentTurnUsage(ctx context.Context, computerID string, f protocol.AgentUsageFrame) error {
	turnID := strings.TrimSpace(f.TurnID)
	if turnID == "" || len(turnID) > 64 {
		return domain.NewError(domain.CodeInvalidArgument, "invalid turn id")
	}
	if f.InputTokens < 0 || f.CachedInputTokens < 0 || f.OutputTokens < 0 {
		return domain.NewError(domain.CodeInvalidArgument, "negative token count")
	}
	if f.CacheWriteInputTokens < 0 {
		return domain.NewError(domain.CodeInvalidArgument, "negative token count")
	}
	cached := min(f.CachedInputTokens, f.InputTokens)
	cacheWrite := min(f.CacheWriteInputTokens, cached)
	outcome := f.Outcome
	switch outcome {
	case "completed", "failed", "stopped":
	default:
		outcome = "completed"
	}
	model := strings.TrimSpace(f.Model)
	if len(model) > 128 {
		model = model[:128]
	}
	endedAt := time.Now().UTC()
	if t, err := time.Parse(time.RFC3339Nano, f.EndedAt); err == nil && t.Before(endedAt.Add(time.Minute)) {
		endedAt = t.UTC()
	}
	convID := f.ConversationID
	if len(convID) > 64 {
		convID = ""
	}
	return s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var spaceID string
		if err := tx.QueryRowContext(ctx,
			`SELECT space_id FROM agents WHERE member_id = ? AND computer_id = ?`,
			f.AgentMemberID, computerID,
		).Scan(&spaceID); err != nil {
			return domain.NewError(domain.CodeNotFound, "agent not assigned to computer")
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO agent_turn_usage (
				space_id, member_id, turn_id, conversation_id, model,
				input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, tool_calls, duration_ms, outcome, ended_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(member_id, turn_id) DO UPDATE SET
				conversation_id = excluded.conversation_id,
				model = excluded.model,
				input_tokens = excluded.input_tokens,
				cached_input_tokens = excluded.cached_input_tokens,
				cache_write_tokens = excluded.cache_write_tokens,
				output_tokens = excluded.output_tokens,
				tool_calls = excluded.tool_calls,
				duration_ms = excluded.duration_ms,
				outcome = excluded.outcome,
				ended_at = excluded.ended_at
		`, spaceID, f.AgentMemberID, turnID, convID, model,
			f.InputTokens, cached, cacheWrite, f.OutputTokens, f.ToolCalls, f.DurationMs, outcome, store.FormatTime(endedAt)); err != nil {
			return domain.WrapError(domain.CodeInternal, "record agent turn usage", err)
		}
		return nil
	})
}

// AgentUsage summarizes an agent's token usage since the given instant.
func (s *Service) AgentUsage(ctx context.Context, actor domain.Member, agentMemberID string, since time.Time) (AgentUsageSummary, error) {
	var exists int
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT 1 FROM agents a JOIN members m ON m.id = a.member_id WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
		agentMemberID, actor.SpaceID,
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return AgentUsageSummary{}, domain.NewError(domain.CodeNotFound, "agent not found")
	}
	if err != nil {
		return AgentUsageSummary{}, domain.WrapError(domain.CodeInternal, "check agent", err)
	}
	sinceStr := store.FormatTime(since.UTC())
	out := AgentUsageSummary{Since: sinceStr}
	if err := s.store.ReadDB().QueryRowContext(ctx, `
		SELECT COUNT(*), COALESCE(SUM(input_tokens), 0), COALESCE(SUM(cached_input_tokens), 0),
		       COALESCE(SUM(cache_write_tokens), 0), COALESCE(SUM(output_tokens), 0)
		FROM agent_turn_usage
		WHERE space_id = ? AND member_id = ? AND ended_at >= ?
	`, actor.SpaceID, agentMemberID, sinceStr).Scan(
		&out.Totals.Turns, &out.Totals.InputTokens, &out.Totals.CachedInputTokens,
		&out.Totals.CacheWriteTokens, &out.Totals.OutputTokens,
	); err != nil {
		return AgentUsageSummary{}, domain.WrapError(domain.CodeInternal, "sum agent usage", err)
	}
	var last AgentTurnUsage
	err = s.store.ReadDB().QueryRowContext(ctx, `
		SELECT turn_id, conversation_id, model, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
		       tool_calls, duration_ms, outcome, ended_at
		FROM agent_turn_usage
		WHERE space_id = ? AND member_id = ?
		ORDER BY ended_at DESC
		LIMIT 1
	`, actor.SpaceID, agentMemberID).Scan(
		&last.TurnID, &last.ConversationID, &last.Model, &last.InputTokens, &last.CachedInputTokens,
		&last.CacheWriteTokens, &last.OutputTokens, &last.ToolCalls, &last.DurationMs, &last.Outcome, &last.EndedAt,
	)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return AgentUsageSummary{}, domain.WrapError(domain.CodeInternal, "last agent turn usage", err)
	default:
		out.LastTurn = &last
	}
	return out, nil
}
