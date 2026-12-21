package app

import (
	"context"
	"strconv"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestSendMessageRefs(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	ch := convs[0].ID

	first, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: ch, BodyMarkdown: "小刷接口按方案 B 做：先查缓存再回源。\n\n细节见下。"})
	if err != nil {
		t.Fatalf("send first: %v", err)
	}
	task, err := svc.CreateTask(ctx, owner, CreateTaskInput{ChannelID: ch, Title: "小刷接口"})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	art, err := svc.CreateArtifact(ctx, owner, CreateArtifactInput{Slug: "refresh-plan", Title: "小刷方案", BodyMarkdown: "# plan"})
	if err != nil {
		t.Fatalf("create artifact: %v", err)
	}

	refSpecs := []string{
		"msg:" + itoa(first.Message.Seq),
		"task:#" + itoa(task.Number),
		"artifact:refresh-plan",
		"task:" + itoa(task.Number), // duplicate of the task ref; dropped
	}
	res, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: ch, BodyMarkdown: "按上面引用的方案做吗？", Refs: refSpecs})
	if err != nil {
		t.Fatalf("send with refs: %v", err)
	}
	refs := res.Message.Refs
	if len(refs) != 3 {
		t.Fatalf("want 3 refs (duplicate dropped), got %+v", refs)
	}
	if refs[0].Kind != domain.MessageRefMessage || refs[0].ID != first.Message.ID || refs[0].AuthorName != "Lisi" || refs[0].Excerpt == "" {
		t.Fatalf("message ref not hydrated: %+v", refs[0])
	}
	if refs[1].Kind != domain.MessageRefTask || refs[1].ID != task.ID || refs[1].Title != "小刷接口" || refs[1].Number != task.Number {
		t.Fatalf("task ref not hydrated: %+v", refs[1])
	}
	if refs[2].Kind != domain.MessageRefArtifact || refs[2].ID != art.ID || refs[2].Title != "小刷方案" || refs[2].Version != 1 {
		t.Fatalf("artifact ref not hydrated: %+v", refs[2])
	}

	// Refs come back on read with fresh display data.
	newTitle := "小刷接口 v2"
	if _, err := svc.AmendTask(ctx, owner, AmendTaskInput{TaskID: task.ID, Title: &newTitle}); err != nil {
		t.Fatalf("rename task: %v", err)
	}
	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: ch})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	var listed *domain.Message
	for i := range page.Messages {
		if page.Messages[i].ID == res.Message.ID {
			listed = &page.Messages[i]
		}
	}
	if listed == nil || len(listed.Refs) != 3 || listed.Refs[1].Title != "小刷接口 v2" {
		t.Fatalf("listed refs should reflect the current task title: %+v", listed)
	}

	// A thread reply can point at a message in its parent channel.
	reply, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: ch, ReplyToMessageID: first.Message.ID, BodyMarkdown: "同意", Refs: []string{"msg:" + itoa(first.Message.Seq)}})
	if err != nil || len(reply.Message.Refs) != 1 || reply.Message.Refs[0].ConversationID != ch {
		t.Fatalf("thread reply ref to parent channel: refs=%+v err=%v", reply.Message.Refs, err)
	}

	// Bad specs are rejected before anything is written.
	for _, bad := range []string{"msg:999", "msg:abc", "task:#9999", "artifact:nope", "seq:3", "msg:"} {
		if _, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: ch, BodyMarkdown: "x", Refs: []string{bad}}); err == nil {
			t.Errorf("ref %q should be rejected", bad)
		}
	}
	tooMany := make([]string, domain.MaxRefsPerMessage+1)
	for i := range tooMany {
		tooMany[i] = "msg:" + itoa(first.Message.Seq)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: ch, BodyMarkdown: "x", Refs: tooMany}); err == nil {
		t.Error("more than MaxRefsPerMessage refs should be rejected")
	}
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }
