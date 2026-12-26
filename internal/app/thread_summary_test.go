package app

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestThreadReplySummaryRidesOnRootMessage(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	conv, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "eng", Kind: domain.ConversationPublic})
	if err != nil {
		t.Fatal(err)
	}
	root, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: conv.ID, BodyMarkdown: "ship it"})
	if err != nil {
		t.Fatal(err)
	}

	// Five replies, oldest first, so the summary must keep the newest three.
	var bodies []string
	for i := 0; i < 5; i++ {
		body := fmt.Sprintf("reply %d", i)
		bodies = append(bodies, body)
		if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
			ConversationID:   conv.ID,
			ReplyToMessageID: root.Message.ID,
			BodyMarkdown:     body,
		}); err != nil {
			t.Fatal(err)
		}
	}

	// A system event in the same thread counts as a reply but never as a preview.
	thread := threadConvID(t, svc, root.Message.ID)
	if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx,
			`INSERT INTO messages (id, space_id, conversation_id, seq, author_member_id, kind, body_markdown, created_at)
			 VALUES ('sys-1', ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = ?), ?, 'system', 'thread created', ?)`,
			root.Message.SpaceID, thread, thread, owner.ID, "2026-01-01T00:00:05Z",
		)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: conv.ID, Latest: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 1 {
		t.Fatalf("expected only the root message in the channel page, got %d", len(page.Messages))
	}
	got := page.Messages[0]
	if got.ThreadConvID != thread {
		t.Fatalf("thread id = %q, want %q", got.ThreadConvID, thread)
	}
	if got.ReplyCount != 6 {
		t.Fatalf("reply count = %d, want 6 (system events count)", got.ReplyCount)
	}
	if got.LastReplyAt == nil {
		t.Fatal("last reply time is not set")
	}
	if len(got.LatestReplies) != inlineReplyLimit {
		t.Fatalf("latest replies = %d, want %d", len(got.LatestReplies), inlineReplyLimit)
	}
	var previews []string
	for _, reply := range got.LatestReplies {
		previews = append(previews, reply.Preview)
		if reply.AuthorName != owner.DisplayName {
			t.Fatalf("author name = %q, want %q", reply.AuthorName, owner.DisplayName)
		}
		if reply.AuthorKind != domain.MemberKindHuman {
			t.Fatalf("author kind = %q, want human", reply.AuthorKind)
		}
		if reply.CreatedAt.IsZero() || reply.MessageID == "" || reply.Seq == 0 {
			t.Fatalf("incomplete preview: %+v", reply)
		}
	}
	if want := bodies[2:]; strings.Join(previews, "|") != strings.Join(want, "|") {
		t.Fatalf("previews = %v, want newest three in order %v", previews, want)
	}
}

func TestThreadReplyPreviewTruncatesLongBodies(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	conv, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "eng", Kind: domain.ConversationPublic})
	if err != nil {
		t.Fatal(err)
	}
	root, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: conv.ID, BodyMarkdown: "root"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID:   conv.ID,
		ReplyToMessageID: root.Message.ID,
		BodyMarkdown:     strings.Repeat("长", previewRuneLimit+5),
	}); err != nil {
		t.Fatal(err)
	}

	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: conv.ID, Latest: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	preview := []rune(page.Messages[0].LatestReplies[0].Preview)
	if len(preview) != previewRuneLimit+1 || preview[previewRuneLimit] != '…' {
		t.Fatalf("preview length = %d, last rune = %q", len(preview), preview[len(preview)-1])
	}
}

func TestListChannelThreadsLifecycle(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	conv, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "threads-test", Kind: domain.ConversationPublic})
	if err != nil {
		t.Fatal(err)
	}
	root, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: conv.ID, BodyMarkdown: "Design active threads switcher"})
	if err != nil {
		t.Fatal(err)
	}
	// Channel with no thread replies returns empty list.
	threads, err := svc.ListChannelThreads(ctx, owner, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 0 {
		t.Fatalf("expected 0 threads before replies, got %d", len(threads))
	}

	// First reply creates thread and auto-follows root author -> active=true, done=false.
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID:   conv.ID,
		ReplyToMessageID: root.Message.ID,
		BodyMarkdown:     "First reply in thread",
	}); err != nil {
		t.Fatal(err)
	}
	threads, err = svc.ListChannelThreads(ctx, owner, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 1 {
		t.Fatalf("expected 1 thread, got %d", len(threads))
	}
	got := threads[0]
	if !got.Active || got.Done || !got.Following {
		t.Fatalf("expected active=true done=false following=true, got %+v", got)
	}
	if got.RootPreview != "Design active threads switcher" || got.LastReplyPreview != "First reply in thread" {
		t.Fatalf("unexpected previews: %+v", got)
	}

	// MarkDone hides thread from active list and reflects Done=true on ListMessages.
	if err := svc.MarkDone(ctx, owner, got.ThreadConvID); err != nil {
		t.Fatal(err)
	}
	threads, err = svc.ListChannelThreads(ctx, owner, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if threads[0].Active || !threads[0].Done {
		t.Fatalf("expected active=false done=true after MarkDone, got %+v", threads[0])
	}
	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: got.ThreadConvID, Latest: true, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if !page.Done {
		t.Fatalf("expected MessagePage.Done=true after MarkDone")
	}

	// UnmarkDone restores thread to active list.
	if err := svc.UnmarkDone(ctx, owner, got.ThreadConvID); err != nil {
		t.Fatal(err)
	}
	threads, err = svc.ListChannelThreads(ctx, owner, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !threads[0].Active || threads[0].Done {
		t.Fatalf("expected active=true done=false after UnmarkDone, got %+v", threads[0])
	}

	// MarkDone again, then post a new reply -> auto-restores to active!
	if err := svc.MarkDone(ctx, owner, got.ThreadConvID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: got.ThreadConvID,
		BodyMarkdown:   "New reply wakes thread back up",
	}); err != nil {
		t.Fatal(err)
	}
	threads, err = svc.ListChannelThreads(ctx, owner, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !threads[0].Active || threads[0].Done || threads[0].LastReplyPreview != "New reply wakes thread back up" {
		t.Fatalf("expected auto-restore on new reply, got %+v", threads[0])
	}
}

func threadConvID(t *testing.T, svc *Service, rootMessageID string) string {
	t.Helper()
	var threadID string
	if err := svc.store.ReadDB().QueryRowContext(context.Background(),
		`SELECT id FROM conversations WHERE kind = 'thread' AND root_message_id = ?`, rootMessageID,
	).Scan(&threadID); err != nil {
		t.Fatal(err)
	}
	return threadID
}

func TestThreadPageCarriesRootMessage(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	conv, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "eng", Kind: domain.ConversationPublic})
	if err != nil {
		t.Fatal(err)
	}
	root, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: conv.ID, BodyMarkdown: "ship it"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := svc.CreateTask(ctx, owner, CreateTaskInput{ChannelID: conv.ID, SourceMessageID: root.Message.ID, Title: "Ship"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: conv.ID, ReplyToMessageID: root.Message.ID, BodyMarkdown: "first reply"}); err != nil {
		t.Fatal(err)
	}
	thread := threadConvID(t, svc, root.Message.ID)

	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: thread, Latest: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if page.Root == nil || page.Root.ID != root.Message.ID || page.Root.BodyMarkdown != "ship it" || page.Root.ConversationID != conv.ID {
		t.Fatalf("thread page root = %+v, want the channel message", page.Root)
	}
	if len(page.Root.AttachedTasks) != 1 || page.Root.AttachedTasks[0].ID != task.ID {
		t.Fatal("thread root must retain the task created from the channel message")
	}
	if len(page.Messages) != 1 || page.Messages[0].BodyMarkdown != "first reply" {
		t.Fatalf("thread messages = %+v, want only the reply", page.Messages)
	}

	// Channel pages carry no root.
	chPage, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: conv.ID, Latest: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if chPage.Root != nil {
		t.Fatalf("channel page should have no root, got %+v", chPage.Root)
	}
}
