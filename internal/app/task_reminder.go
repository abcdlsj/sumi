package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

// Idle continuation: when an Agent goes idle with an in_progress task still assigned to it,
// Sumi posts a task message and wakes it to continue. The Agent's own activity resets the
// short settle window; a reminder it ignored backs off to one hour instead of repeating.
// TaskIdleReminderAfter is kept for compatibility; idle continuation uses the shorter
// settle and backoff windows below.
const TaskIdleReminderAfter = 24 * time.Hour

const (
	taskReminderCheckInterval  = time.Minute
	taskContinuationSettle     = 2 * time.Minute
	taskContinuationRetryAfter = time.Hour
)

type idleTaskCandidate struct {
	id, spaceID, assigneeID string
}

// RunTaskIdleReminders continues Agent-owned in_progress tasks after the assignee goes idle.
// It never changes task status. The message is authored by the assignee, so it only counts
// toward that Agent's own unread.
func (s *Service) RunTaskIdleReminders(ctx context.Context, now time.Time) (int, error) {
	if s.store == nil {
		return 0, nil
	}
	now = now.UTC()
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT t.id, t.space_id, t.assignee_member_id,
		        COALESCE(t.updated_at, ''),
		        COALESCE((SELECT MAX(m.created_at) FROM messages m
		                  WHERE m.conversation_id = t.conversation_id AND m.deleted_at IS NULL
		                    AND m.action_kind <> 'task_reminder'), ''),
		        COALESCE((SELECT MAX(m.created_at) FROM messages m
		                  WHERE m.conversation_id = t.conversation_id AND m.deleted_at IS NULL
		                    AND m.action_kind = 'task_reminder'), ''),
		        COALESCE(a.runtime_state_updated_at, '')
		 FROM tasks t
		 JOIN conversations ch ON ch.id = t.channel_id
		 JOIN members am ON am.id = t.assignee_member_id
		 JOIN agents a ON a.member_id = t.assignee_member_id
		 WHERE t.status = 'in_progress'
		   AND am.kind = 'agent' AND am.retired_at IS NULL
		   AND ch.archived_at IS NULL
		   AND a.runtime_state = 'idle'
		 ORDER BY t.updated_at ASC`,
	)
	if err != nil {
		return 0, domain.WrapError(domain.CodeInternal, "query idle tasks", err)
	}
	var due []idleTaskCandidate
	remindedAgents := map[string]bool{}
	for rows.Next() {
		var c idleTaskCandidate
		var updatedAt, lastWorkAt, lastReminderAt, idleSince string
		if err := rows.Scan(&c.id, &c.spaceID, &c.assigneeID, &updatedAt, &lastWorkAt, &lastReminderAt, &idleSince); err != nil {
			_ = rows.Close()
			return 0, err
		}
		if idleSince != "" && now.Sub(store.ParseTime(idleSince)) < taskContinuationSettle {
			continue // let the Agent settle after its last turn
		}
		last := latestTaskTime(updatedAt, lastWorkAt)
		if last != "" && now.Sub(store.ParseTime(last)) < taskContinuationSettle {
			continue // fresh activity; the Agent is already on it
		}
		if lastReminderAt != "" {
			reminded := store.ParseTime(lastReminderAt)
			wait := taskContinuationRetryAfter
			if last != "" && store.ParseTime(last).After(reminded) {
				// It did something after the last nudge; keep the work moving.
				wait = taskContinuationSettle
			}
			if now.Sub(reminded) < wait {
				continue
			}
		}
		if remindedAgents[c.assigneeID] {
			continue // one continuation per Agent per pass
		}
		remindedAgents[c.assigneeID] = true
		due = append(due, c)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	_ = rows.Close()

	sent := 0
	for _, c := range due {
		ok, err := s.remindIdleTask(ctx, c, now)
		if err != nil {
			return sent, err
		}
		if ok {
			sent++
		}
	}
	return sent, nil
}

func latestTaskTime(values ...string) string {
	latest := ""
	var latestTime time.Time
	for _, v := range values {
		if v == "" {
			continue
		}
		t := store.ParseTime(v)
		if latest == "" || t.After(latestTime) {
			latest, latestTime = v, t
		}
	}
	return latest
}

func (s *Service) remindIdleTask(ctx context.Context, c idleTaskCandidate, now time.Time) (bool, error) {
	var events []domain.SpaceEvent
	var wakes []wakeTarget
	sent := false
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		t, err := loadTaskTx(ctx, tx, c.spaceID, c.id)
		if err != nil {
			return err
		}
		if t.Status != domain.TaskInProgress || t.AssigneeMemberID != c.assigneeID {
			return nil
		}
		assignee, err := loadMember(ctx, tx, c.assigneeID)
		if err != nil || assignee.RetiredAt != nil || assignee.Kind != domain.MemberKindAgent {
			return nil
		}
		var state string
		if err := tx.QueryRowContext(ctx,
			`SELECT runtime_state FROM agents WHERE member_id = ?`, assignee.ID,
		).Scan(&state); err != nil || state != string(domain.RuntimeIdle) {
			return nil
		}
		conv, _, err := ensureTaskConversationTx(ctx, tx, &t)
		if err != nil {
			return err
		}
		var lastReminderAt string
		_ = tx.QueryRowContext(ctx,
			`SELECT COALESCE(MAX(created_at), '') FROM messages
			 WHERE conversation_id = ? AND deleted_at IS NULL AND action_kind = 'task_reminder'`,
			conv.ID,
		).Scan(&lastReminderAt)
		if lastReminderAt != "" && now.Sub(store.ParseTime(lastReminderAt)) < taskContinuationSettle {
			return nil // a concurrent pass already sent it
		}
		body := fmt.Sprintf("Task #%d is still `in_progress` and you are idle. Continue the next unfinished step now. If the next step belongs to someone else, assign the task to them with a specific handoff. If it is finished, post the result in Sumi first, then mark it `done`; if it will not be done, mark it `closed` and say why.", t.Number)
		payload, err := json.Marshal(map[string]any{"task_number": t.Number, "reason": "idle_continuation"})
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "marshal task reminder payload", err)
		}
		msg, err := insertMessageAtTx(ctx, tx, conv.ID, assignee, domain.MessageKindSystem, body, domain.ActionTaskReminder, string(payload), false, nil, now)
		if err != nil {
			return err
		}
		ev, err := store.AppendEvent(ctx, tx, t.SpaceID, "message.created", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        conv.ID,
			"parent_conversation_id": conv.ParentConversationID,
			"task_id":                t.ID,
			"seq":                    msg.Seq,
			"kind":                   string(domain.MessageKindSystem),
			"action_kind":            domain.ActionTaskReminder,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		if w, ok := agentWakeForMemberTx(ctx, tx, assignee.ID, conv.ID, "task_stale"); ok {
			wakes = append(wakes, w)
		}
		sent = true
		return nil
	})
	if err != nil {
		return false, err
	}
	s.dispatchPostCommit(events, wakes)
	return sent, nil
}
