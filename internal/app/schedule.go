package app

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/store"
)

const DefaultSchedulerPollInterval = 30 * time.Second

type ChannelSchedule struct {
	HasCheck          bool       `json:"has_check,omitempty"`
	ID                string     `json:"id"`
	SpaceID           string     `json:"space_id"`
	ConversationID    string     `json:"conversation_id"`
	Name              string     `json:"name"`
	CronExpr          string     `json:"cron_expr"`
	Timezone          string     `json:"timezone"`
	PromptMarkdown    string     `json:"prompt_markdown"`
	Enabled           bool       `json:"enabled"`
	CreatedByMemberID string     `json:"created_by_member_id"`
	CreatedByName     string     `json:"created_by_display_name,omitempty"`
	LastRunAt         *time.Time `json:"last_run_at,omitempty"`
	NextRunAt         time.Time  `json:"next_run_at"`
	LastError         string     `json:"last_error,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

type CreateChannelScheduleInput struct {
	Name           string `json:"name"`
	CronExpr       string `json:"cron_expr"`
	Timezone       string `json:"timezone"`
	PromptMarkdown string `json:"prompt_markdown"`
}

type UpdateChannelScheduleInput struct {
	Name           *string `json:"name,omitempty"`
	CronExpr       *string `json:"cron_expr,omitempty"`
	Timezone       *string `json:"timezone,omitempty"`
	PromptMarkdown *string `json:"prompt_markdown,omitempty"`
	Enabled        *bool   `json:"enabled,omitempty"`
}

func validateScheduleSpec(name, cronExpr, tz, prompt string, now time.Time) (string, string, string, string, time.Time, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, "schedule name is required")
	}
	if len([]rune(name)) > 80 {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, "schedule name must be at most 80 characters")
	}
	cronExpr = strings.TrimSpace(cronExpr)
	parsed, err := ParseCron(cronExpr)
	if err != nil {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, err.Error())
	}
	tz = strings.TrimSpace(tz)
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, "invalid timezone: "+tz)
	}
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, "prompt_markdown is required")
	}
	if len([]rune(prompt)) > 4000 {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, "prompt_markdown must be at most 4000 characters")
	}
	nextRun, err := parsed.Next(now, loc)
	if err != nil {
		return "", "", "", "", time.Time{}, domain.NewError(domain.CodeInvalidArgument, err.Error())
	}
	return name, cronExpr, tz, prompt, nextRun, nil
}

func (s *Service) CreateChannelSchedule(ctx context.Context, actor domain.Member, convID string, in CreateChannelScheduleInput) (ChannelSchedule, error) {
	now := time.Now().UTC()
	name, cronExpr, tz, prompt, nextRun, err := validateScheduleSpec(in.Name, in.CronExpr, in.Timezone, in.PromptMarkdown, now)
	if err != nil {
		return ChannelSchedule{}, err
	}

	var out ChannelSchedule
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		meta, err := requireChannelWebhookAdmin(ctx, tx, actor, convID)
		if err != nil {
			return err
		}
		out = ChannelSchedule{
			ID:                uuid.NewString(),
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
		_, err = tx.ExecContext(ctx, `
			INSERT INTO channel_schedules (
				id, space_id, conversation_id, name, cron_expr, timezone, prompt_markdown,
				enabled, created_by_member_id, next_run_at, last_error, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, '', ?, ?)
		`, out.ID, out.SpaceID, out.ConversationID, out.Name, out.CronExpr, out.Timezone,
			out.PromptMarkdown, out.CreatedByMemberID, store.FormatTime(out.NextRunAt),
			store.FormatTime(now), store.FormatTime(now))
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "insert channel schedule", err)
		}
		return nil
	})
	if err != nil {
		return ChannelSchedule{}, err
	}
	return out, nil
}

func (s *Service) ListChannelSchedules(ctx context.Context, actor domain.Member, convID string) ([]ChannelSchedule, error) {
	if _, err := requireChannelWebhookAdmin(ctx, s.store.ReadDB(), actor, convID); err != nil {
		return nil, err
	}
	rows, err := s.store.ReadDB().QueryContext(ctx, scheduleSelectColumns+`
		WHERE s.space_id = ? AND s.conversation_id = ?
		ORDER BY s.created_at DESC
	`, actor.SpaceID, convID)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list channel schedules", err)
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
		return nil, domain.WrapError(domain.CodeInternal, "iterate channel schedules", err)
	}
	return out, nil
}

func scanChannelSchedule(scanner interface{ Scan(dest ...any) error }) (ChannelSchedule, error) {
	var sc ChannelSchedule
	var enabledInt int
	var lastRun sql.NullString
	var nextRun, createdAt, updatedAt string
	if err := scanner.Scan(
		&sc.ID, &sc.SpaceID, &sc.ConversationID, &sc.Name, &sc.CronExpr, &sc.Timezone,
		&sc.PromptMarkdown, &enabledInt, &sc.CreatedByMemberID, &sc.CreatedByName,
		&lastRun, &nextRun, &sc.LastError, &createdAt, &updatedAt, &sc.HasCheck,
	); err != nil {
		return ChannelSchedule{}, domain.WrapError(domain.CodeInternal, "scan channel schedule", err)
	}
	sc.Enabled = enabledInt != 0
	sc.NextRunAt = store.ParseTime(nextRun)
	sc.CreatedAt = store.ParseTime(createdAt)
	sc.UpdatedAt = store.ParseTime(updatedAt)
	if lastRun.Valid && lastRun.String != "" {
		t := store.ParseTime(lastRun.String)
		sc.LastRunAt = &t
	}
	return sc, nil
}

func (s *Service) UpdateChannelSchedule(ctx context.Context, actor domain.Member, convID, scheduleID string, in UpdateChannelScheduleInput) (ChannelSchedule, error) {
	now := time.Now().UTC()
	var updated ChannelSchedule
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := requireChannelWebhookAdmin(ctx, tx, actor, convID); err != nil {
			return err
		}
		row := tx.QueryRowContext(ctx, scheduleSelectColumns+`
			WHERE s.id = ? AND s.space_id = ? AND s.conversation_id = ?
		`, scheduleID, actor.SpaceID, convID)
		cur, err := scanChannelSchedule(row)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NewError(domain.CodeNotFound, "schedule not found")
		}
		if err != nil {
			// scanChannelSchedule wraps sql.ErrNoRows; check unwrapped.
			if strings.Contains(err.Error(), "no rows") {
				return domain.NewError(domain.CodeNotFound, "schedule not found")
			}
			return err
		}
		name := cur.Name
		cronExpr := cur.CronExpr
		tz := cur.Timezone
		prompt := cur.PromptMarkdown
		enabled := cur.Enabled
		recomputeNext := false
		if in.Name != nil {
			name = *in.Name
		}
		if in.CronExpr != nil {
			cronExpr = *in.CronExpr
			recomputeNext = true
		}
		if in.Timezone != nil {
			tz = *in.Timezone
			recomputeNext = true
		}
		if in.PromptMarkdown != nil {
			prompt = *in.PromptMarkdown
		}
		if in.Enabled != nil {
			if *in.Enabled && !enabled {
				recomputeNext = true
			}
			enabled = *in.Enabled
		}

		var nextRun time.Time
		if strings.TrimSpace(cronExpr) == "" && cur.CronExpr == "" {
			// One-off reminder: keep its run_at; only name, prompt, and enabled are editable.
			name, prompt = strings.TrimSpace(name), strings.TrimSpace(prompt)
			if err := validateOneOffSpec(name, prompt); err != nil {
				return err
			}
			cronExpr, tz, nextRun = "", cur.Timezone, cur.NextRunAt
		} else {
			name, cronExpr, tz, prompt, nextRun, err = validateScheduleSpec(name, cronExpr, tz, prompt, now)
			if err != nil {
				return err
			}
			if cur.HasCheck && in.CronExpr != nil {
				loc, _ := time.LoadLocation(tz)
				if err := validateAgentCronInterval(cronExpr, loc, now); err != nil {
					return err
				}
			}
			if !recomputeNext {
				nextRun = cur.NextRunAt
			}
		}
		enabledInt := 0
		if enabled {
			enabledInt = 1
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE channel_schedules
			SET name = ?, cron_expr = ?, timezone = ?, prompt_markdown = ?, enabled = ?,
			    next_run_at = ?, updated_at = ?
			WHERE id = ? AND space_id = ? AND conversation_id = ?
		`, name, cronExpr, tz, prompt, enabledInt, store.FormatTime(nextRun), store.FormatTime(now),
			scheduleID, actor.SpaceID, convID); err != nil {
			return domain.WrapError(domain.CodeInternal, "update channel schedule", err)
		}
		cur.Name = name
		cur.CronExpr = cronExpr
		cur.Timezone = tz
		cur.PromptMarkdown = prompt
		cur.Enabled = enabled
		cur.NextRunAt = nextRun
		cur.UpdatedAt = now
		updated = cur
		return nil
	})
	if err != nil {
		return ChannelSchedule{}, err
	}
	return updated, nil
}

func (s *Service) DeleteChannelSchedule(ctx context.Context, actor domain.Member, convID, scheduleID string) error {
	return s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := requireChannelWebhookAdmin(ctx, tx, actor, convID); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx,
			`DELETE FROM channel_schedules WHERE id = ? AND space_id = ? AND conversation_id = ?`,
			scheduleID, actor.SpaceID, convID,
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel schedule", err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return domain.NewError(domain.CodeNotFound, "schedule not found")
		}
		return nil
	})
}

func (s *Service) RunChannelScheduleNow(ctx context.Context, actor domain.Member, convID, scheduleID string) (SendMessageResult, error) {
	if _, err := requireChannelWebhookAdmin(ctx, s.store.ReadDB(), actor, convID); err != nil {
		return SendMessageResult{}, err
	}
	var sc ChannelSchedule
	row := s.store.ReadDB().QueryRowContext(ctx, scheduleSelectColumns+`
		WHERE s.id = ? AND s.space_id = ? AND s.conversation_id = ?
	`, scheduleID, actor.SpaceID, convID)
	sc, err := scanChannelSchedule(row)
	if err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return SendMessageResult{}, domain.NewError(domain.CodeNotFound, "schedule not found")
		}
		return SendMessageResult{}, err
	}
	creator, err := loadMember(ctx, s.store.ReadDB(), sc.CreatedByMemberID)
	if err == nil && creator.Kind == domain.MemberKindAgent {
		if creator.RetiredAt != nil {
			return SendMessageResult{}, domain.NewError(domain.CodeConflict, "schedule creator is no longer active")
		}
		actor = creator
	}
	return s.fireSchedule(ctx, sc, actor, false)
}

// RunDueSchedules executes all enabled schedules whose next_run_at <= now.
func (s *Service) RunDueSchedules(ctx context.Context, now time.Time) (int, error) {
	if s.store == nil {
		return 0, nil
	}
	nowUTC := now.UTC()
	rows, err := s.store.ReadDB().QueryContext(ctx, scheduleSelectColumns+`
		JOIN conversations c ON c.id = s.conversation_id
		WHERE s.enabled = 1 AND s.next_run_at <= ? AND c.archived_at IS NULL
		ORDER BY s.next_run_at ASC
		LIMIT 32
	`, store.FormatTime(nowUTC))
	if err != nil {
		return 0, err
	}
	due := make([]ChannelSchedule, 0)
	for rows.Next() {
		sc, err := scanChannelSchedule(rows)
		if err != nil {
			_ = rows.Close()
			return 0, err
		}
		due = append(due, sc)
	}
	_ = rows.Close()

	// A slow check must not delay other reminders in this batch (at most 32).
	var fired atomic.Int32
	var checks sync.WaitGroup
	for _, sc := range due {
		actor, err := loadMember(ctx, s.store.ReadDB(), sc.CreatedByMemberID)
		if err != nil || actor.RetiredAt != nil || actor.SpaceID != sc.SpaceID {
			s.recordScheduleRun(ctx, sc, nowUTC, true, "schedule creator is no longer active")
			continue
		}
		run := func() {
			if _, err := s.fireSchedule(ctx, sc, actor, true); err == nil {
				fired.Add(1)
			}
		}
		if sc.HasCheck {
			checks.Go(run)
		} else {
			run()
		}
	}
	checks.Wait()
	return int(fired.Load()), nil
}

type scheduleChecker interface {
	RunScheduleCheck(ctx context.Context, computerID, agentID, scheduleID string) string
}

func (s *Service) checkSchedule(ctx context.Context, sc ChannelSchedule, actor domain.Member) (string, error) {
	meta, err := canAccessConversation(ctx, s.store.ReadDB(), actor, sc.ConversationID)
	if err != nil || meta.ArchivedAt != nil {
		return "", domain.NewError(domain.CodePermissionDenied, "schedule target unavailable")
	}
	var computerID sql.NullString
	if err := s.store.ReadDB().QueryRowContext(ctx, "SELECT computer_id FROM agents WHERE member_id = ? AND space_id = ?", actor.ID, actor.SpaceID).Scan(&computerID); err != nil {
		return "", domain.WrapError(domain.CodeInternal, "locate check computer", err)
	}
	runner, ok := s.notifier.(scheduleChecker)
	if !ok || !computerID.Valid {
		return protocol.CheckFailed, nil
	}
	return runner.RunScheduleCheck(ctx, computerID.String, actor.ID, sc.ID), nil
}

func (s *Service) fireSchedule(ctx context.Context, sc ChannelSchedule, actor domain.Member, advanceNext bool) (SendMessageResult, error) {
	now := time.Now().UTC()
	var res SendMessageResult
	var err error
	var errStr string
	if sc.HasCheck {
		if actor.Kind != domain.MemberKindAgent {
			return res, domain.NewError(domain.CodePermissionDenied, "only the agent that registered the check can run it")
		}
		status, checkErr := s.checkSchedule(ctx, sc, actor)
		if checkErr != nil {
			s.recordScheduleRun(ctx, sc, now, advanceNext, "schedule check unavailable")
			return res, checkErr
		}
		switch status {
		case protocol.CheckUnchanged:
			s.recordScheduleRun(ctx, sc, now, advanceNext, "")
			return res, nil
		case protocol.CheckChanged:
			sc.PromptMarkdown = "Local check reported a change.\n\n" + sc.PromptMarkdown
		default:
			errStr = "Local check failed or unavailable"
			if status == protocol.CheckTimeout {
				errStr = "Local check timed out"
			}
			sc.PromptMarkdown = errStr + ". Verify manually before acting.\n\n" + sc.PromptMarkdown
		}
	}
	if actor.Kind == domain.MemberKindAgent {
		res, err = s.fireAgentSchedule(ctx, sc, actor)
	} else {
		res, err = s.SendMessage(ctx, actor, SendMessageInput{
			ConversationID: sc.ConversationID,
			BodyMarkdown:   "**[Schedule: " + sc.Name + "]**\n\n" + sc.PromptMarkdown,
		})
	}
	if advanceNext && sc.CronExpr == "" && err == nil {
		// One-off reminders are consumed once they fire.
		_ = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, `DELETE FROM channel_schedules WHERE id = ?`, sc.ID)
			return err
		})
		return res, nil
	}
	if err != nil {
		errStr = err.Error()
	}
	s.recordScheduleRun(ctx, sc, now, advanceNext, errStr)
	return res, err
}

func (s *Service) recordScheduleRun(ctx context.Context, sc ChannelSchedule, now time.Time, advanceNext bool, lastErr string) {
	nextRun := sc.NextRunAt
	if advanceNext && sc.CronExpr == "" {
		// A one-off reminder that failed to fire is disabled rather than retried every tick.
		if len(lastErr) > 300 {
			lastErr = lastErr[:300]
		}
		_ = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, `
				UPDATE channel_schedules
				SET enabled = 0, last_run_at = ?, last_error = ?, updated_at = ?
				WHERE id = ?
			`, store.FormatTime(now), lastErr, store.FormatTime(now), sc.ID)
			return err
		})
		return
	}
	if advanceNext {
		loc, err := time.LoadLocation(sc.Timezone)
		if err != nil {
			loc = time.UTC
		}
		if parsed, err := ParseCron(sc.CronExpr); err == nil {
			if n, err := parsed.Next(now, loc); err == nil {
				nextRun = n
			}
		}
		if !nextRun.After(now) {
			nextRun = now.Add(time.Hour)
		}
	}
	if len(lastErr) > 300 {
		lastErr = lastErr[:300]
	}
	_ = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE channel_schedules
			SET last_run_at = ?, next_run_at = ?, last_error = ?, updated_at = ?
			WHERE id = ? AND updated_at = ?
		`, store.FormatTime(now), store.FormatTime(nextRun), lastErr, store.FormatTime(now), sc.ID, store.FormatTime(sc.UpdatedAt))
		return err
	})
}

// StartScheduler runs a lightweight background loop firing due channel schedules.
func (s *Service) StartScheduler(ctx context.Context, logger *slog.Logger) {
	if s.store == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(DefaultSchedulerPollInterval)
		defer ticker.Stop()
		var lastReminderCheck time.Time
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				fired, err := s.RunDueSchedules(ctx, now)
				if err != nil {
					if logger != nil && ctx.Err() == nil {
						logger.Warn("channel scheduler tick failed", "error", err.Error())
					}
				} else if fired > 0 && logger != nil {
					logger.Info("channel schedules fired", "count", fired)
				}
				if now.Sub(lastReminderCheck) >= taskReminderCheckInterval {
					lastReminderCheck = now
					sent, err := s.RunTaskIdleReminders(ctx, now)
					if err != nil {
						if logger != nil && ctx.Err() == nil {
							logger.Warn("task idle reminder tick failed", "error", err.Error())
						}
					} else if sent > 0 && logger != nil {
						logger.Info("task idle reminders sent", "count", sent)
					}
				}
			}
		}
	}()
}
