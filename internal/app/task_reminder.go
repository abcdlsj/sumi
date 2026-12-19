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

// TaskIdleReminderAfter is how long an Agent-owned in_progress / in_review task may go without any
// activity before Sumi nudges its assignee once. Any later message or status change resets it.
const TaskIdleReminderAfter = 24 * time.Hour

const taskReminderCheckInterval = 10 * time.Minute

type idleTaskCandidate struct {
	id, spaceID, assigneeID string
}

// RunTaskIdleReminders posts one task_reminder system message (authored by the assignee, so it only
// counts toward that Agent's own unread) on each Agent-owned in_progress / in_review task that has
// been idle for TaskIdleReminderAfter, and wakes the assignee. It never changes task status.
func (s *Service) RunTaskIdleReminders(ctx context.Context, now time.Time) (int, error) {
	if s.store == nil {
		return 0, nil
	}
	now = now.UTC()
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT t.id, t.space_id, t.assignee_member_id, t.updated_at,
		        COALESCE(lm.created_at, ''), COALESCE(lm.action_kind, '')
		 FROM tasks t
		 JOIN conversations ch ON ch.id = t.channel_id
		 JOIN members am ON am.id = t.assignee_member_id
		 LEFT JOIN messages lm ON lm.conversation_id = t.conversation_id
		   AND lm.seq = (SELECT MAX(m2.seq) FROM messages m2 WHERE m2.conversation_id = t.conversation_id AND m2.deleted_at IS NULL)
		 WHERE t.status IN ('in_progress', 'in_review')
		   AND am.kind = 'agent' AND am.retired_at IS NULL
		   AND ch.archived_at IS NULL`,
	)
	if err != nil {
		return 0, domain.WrapError(domain.CodeInternal, "query idle tasks", err)
	}
	var due []idleTaskCandidate
	for rows.Next() {
		var c idleTaskCandidate
		var updatedAt, lastMsgAt, lastAction string
		if err := rows.Scan(&c.id, &c.spaceID, &c.assigneeID, &updatedAt, &lastMsgAt, &lastAction); err != nil {
			_ = rows.Close()
			return 0, err
		}
		if lastAction == string(domain.ActionTaskReminder) {
			continue // already reminded; wait for new activity
		}
		last := store.ParseTime(updatedAt)
		if lastMsgAt != "" {
			if t := store.ParseTime(lastMsgAt); t.After(last) {
				last = t
			}
		}
		if now.Sub(last) < TaskIdleReminderAfter {
			continue
		}
		due = append(due, c)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	_ = rows.Close()

	sent := 0
	for _, c := range due {
		ok, err := s.remindIdleTask(ctx, c)
		if err != nil {
			return sent, err
		}
		if ok {
			sent++
		}
	}
	return sent, nil
}

func (s *Service) remindIdleTask(ctx context.Context, c idleTaskCandidate) (bool, error) {
	var events []domain.SpaceEvent
	var wakes []wakeTarget
	sent := false
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		t, err := loadTaskTx(ctx, tx, c.spaceID, c.id)
		if err != nil {
			return err
		}
		if (t.Status != domain.TaskInProgress && t.Status != domain.TaskInReview) || t.AssigneeMemberID != c.assigneeID {
			return nil
		}
		assignee, err := loadMember(ctx, tx, c.assigneeID)
		if err != nil || assignee.RetiredAt != nil || assignee.Kind != domain.MemberKindAgent {
			return nil
		}
		conv, _, err := ensureTaskConversationTx(ctx, tx, &t)
		if err != nil {
			return err
		}
		var lastAction string
		_ = tx.QueryRowContext(ctx,
			`SELECT COALESCE(action_kind, '') FROM messages WHERE conversation_id = ? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1`,
			conv.ID,
		).Scan(&lastAction)
		if lastAction == string(domain.ActionTaskReminder) {
			return nil
		}
		hours := int(TaskIdleReminderAfter / time.Hour)
		body := fmt.Sprintf("No updates on #%d for %dh. Post a one-line progress note, move it to `in_review`, `done`, or `closed`, or reassign it. This reminder is sent once; any new activity resets it.", t.Number, hours)
		payload, err := json.Marshal(map[string]any{"task_number": t.Number, "idle_hours": hours})
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "marshal task reminder payload", err)
		}
		msg, err := insertMessageTx(ctx, tx, conv.ID, assignee, domain.MessageKindSystem, body, domain.ActionTaskReminder, string(payload), false, nil)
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
