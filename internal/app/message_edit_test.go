package app

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestEditMessageInPlace(t *testing.T) {
	svc, spy, space, owner, comp := setupTestService(t)
	ctx := context.Background()

	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Lin",
		RoleText:     "Engineer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	convID := convs[0].ID
	sent, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: convID, BodyMarkdown: "fix teh typo @Lin"})
	if err != nil {
		t.Fatalf("send: %v", err)
	}
	if len(spy.wakes) != 1 {
		t.Fatalf("expected one wake from the mention, got %d", len(spy.wakes))
	}

	events, cancel := svc.hub.Subscribe(space.ID)
	defer cancel()
	edited, err := svc.EditMessage(ctx, owner, EditMessageInput{MessageID: sent.Message.ID, BodyMarkdown: "fix the typo"})
	if err != nil {
		t.Fatalf("edit: %v", err)
	}
	if edited.BodyMarkdown != "fix the typo" || edited.Seq != sent.Message.Seq || edited.EditedAt == nil {
		t.Fatalf("unexpected edited message: %+v", edited)
	}
	if len(spy.wakes) != 1 {
		t.Fatalf("editing must not wake agents, got %d wakes", len(spy.wakes))
	}
	select {
	case ev := <-events:
		if ev.Kind != "message.updated" {
			t.Fatalf("expected message.updated, got %s", ev.Kind)
		}
	default:
		t.Fatal("expected a message.updated event")
	}

	// Agents see the corrected body, and an unchanged edit emits no event.
	page, err := svc.ListMessages(ctx, lin, ListMessagesInput{ConversationID: convID, Latest: true, Limit: 10})
	if err != nil {
		t.Fatalf("agent list: %v", err)
	}
	if len(page.Messages) != 1 || page.Messages[0].BodyMarkdown != "fix the typo" || page.Messages[0].EditedAt == nil {
		t.Fatalf("agent should see edited body, got %+v", page.Messages)
	}
	if _, err := svc.EditMessage(ctx, owner, EditMessageInput{MessageID: sent.Message.ID, BodyMarkdown: "fix the typo"}); err != nil {
		t.Fatalf("unchanged edit: %v", err)
	}
	select {
	case ev := <-events:
		t.Fatalf("unchanged edit should not emit events, got %s", ev.Kind)
	default:
	}

	// Only the human author may edit, and only text messages.
	_, err = svc.EditMessage(ctx, lin, EditMessageInput{MessageID: sent.Message.ID, BodyMarkdown: "agent edit"})
	var de *domain.Error
	if !errors.As(err, &de) || de.Code != domain.CodePermissionDenied {
		t.Fatalf("expected agent edit to be denied, got %v", err)
	}
	var systemID string
	if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		sys, err := insertMessageAtTx(ctx, tx, convID, owner, domain.MessageKindSystem, "system note", "", "{}", false, nil, time.Now().UTC())
		systemID = sys.ID
		return err
	}); err != nil {
		t.Fatalf("insert system message: %v", err)
	}
	_, err = svc.EditMessage(ctx, owner, EditMessageInput{MessageID: systemID, BodyMarkdown: "edited"})
	if !errors.As(err, &de) || de.Code != domain.CodeInvalidArgument {
		t.Fatalf("expected system message edit to be rejected, got %v", err)
	}
}
