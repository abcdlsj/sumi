package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

const (
	// MaxAgentSchedules caps enabled schedules per Agent so a runaway loop cannot flood the scheduler.
	MaxAgentSchedules = 20
	// MinAgentCronInterval is the smallest gap allowed between consecutive runs of an Agent cron schedule.
	MinAgentCronInterval = 5 * time.Minute
	// maxAgentRunAhead bounds how far ahead a one-off reminder may be scheduled.
	maxAgentRunAhead = 366 * 24 * time.Hour
)

type CreateAgentScheduleInput struct {
	CheckID        string `json:"check_id,omitempty"`
	ConversationID string `json:"conversation_id"`
	Name           string `json:"name"`
	CronExpr       string `json:"cron_expr"`
	RunAt          string `json:"run_at"`
	Timezone       string `json:"timezone"`
	PromptMarkdown string `json:"prompt_markdown"`
}

const scheduleSelectColumns = `
	SELECT s.id, s.space_id, s.conversation_id, s.name, s.cron_expr, s.timezone,
	       s.prompt_markdown, s.enabled, s.created_by_member_id, COALESCE(m.display_name, ''),
	       s.last_run_at, s.next_run_at, s.last_error, s.created_at, s.updated_at, s.has_check
	FROM channel_schedules s
	LEFT JOIN members m ON m.id = s.created_by_member_id`

func defaultScheduleName(prompt string) string {
	name := strings.Join(strings.Fields(prompt), " ")
	if r := []rune(name); len(r) > 40 {
		name = string(r[:40]) + "…"
	}
	return name
}

// validateAgentCronInterval rejects cron specs whose consecutive runs come closer than MinAgentCronInterval.
func validateAgentCronInterval(cronExpr string, loc *time.Location, now time.Time) error {
	parsed, err := ParseCron(cronExpr)
	if err != nil {
		return domain.NewError(domain.CodeInvalidArgument, err.Error())
	}
	prev, err := parsed.Next(now, loc)
	if err != nil {
		return domain.NewError(domain.CodeInvalidArgument, err.Error())
	}
	for range 48 {
		next, err := parsed.Next(prev, loc)
		if err != nil {
			return domain.NewError(domain.CodeInvalidArgument, err.Error())
		}
		if next.Sub(prev) < MinAgentCronInterval {
			return domain.NewError(domain.CodeInvalidArgument, "agent cron schedules must run at most once every 5 minutes")
		}
		prev = next
	}
	return nil
}

// CreateAgentSchedule lets an Agent schedule a future wake for itself in any conversation it can see.
func (s *Service) CreateAgentSchedule(ctx context.Context, actor domain.Member, in CreateAgentScheduleInput) (ChannelSchedule, error) {
	if actor.Kind != domain.MemberKindAgent {
		return ChannelSchedule{}, domain.NewError(domain.CodePermissionDenied, "only agents can create agent schedules")
	}
	now := time.Now().UTC()
	prompt := strings.TrimSpace(in.PromptMarkdown)
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = defaultScheduleName(prompt)
	}
	cronExpr := strings.TrimSpace(in.CronExpr)
	runAtRaw := strings.TrimSpace(in.RunAt)
	if (cronExpr == "") == (runAtRaw == "") {
		return ChannelSchedule{}, domain.NewError(domain.CodeInvalidArgument, "exactly one of cron_expr or run_at is required")
	}

	id := uuid.NewString()
	if in.CheckID != "" {
		parsed, err := uuid.Parse(in.CheckID)
		if err != nil || parsed.String() != in.CheckID || parsed.Version() != 4 || cronExpr == "" {
			return ChannelSchedule{}, domain.NewError(domain.CodeInvalidArgument, "local checks require a recurring schedule and a valid check ID")
		}
		id = in.CheckID
	}
	var tz string
	var nextRun time.Time
	if cronExpr != "" {
		var err error
		name, cronExpr, tz, prompt, nextRun, err = validateScheduleSpec(name, cronExpr, in.Timezone, prompt, now)
		if err != nil {
			return ChannelSchedule{}, err
		}
		loc, _ := time.LoadLocation(tz)
		if err := validateAgentCronInterval(cronExpr, loc, now); err != nil {
			return ChannelSchedule{}, err
		}
	} else {
		runAt, err := time.Parse(time.RFC3339, runAtRaw)
		if err != nil {
			return ChannelSchedule{}, domain.NewError(domain.CodeInvalidArgument, "run_at must be an RFC3339 timestamp")
		}
		runAt = runAt.UTC()
		if !runAt.After(now) {
			return ChannelSchedule{}, domain.NewError(domain.CodeInvalidArgument, "run_at must be in the future")
		}
		if runAt.Sub(now) > maxAgentRunAhead {
			return ChannelSchedule{}, domain.NewError(domain.CodeInvalidArgument, "run_at must be within one year")
		}
		if err := validateOneOffSpec(name, prompt); err != nil {
			return ChannelSchedule{}, err
		}
		tz = strings.TrimSpace(in.Timezone)
		if tz == "" {
			tz = "UTC"
		}
		if _, err := time.LoadLocation(tz); err != nil {
			return ChannelSchedule{}, domain.NewError(domain.CodeInvalidArgument, "invalid timezone: "+tz)
		}
		nextRun = runAt
	}

	var out ChannelSchedule
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		meta, err := canAccessConversation(ctx, tx, actor, strings.TrimSpace(in.ConversationID))
		if err != nil {
			return err
		}
		if meta.ArchivedAt != nil {
			return domain.NewError(domain.CodeConflict, "cannot schedule into an archived conversation")
		}
		var count int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM channel_schedules WHERE created_by_member_id = ? AND enabled = 1`,
			actor.ID,
		).Scan(&count); err != nil {
			return domain.WrapError(domain.CodeInternal, "count agent schedules", err)
		}
		if count >= MaxAgentSchedules {
			return domain.NewError(domain.CodeConflict, "agent schedule limit reached (20); delete one with `sumi schedule delete` first")
		}
		out = ChannelSchedule{
			ID:                id,
			HasCheck:          in.CheckID != "",
			SpaceID:           actor.SpaceID,
			ConversationID:    meta.ID,
			Name:              name,
			CronExpr:          cronExpr,
			Timezone:          tz,
			PromptMarkdown:    prompt,
			Enabled:           true,
			CreatedByMemberID: actor.ID,
			CreatedByName:     actor.DisplayName,
			NextRunAt:         nextRun,
			CreatedAt:         now,
			UpdatedAt:         now,
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO channel_schedules (
				id, space_id, conversation_id, name, cron_expr, timezone, prompt_markdown,
				enabled, created_by_member_id, next_run_at, last_error, created_at, updated_at, has_check
			) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, '', ?, ?, ?)
		`, out.ID, out.SpaceID, out.ConversationID, out.Name, out.CronExpr, out.Timezone,
			out.PromptMarkdown, out.CreatedByMemberID, store.FormatTime(out.NextRunAt),
			store.FormatTime(now), store.FormatTime(now), out.HasCheck); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert agent schedule", err)
		}
		return nil
	})
	if err != nil {
		return ChannelSchedule{}, err
	}
	return out, nil
}

func validateOneOffSpec(name, prompt string) error {
	if name == "" {
		return domain.NewError(domain.CodeInvalidArgument, "schedule name is required")
	}
	if len([]rune(name)) > 80 {
		return domain.NewError(domain.CodeInvalidArgument, "schedule name must be at most 80 characters")
	}
	if prompt == "" {
		return domain.NewError(domain.CodeInvalidArgument, "prompt_markdown is required")
	}
	if len([]rune(prompt)) > 4000 {
		return domain.NewError(domain.CodeInvalidArgument, "prompt_markdown must be at most 4000 characters")
	}
	return nil
}

// ListAgentSchedules returns every schedule the Agent created, across conversations.
func (s *Service) ListAgentSchedules(ctx context.Context, actor domain.Member) ([]ChannelSchedule, error) {
	rows, err := s.store.ReadDB().QueryContext(ctx,
		scheduleSelectColumns+`
		WHERE s.space_id = ? AND s.created_by_member_id = ?
		ORDER BY s.next_run_at ASC`,
		actor.SpaceID, actor.ID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list agent schedules", err)
	}
	defer rows.Close()
	out := make([]ChannelSchedule, 0)
	for rows.Next() {
		sc, err := scanChannelSchedule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sc)
	}
	if err := rows.Err(); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "iterate agent schedules", err)
	}
	return out, nil
}

// DeleteAgentSchedule removes a schedule the Agent created itself.
func (s *Service) DeleteAgentSchedule(ctx context.Context, actor domain.Member, scheduleID string) error {
	return s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx,
			`DELETE FROM channel_schedules WHERE id = ? AND space_id = ? AND created_by_member_id = ?`,
			strings.TrimSpace(scheduleID), actor.SpaceID, actor.ID,
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "delete agent schedule", err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return domain.NewError(domain.CodeNotFound, "schedule not found")
		}
		return nil
	})
}

// fireAgentSchedule records a schedule_fired system message authored by the creator Agent and wakes only it.
// The message counts as unread solely for its author (see ListInbox), so other members are not paged.
func (s *Service) fireAgentSchedule(ctx context.Context, sc ChannelSchedule, agent domain.Member) (SendMessageResult, error) {
	body := "**[Schedule: " + sc.Name + "]**\n\n" + sc.PromptMarkdown
	payload, err := json.Marshal(map[string]any{"schedule_id": sc.ID, "name": sc.Name})
	if err != nil {
		return SendMessageResult{}, domain.WrapError(domain.CodeInternal, "marshal schedule payload", err)
	}
	var res SendMessageResult
	var events []domain.SpaceEvent
	var wakes []wakeTarget
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		meta, err := canAccessConversation(ctx, tx, agent, sc.ConversationID)
		if err != nil {
			return err
		}
		if meta.ArchivedAt != nil {
			return domain.NewError(domain.CodeConflict, "conversation is archived")
		}
		if sc.HasCheck {
			// A check can finish after an edit, deletion or retirement.
			var current bool
			if err := tx.QueryRowContext(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM channel_schedules s
					JOIN members m ON m.id = s.created_by_member_id
					WHERE s.id = ? AND m.id = ? AND m.retired_at IS NULL AND s.updated_at = ?
				)`, sc.ID, agent.ID, store.FormatTime(sc.UpdatedAt)).Scan(&current); err != nil {
				return err
			}
			if !current {
				return domain.NewError(domain.CodeConflict, "schedule changed during check")
			}
		}
		msg, err := insertMessageTx(ctx, tx, meta.ID, agent, domain.MessageKindSystem, body, domain.ActionScheduleFired, string(payload), false, nil)
		if err != nil {
			return err
		}
		ev, err := store.AppendEvent(ctx, tx, agent.SpaceID, "message.created", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        meta.ID,
			"parent_conversation_id": meta.ParentConversationID,
			"root_message_id":        meta.RootMessageID,
			"task_id":                meta.TaskID,
			"seq":                    msg.Seq,
			"kind":                   string(domain.MessageKindSystem),
			"action_kind":            domain.ActionScheduleFired,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		if w, ok := agentWakeForMemberTx(ctx, tx, agent.ID, meta.ID, "schedule"); ok {
			wakes = append(wakes, w)
		}
		res.Message = msg
		res.WokenCount = len(wakes)
		return nil
	})
	if err != nil {
		return SendMessageResult{}, err
	}
	s.dispatchPostCommit(events, wakes)
	return res, nil
}
