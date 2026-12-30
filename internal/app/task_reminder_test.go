package app

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/store"
)

func taskReminderFixture(t *testing.T) (*Service, *spyNotifier, domain.Member, domain.Member, domain.Member, domain.Conversation) {
	t.Helper()
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	mk := func(name string) domain.Member {
		m, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
			DisplayName:  name,
			RoleText:     "Engineer",
			ComputerID:   comp.ID,
			DriverKind:   domain.DriverBuiltin,
			DriverConfig: testBuiltinConfig,
		})
		if err != nil {
			t.Fatalf("create agent %s: %v", name, err)
		}
		return m
	}
	lead, worker := mk("Lead"), mk("Worker")
	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug:      "build",
		Kind:      domain.ConversationPrivate,
		MemberIDs: []string{lead.ID, worker.ID},
	})
	if err != nil {
		t.Fatalf("create channel: %v", err)
	}
	return svc, spy, owner, lead, worker, ch
}

func spyWakes(spy *spyNotifier) []protocol.WakeFrame {
	spy.mu.Lock()
	defer spy.mu.Unlock()
	return append([]protocol.WakeFrame(nil), spy.wakes...)
}

func resetSpyWakes(spy *spyNotifier) {
	spy.mu.Lock()
	spy.wakes = nil
	spy.mu.Unlock()
}

func TestInReviewWakesAgentCreatorButNotSelfReview(t *testing.T) {
	svc, spy, _, lead, worker, ch := taskReminderFixture(t)
	ctx := context.Background()

	task, err := svc.CreateTask(ctx, lead, CreateTaskInput{ChannelID: ch.ID, Title: "Port parser", AssigneeMemberID: worker.ID})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	resetSpyWakes(spy)
	if _, err := svc.UpdateTaskStatus(ctx, worker, task.ID, domain.TaskInReview); err != nil {
		t.Fatalf("in_review: %v", err)
	}
	wakes := spyWakes(spy)
	if len(wakes) != 1 || wakes[0].AgentMemberID != lead.ID || wakes[0].Reason != "task_review" {
		t.Fatalf("expected one task_review wake for creator, got %+v", wakes)
	}

	// Self-created, self-reviewed tasks wake nobody.
	own, err := svc.CreateTask(ctx, worker, CreateTaskInput{ChannelID: ch.ID, Title: "Own work", AssigneeMemberID: worker.ID, Status: domain.TaskInProgress})
	if err != nil {
		t.Fatalf("create own task: %v", err)
	}
	resetSpyWakes(spy)
	if _, err := svc.UpdateTaskStatus(ctx, worker, own.ID, domain.TaskInReview); err != nil {
		t.Fatalf("own in_review: %v", err)
	}
	if wakes := spyWakes(spy); len(wakes) != 0 {
		t.Fatalf("self review must not wake anyone, got %+v", wakes)
	}
}

func setAgentRuntimeForTest(t *testing.T, svc *Service, memberID string, state domain.RuntimeState, at time.Time) {
	t.Helper()
	err := svc.Store().WithWriteTx(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE agents SET runtime_state = ?, runtime_state_updated_at = ? WHERE member_id = ?`,
			string(state), store.FormatTime(at), memberID)
		return err
	})
	if err != nil {
		t.Fatalf("set runtime: %v", err)
	}
}

func ageTaskForTest(t *testing.T, svc *Service, taskID string, at time.Time) {
	t.Helper()
	err := svc.Store().WithWriteTx(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE tasks SET updated_at = ? WHERE id = ?`, store.FormatTime(at), taskID)
		return err
	})
	if err != nil {
		t.Fatalf("age task: %v", err)
	}
}

func ageTaskConversationForTest(t *testing.T, svc *Service, conversationID string, at time.Time) {
	t.Helper()
	err := svc.Store().WithWriteTx(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE messages SET created_at = ? WHERE conversation_id = ?`, store.FormatTime(at), conversationID)
		return err
	})
	if err != nil {
		t.Fatalf("age task conversation: %v", err)
	}
}

func TestIdleTaskContinuationFiresAndBacksOff(t *testing.T) {
	svc, spy, owner, lead, worker, ch := taskReminderFixture(t)
	ctx := context.Background()

	task, err := svc.CreateTask(ctx, lead, CreateTaskInput{ChannelID: ch.ID, Title: "Port parser", AssigneeMemberID: worker.ID})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	if _, err := svc.ClaimTask(ctx, worker, task.ID, false); err != nil {
		t.Fatalf("claim: %v", err)
	}
	todo, err := svc.CreateTask(ctx, owner, CreateTaskInput{ChannelID: ch.ID, Title: "Not started", AssigneeMemberID: worker.ID})
	if err != nil {
		t.Fatalf("create todo task: %v", err)
	}
	_ = todo
	if _, err := svc.ListMessages(ctx, lead, ListMessagesInput{ConversationID: task.ConversationID, UnreadOnly: true, MarkRead: true}); err != nil {
		t.Fatalf("lead mark read: %v", err)
	}

	now := time.Now().UTC()
	setAgentRuntimeForTest(t, svc, worker.ID, domain.RuntimeIdle, now.Add(-3*time.Minute))
	ageTaskForTest(t, svc, task.ID, now.Add(-3*time.Minute))
	ageTaskConversationForTest(t, svc, task.ConversationID, now.Add(-3*time.Minute))

	resetSpyWakes(spy)
	if n, err := svc.RunTaskIdleReminders(ctx, now); err != nil || n != 1 {
		t.Fatalf("idle in_progress task must be continued once (todo skipped): n=%d err=%v", n, err)
	}
	wakes := spyWakes(spy)
	if len(wakes) != 1 || wakes[0].AgentMemberID != worker.ID || wakes[0].Reason != "task_stale" {
		t.Fatalf("expected one task_stale wake for assignee, got %+v", wakes)
	}

	// Reminder shows up only in the assignee's needs_me, not the creator's.
	items, err := svc.ListInbox(ctx, worker, "needs_me")
	if err != nil {
		t.Fatalf("worker inbox: %v", err)
	}
	found := false
	for _, it := range items {
		if it.TaskNumber == task.Number && it.Reason == "task" {
			found = true
		}
	}
	if !found {
		t.Fatalf("continuation must surface in assignee needs_me: %+v", items)
	}
	leadItems, err := svc.ListInbox(ctx, lead, "needs_me")
	if err != nil {
		t.Fatalf("lead inbox: %v", err)
	}
	for _, it := range leadItems {
		if it.TaskNumber == task.Number {
			t.Fatalf("continuation must not enter creator needs_me: %+v", it)
		}
	}

	// No new activity: back off instead of repeating immediately.
	if n, err := svc.RunTaskIdleReminders(ctx, now.Add(30*time.Minute)); err != nil || n != 0 {
		t.Fatalf("ignored continuation must back off: n=%d err=%v", n, err)
	}
	// After the backoff it may nudge once more.
	if n, err := svc.RunTaskIdleReminders(ctx, now.Add(61*time.Minute)); err != nil || n != 1 {
		t.Fatalf("backed-off continuation must retry: n=%d err=%v", n, err)
	}
	if n, err := svc.RunTaskIdleReminders(ctx, now.Add(62*time.Minute)); err != nil || n != 0 {
		t.Fatalf("fresh continuation must not repeat: n=%d err=%v", n, err)
	}

	// Terminal tasks are never continued.
	if _, err := svc.UpdateTaskStatus(ctx, worker, task.ID, domain.TaskDone); err != nil {
		t.Fatalf("done: %v", err)
	}
	if n, err := svc.RunTaskIdleReminders(ctx, now.Add(100*time.Hour)); err != nil || n != 0 {
		t.Fatalf("done task must not be continued: n=%d err=%v", n, err)
	}
}

func TestIdleTaskContinuationFollowsAgentProgress(t *testing.T) {
	svc, _, _, lead, worker, ch := taskReminderFixture(t)
	ctx := context.Background()

	task, err := svc.CreateTask(ctx, lead, CreateTaskInput{ChannelID: ch.ID, Title: "Port parser", AssigneeMemberID: worker.ID})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	if _, err := svc.ClaimTask(ctx, worker, task.ID, false); err != nil {
		t.Fatalf("claim: %v", err)
	}
	now := time.Now().UTC()
	setAgentRuntimeForTest(t, svc, worker.ID, domain.RuntimeIdle, now.Add(-3*time.Minute))
	ageTaskForTest(t, svc, task.ID, now.Add(-3*time.Minute))
	ageTaskConversationForTest(t, svc, task.ConversationID, now.Add(-3*time.Minute))

	if n, err := svc.RunTaskIdleReminders(ctx, now); err != nil || n != 1 {
		t.Fatalf("first continuation: n=%d err=%v", n, err)
	}
	if _, err := svc.SendMessage(ctx, worker, SendMessageInput{ConversationID: task.ConversationID, BodyMarkdown: "still on it"}); err != nil {
		t.Fatalf("reply: %v", err)
	}
	replyAt := time.Now().UTC()
	// Activity after the nudge means it is making progress: continue again once it settles.
	if n, err := svc.RunTaskIdleReminders(ctx, replyAt.Add(3*time.Minute)); err != nil || n != 1 {
		t.Fatalf("continuation must follow progress: n=%d err=%v", n, err)
	}
}

func TestIdleTaskContinuationSkipsWorkingAndInReview(t *testing.T) {
	svc, _, _, lead, worker, ch := taskReminderFixture(t)
	ctx := context.Background()

	task, err := svc.CreateTask(ctx, lead, CreateTaskInput{ChannelID: ch.ID, Title: "Port parser", AssigneeMemberID: worker.ID})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	if _, err := svc.ClaimTask(ctx, worker, task.ID, false); err != nil {
		t.Fatalf("claim: %v", err)
	}
	now := time.Now().UTC()
	ageTaskForTest(t, svc, task.ID, now.Add(-3*time.Minute))
	ageTaskConversationForTest(t, svc, task.ConversationID, now.Add(-3*time.Minute))
	setAgentRuntimeForTest(t, svc, worker.ID, domain.RuntimeWorking, now.Add(-3*time.Minute))
	if n, err := svc.RunTaskIdleReminders(ctx, now); err != nil || n != 0 {
		t.Fatalf("working agent must not be continued: n=%d err=%v", n, err)
	}

	setAgentRuntimeForTest(t, svc, worker.ID, domain.RuntimeIdle, now.Add(-3*time.Minute))
	if n, err := svc.RunTaskIdleReminders(ctx, now); err != nil || n != 1 {
		t.Fatalf("idle agent must be continued: n=%d err=%v", n, err)
	}
	if _, err := svc.UpdateTaskStatus(ctx, worker, task.ID, domain.TaskInReview); err != nil {
		t.Fatalf("in_review: %v", err)
	}
	if n, err := svc.RunTaskIdleReminders(ctx, now.Add(10*time.Minute)); err != nil || n != 0 {
		t.Fatalf("in_review waits on someone else and must not be continued: n=%d err=%v", n, err)
	}
}
