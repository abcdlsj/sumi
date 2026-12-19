package app

import (
	"context"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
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

func TestIdleTaskReminderFiresOncePerIdlePeriod(t *testing.T) {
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
	if n, err := svc.RunTaskIdleReminders(ctx, now.Add(23*time.Hour)); err != nil || n != 0 {
		t.Fatalf("fresh task must not be reminded: n=%d err=%v", n, err)
	}

	resetSpyWakes(spy)
	later := now.Add(25 * time.Hour)
	if n, err := svc.RunTaskIdleReminders(ctx, later); err != nil || n != 1 {
		t.Fatalf("idle in_progress task must be reminded once (todo skipped): n=%d err=%v", n, err)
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
		t.Fatalf("reminder must surface in assignee needs_me: %+v", items)
	}
	leadItems, err := svc.ListInbox(ctx, lead, "needs_me")
	if err != nil {
		t.Fatalf("lead inbox: %v", err)
	}
	for _, it := range leadItems {
		if it.TaskNumber == task.Number {
			t.Fatalf("reminder must not enter creator needs_me: %+v", it)
		}
	}

	// Without new activity it never repeats.
	if n, err := svc.RunTaskIdleReminders(ctx, later.Add(72*time.Hour)); err != nil || n != 0 {
		t.Fatalf("reminder must not repeat without new activity: n=%d err=%v", n, err)
	}

	// Any reply resets the clock; the next idle period earns one more reminder.
	if _, err := svc.SendMessage(ctx, worker, SendMessageInput{ConversationID: task.ConversationID, BodyMarkdown: "still on it"}); err != nil {
		t.Fatalf("reply: %v", err)
	}
	replyAt := time.Now().UTC()
	if n, err := svc.RunTaskIdleReminders(ctx, replyAt.Add(23*time.Hour)); err != nil || n != 0 {
		t.Fatalf("recent reply must reset idle clock: n=%d err=%v", n, err)
	}
	if n, err := svc.RunTaskIdleReminders(ctx, replyAt.Add(25*time.Hour)); err != nil || n != 1 {
		t.Fatalf("second idle period must remind again: n=%d err=%v", n, err)
	}

	// Terminal tasks are never reminded.
	if _, err := svc.UpdateTaskStatus(ctx, worker, task.ID, domain.TaskDone); err != nil {
		t.Fatalf("done: %v", err)
	}
	if n, err := svc.RunTaskIdleReminders(ctx, time.Now().UTC().Add(100*time.Hour)); err != nil || n != 0 {
		t.Fatalf("done task must not be reminded: n=%d err=%v", n, err)
	}
}
