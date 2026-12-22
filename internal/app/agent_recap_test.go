package app

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestAgentRecapCollectsRecentWorkWithoutMarkingRead(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) != 1 {
		t.Fatalf("expected #general, got %v err=%v", convs, err)
	}
	generalID := convs[0].ID

	// No turns yet: the recap is empty but well-formed.
	recap, err := svc.AgentRecap(ctx, lin)
	if err != nil {
		t.Fatal(err)
	}
	if len(recap.Messages) != 0 || recap.Steps == nil || recap.Tasks == nil {
		t.Fatalf("empty recap = %+v", recap)
	}

	for i := 1; i <= 12; i++ {
		if _, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: generalID, BodyMarkdown: fmt.Sprintf("draft section %d", i)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.RecordAgentTurnUsage(ctx, comp.ID, protocol.AgentUsageFrame{
		AgentMemberID: lin.ID, TurnID: "t1", ConversationID: generalID, Outcome: "completed",
		EndedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatal(err)
	}
	task, err := svc.CreateTask(ctx, owner, CreateTaskInput{ChannelID: generalID, Title: "Write the launch doc", AssigneeMemberID: lin.ID})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeWorking, generalID, "", "", &domain.AgentActivity{
		Tool:  "Read",
		Steps: []domain.AgentActivityStep{{ID: "s1", Tool: "Read", Input: `{"file_path":"/tmp/launch.md"}`, Status: "running", StartedAt: time.Now().UTC().Format(time.RFC3339Nano)}},
	}, "", time.Time{}); err != nil {
		t.Fatal(err)
	}

	recap, err = svc.AgentRecap(ctx, lin)
	if err != nil {
		t.Fatal(err)
	}
	if len(recap.Messages) != recapMessagesPerConv {
		t.Fatalf("messages = %d, want %d", len(recap.Messages), recapMessagesPerConv)
	}
	first, last := recap.Messages[0], recap.Messages[len(recap.Messages)-1]
	if first.Body != "draft section 3" || last.Body != "draft section 12" || last.Target != "#general" || last.AuthorName != "Lisi" {
		t.Fatalf("messages should be the newest tail, oldest first: first=%+v last=%+v", first, last)
	}
	if len(recap.Steps) != 1 || recap.Steps[0].Tool != "Read" {
		t.Fatalf("steps = %+v", recap.Steps)
	}
	if len(recap.Tasks) != 1 || recap.Tasks[0].ID != task.ID {
		t.Fatalf("tasks = %+v", recap.Tasks)
	}

	// Building the recap must not mark anything read for the Agent.
	page, err := svc.ListMessages(ctx, lin, ListMessagesInput{ConversationID: generalID, Latest: true, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if page.ReadSeq != 0 {
		t.Fatalf("read_seq = %d after recap, want 0", page.ReadSeq)
	}
}
