package app

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/store"
)

type spyNotifier struct {
	mu           sync.Mutex
	wakes        []protocol.WakeFrame
	controls     []protocol.AgentControlFrame
	disconnected []string
}

func (n *spyNotifier) SendWake(_ string, f protocol.WakeFrame) {
	n.mu.Lock()
	n.wakes = append(n.wakes, f)
	n.mu.Unlock()
}

func (n *spyNotifier) SendControl(_ string, f protocol.AgentControlFrame) {
	n.mu.Lock()
	n.controls = append(n.controls, f)
	n.mu.Unlock()
}

func (n *spyNotifier) DisconnectComputer(computerID, _ string) {
	n.mu.Lock()
	n.disconnected = append(n.disconnected, computerID)
	n.mu.Unlock()
}

func setupTestService(t *testing.T) (*Service, *spyNotifier, domain.Space, domain.Member, domain.Computer) {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	spy := &spyNotifier{}
	svc := NewService(st, NewEventHub(), spy)
	ctx := context.Background()

	auth, err := svc.Register(ctx, "owner@sumi.dev", "secret1234", "Lisi")
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	space, owner, err := svc.CreateSpace(ctx, auth.User, "studio", "Sumi Studio")
	if err != nil {
		t.Fatalf("create space: %v", err)
	}
	comp, _, err := svc.PairComputerDirect(ctx, auth.User.ID, "mac-studio", "mac.local", "macos")
	if err != nil {
		t.Fatalf("pair computer: %v", err)
	}
	if _, err := svc.SetComputerStatus(ctx, comp.ID, "online", &ComputerHello{DaemonVersion: "2.0.0"}); err != nil {
		t.Fatalf("set computer online: %v", err)
	}
	return svc, spy, space, owner, comp
}

func TestTaskDecouplingLazyConversationAndFreshnessGuard(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	// Create two agents: Lin and Kira.
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin",
		RoleText:    "Backend engineer",
		ComputerID:  comp.ID,
		DriverKind:  domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Lin: %v", err)
	}
	kira, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Kira",
		RoleText:    "Reviewer",
		ComputerID:  comp.ID,
		DriverKind:  domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Kira: %v", err)
	}

	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) != 1 {
		t.Fatalf("expected #general channel, got %v err=%v", convs, err)
	}
	generalID := convs[0].ID

	// Post one root message and attach TWO tasks to it (1:N).
	rootRes, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: generalID,
		BodyMarkdown:   "Split this work into two tasks @Lin",
	})
	if err != nil {
		t.Fatalf("send root: %v", err)
	}
	if len(spy.wakes) != 1 || spy.wakes[0].AgentMemberID != lin.ID {
		t.Fatalf("expected wake for Lin on mention, got %+v", spy.wakes)
	}

	t1, err := svc.CreateTask(ctx, owner, CreateTaskInput{
		ChannelID:       generalID,
		SourceMessageID: rootRes.Message.ID,
		Title:           "Unified watermark",
	})
	if err != nil {
		t.Fatalf("create task 1: %v", err)
	}
	t2, err := svc.CreateTask(ctx, owner, CreateTaskInput{
		ChannelID:       generalID,
		SourceMessageID: rootRes.Message.ID,
		Title:           "Lazy task conversation",
	})
	if err != nil {
		t.Fatalf("create task 2: %v", err)
	}
	if t1.ConversationID != "" || t2.ConversationID != "" {
		t.Fatalf("expected lazy task conversations to start empty")
	}

	// Lin claims t1 -> lazily creates t1 conversation and moves todo -> in_progress.
	claimRes, err := svc.ClaimTask(ctx, lin, t1.ID, true)
	if err != nil || claimRes.Held {
		t.Fatalf("Lin claim t1: res=%+v err=%v", claimRes, err)
	}
	if claimRes.Task.Status != domain.TaskInProgress || claimRes.Task.ConversationID == "" {
		t.Fatalf("expected in_progress and materialized conversation, got %+v", claimRes.Task)
	}

	// Kira attempts to claim t1 -> conflict.
	if _, err := svc.ClaimTask(ctx, kira, t1.ID, true); err == nil {
		t.Fatalf("expected conflict when Kira claims already-claimed task")
	}

	// Human owner can also claim t2 (Human/Agent parity).
	ownerClaim, err := svc.ClaimTask(ctx, owner, t2.ID, false)
	if err != nil || ownerClaim.Task.AssigneeMemberID != owner.ID {
		t.Fatalf("owner claim t2 failed: %+v err=%v", ownerClaim, err)
	}

	// Owner posts in t1's independent conversation -> wakes Lin (who follows t1).
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: claimRes.Task.ConversationID,
		BodyMarkdown:   "Keep done_seq separate from following",
	}); err != nil {
		t.Fatalf("owner reply in task: %v", err)
	}

	// Lin tries to send in t1 WITHOUT reading owner's message -> Freshness Guard holds it!
	heldRes, err := svc.SendMessage(ctx, lin, SendMessageInput{
		ConversationID:   claimRes.Task.ConversationID,
		BodyMarkdown:     "Stale reply",
		EnforceFreshness: true,
	})
	if err != nil {
		t.Fatalf("freshness send err: %v", err)
	}
	if !heldRes.Held || len(heldRes.UnreadMessages) != 1 {
		t.Fatalf("expected held with 1 unread message, got %+v", heldRes)
	}

	// Now that Freshness Guard advanced Lin's read_seq, resending succeeds.
	okRes, err := svc.SendMessage(ctx, lin, SendMessageInput{
		ConversationID:   claimRes.Task.ConversationID,
		BodyMarkdown:     "Acknowledged, keeping done_seq separate",
		EnforceFreshness: true,
	})
	if err != nil || okRes.Held {
		t.Fatalf("expected resend after hold to succeed, got %+v err=%v", okRes, err)
	}

	// Agent assigning to another member without reason must fail.
	if _, err := svc.AssignTask(ctx, lin, AssignTaskInput{
		TaskID:           t1.ID,
		AssigneeMemberID: kira.ID,
	}); err == nil {
		t.Fatalf("expected error when agent assigns without reason")
	}

	// Agent assigning with reason succeeds, keeps status unchanged, and wakes Kira.
	assignRes, err := svc.AssignTask(ctx, lin, AssignTaskInput{
		TaskID:           t1.ID,
		AssigneeMemberID: kira.ID,
		Reason:           "Please review the schema",
	})
	if err != nil || assignRes.Task.AssigneeMemberID != kira.ID || assignRes.Task.Status != domain.TaskInProgress {
		t.Fatalf("assign failed: %+v err=%v", assignRes, err)
	}

	// Explicit status update to done and reopen back to in_progress.
	doneTask, err := svc.UpdateTaskStatus(ctx, kira, t1.ID, domain.TaskDone)
	if err != nil || doneTask.Status != domain.TaskDone {
		t.Fatalf("mark done failed: %+v err=%v", doneTask, err)
	}
	reopened, err := svc.UpdateTaskStatus(ctx, owner, t1.ID, domain.TaskInProgress)
	if err != nil || reopened.Status != domain.TaskInProgress {
		t.Fatalf("reopen failed: %+v err=%v", reopened, err)
	}
}

func TestPermissionsAndAttentionNoiseControl(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin",
		RoleText:    "Coordinator",
		ComputerID:  comp.ID,
		DriverKind:  domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Lin: %v", err)
	}

	// Without agent.create permission, Lin cannot create child agents.
	_, err = svc.CreateAgent(ctx, lin, CreateAgentInput{
		DisplayName: "Sora",
		RoleText:    "Helper",
		ComputerID:  comp.ID,
		DriverKind:  domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	var domErr *domain.Error
	if !errors.As(err, &domErr) || domErr.Code != domain.CodePermissionDenied {
		t.Fatalf("expected permission_denied, got %v", err)
	}

	// Grant agent.create -> Lin creates Sora and emits an Action Message in #general.
	if err := svc.SetMemberPermission(ctx, owner, lin.ID, domain.PermAgentCreate, true); err != nil {
		t.Fatalf("grant permission: %v", err)
	}
	convs, _ := svc.ListConversations(ctx, owner)
	generalID := convs[0].ID

	sora, err := svc.CreateAgent(ctx, lin, CreateAgentInput{
		DisplayName: "Sora",
		RoleText:    "Helper",
		ComputerID:  comp.ID,
		DriverKind:  domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
		SourceConversationID: generalID,
	})
	if err != nil || sora.DisplayName != "Sora" {
		t.Fatalf("expected Lin to create Sora, err=%v", err)
	}

	// Verify channel notification defaults:
	// Humans default to notify_level = all; Agents default to notify_level = mentions.
	if _, err := svc.SendMessage(ctx, lin, SendMessageInput{
		ConversationID: generalID,
		BodyMarkdown:   "Routine background update",
	}); err != nil {
		t.Fatalf("send plain message: %v", err)
	}
	needsMe, err := svc.ListInbox(ctx, owner, "needs_me")
	if err != nil || len(needsMe) != 1 || needsMe[0].Reason != "channel" {
		t.Fatalf("expected 1 channel needs_me item for human default notify_level=all, got %+v err=%v", needsMe, err)
	}
	// Agent default remains mentions: plain message from owner does NOT enter lin's needs_me.
	if err := svc.MarkDone(ctx, owner, generalID); err != nil {
		t.Fatalf("mark done: %v", err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: generalID,
		BodyMarkdown:   "Owner note without mention",
	}); err != nil {
		t.Fatalf("send owner message: %v", err)
	}
	agentNeedsMe, err := svc.ListInbox(ctx, lin, "needs_me")
	if err != nil || len(agentNeedsMe) != 0 {
		t.Fatalf("expected 0 needs_me items for agent default notify_level=mentions, got %+v err=%v", agentNeedsMe, err)
	}

	// Switching human to mentions suppresses unmentioned channel messages while preserving @mentions.
	if err := svc.SetNotifyLevel(ctx, owner, generalID, domain.NotifyMentions); err != nil {
		t.Fatalf("set notify mentions: %v", err)
	}
	if _, err := svc.SendMessage(ctx, lin, SendMessageInput{
		ConversationID: generalID,
		BodyMarkdown:   "Another routine update",
	}); err != nil {
		t.Fatalf("send second plain message: %v", err)
	}
	needsMe, err = svc.ListInbox(ctx, owner, "needs_me")
	if err != nil {
		t.Fatalf("list inbox needs_me: %v", err)
	}
	if len(needsMe) != 0 {
		t.Fatalf("expected 0 needs_me items after switching human to mentions, got %+v", needsMe)
	}

	// Mentioning @Lisi enters needs_me inbox; MarkDone clears it cleanly.
	if _, err := svc.SendMessage(ctx, lin, SendMessageInput{
		ConversationID: generalID,
		BodyMarkdown:   "@Lisi ready for sign-off",
	}); err != nil {
		t.Fatalf("send mention: %v", err)
	}
	needsMe, err = svc.ListInbox(ctx, owner, "needs_me")
	if err != nil || len(needsMe) != 1 || needsMe[0].Reason != "mention" {
		t.Fatalf("expected 1 mention inbox item, got %+v err=%v", needsMe, err)
	}
	if want := "#" + convs[0].Slug; needsMe[0].Target != want {
		t.Fatalf("inbox target = %q, want %q", needsMe[0].Target, want)
	}
	if err := svc.MarkDone(ctx, owner, generalID); err != nil {
		t.Fatalf("mark done: %v", err)
	}
	needsMe, err = svc.ListInbox(ctx, owner, "needs_me")
	if err != nil || len(needsMe) != 0 {
		t.Fatalf("expected 0 inbox items after MarkDone, got %+v err=%v", needsMe, err)
	}
}

var testBuiltinConfig = domain.DriverConfig{BaseURL: "http://127.0.0.1:1/v1", Model: "test-model"}

func TestListMessagesReportsViewerFollowing(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	root, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: convs[0].ID, BodyMarkdown: "root"})
	if err != nil {
		t.Fatalf("send root: %v", err)
	}
	reply, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: convs[0].ID, ReplyToMessageID: root.Message.ID, BodyMarkdown: "reply"})
	if err != nil {
		t.Fatalf("send reply: %v", err)
	}
	threadID := reply.Message.ConversationID

	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: threadID})
	if err != nil || !page.Following {
		t.Fatalf("replying must follow the thread: page.Following=%v err=%v", page.Following, err)
	}
	if err := svc.SetFollowing(ctx, owner, threadID, false); err != nil {
		t.Fatalf("unfollow: %v", err)
	}
	page, err = svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: threadID})
	if err != nil || page.Following {
		t.Fatalf("unfollow must be reflected: page.Following=%v err=%v", page.Following, err)
	}
}

func TestListMessagesTailPagination(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	convID := convs[0].ID
	for i := 1; i <= 5; i++ {
		if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
			ConversationID: convID,
			BodyMarkdown:   "msg",
		}); err != nil {
			t.Fatalf("send %d: %v", i, err)
		}
	}
	// System activity must not consume the visible page window or has_more.
	for i := 0; i < 3; i++ {
		if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
			_, err := insertMessageAtTx(ctx, tx, convID, owner, domain.MessageKindSystem, "system activity", "", "{}", false, nil, time.Now().UTC())
			return err
		}); err != nil {
			t.Fatalf("insert system message: %v", err)
		}
	}

	latest, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: convID, Latest: true, Limit: 2})
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if !latest.HasMore || len(latest.Messages) != 5 || latest.Messages[0].Seq != 4 || latest.Messages[1].Seq != 5 {
		t.Fatalf("expected seqs [4,5] plus trailing system activity, has_more=true, got %d msgs has_more=%v", len(latest.Messages), latest.HasMore)
	}
	if latest.Messages[2].Kind != domain.MessageKindSystem || latest.Messages[4].Seq != 8 {
		t.Fatalf("expected trailing system messages to ride along, got %+v", latest.Messages)
	}

	prev, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: convID, BeforeSeq: 4, Limit: 2})
	if err != nil {
		t.Fatalf("before 4: %v", err)
	}
	if !prev.HasMore || len(prev.Messages) != 2 || prev.Messages[0].Seq != 2 || prev.Messages[1].Seq != 3 {
		t.Fatalf("expected seqs [2,3] has_more=true, got %d msgs has_more=%v", len(prev.Messages), prev.HasMore)
	}

	oldest, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: convID, BeforeSeq: 2, Limit: 2})
	if err != nil {
		t.Fatalf("before 2: %v", err)
	}
	if oldest.HasMore || len(oldest.Messages) != 1 || oldest.Messages[0].Seq != 1 {
		t.Fatalf("expected seq [1] has_more=false, got %d msgs has_more=%v", len(oldest.Messages), oldest.HasMore)
	}
}

func TestListMessagesTailKeepsSystemOnlyActivity(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	convID := convs[0].ID
	for i := 0; i < 3; i++ {
		if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
			_, err := insertMessageAtTx(ctx, tx, convID, owner, domain.MessageKindSystem, "system activity", "", "{}", false, nil, time.Now().UTC())
			return err
		}); err != nil {
			t.Fatalf("insert system message: %v", err)
		}
	}
	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: convID, Latest: true, Limit: 2})
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if page.HasMore || len(page.Messages) != 2 || page.Messages[0].Kind != domain.MessageKindSystem {
		t.Fatalf("expected latest system activity without has_more, got %+v has_more=%v", page.Messages, page.HasMore)
	}
}

func TestSendMessageReportsWokenCount(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	_, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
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

	silent, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: convID, BodyMarkdown: "nobody mentioned"})
	if err != nil {
		t.Fatalf("silent send: %v", err)
	}
	if silent.WokenCount != 0 {
		t.Fatalf("expected woken_count=0 without mention, got %d", silent.WokenCount)
	}

	mentioned, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: convID, BodyMarkdown: "ping @Lin"})
	if err != nil {
		t.Fatalf("mentioned send: %v", err)
	}
	if mentioned.WokenCount != 1 {
		t.Fatalf("expected woken_count=1 with @Lin, got %d", mentioned.WokenCount)
	}
}

func TestListConversationsMentionCountIncludesMentionAll(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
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

	// Owner sends @all: author should not see self-mention in MentionCount.
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{ConversationID: convID, BodyMarkdown: "heads up @all"}); err != nil {
		t.Fatalf("owner @all: %v", err)
	}
	// Agent sends @all, direct @Lisi, and combined @all + @Lisi (must not double count).
	if _, err := svc.SendMessage(ctx, lin, SendMessageInput{ConversationID: convID, BodyMarkdown: "announcement @all"}); err != nil {
		t.Fatalf("agent @all: %v", err)
	}
	if _, err := svc.SendMessage(ctx, lin, SendMessageInput{ConversationID: convID, BodyMarkdown: "ping @Lisi"}); err != nil {
		t.Fatalf("agent @Lisi: %v", err)
	}
	if _, err := svc.SendMessage(ctx, lin, SendMessageInput{ConversationID: convID, BodyMarkdown: "both @all and @Lisi"}); err != nil {
		t.Fatalf("agent @all + @Lisi: %v", err)
	}

	convs, err = svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations after send: %v", err)
	}
	if convs[0].UnreadCount != 3 {
		t.Fatalf("expected unread_count=3, got %d", convs[0].UnreadCount)
	}
	if convs[0].MentionCount != 3 {
		t.Fatalf("expected mention_count=3 (including @all without double count), got %d", convs[0].MentionCount)
	}
}

func TestDeleteComputerLifecycle(t *testing.T) {
	svc, spy, sp, owner, comp := setupTestService(t)
	ctx := context.Background()

	// Pair a second computer owned by owner so we also have its raw token to verify revocation.
	var ownerUserID string
	if err := svc.Store().ReadDB().QueryRowContext(ctx, `SELECT user_id FROM members WHERE id = ?`, owner.ID).Scan(&ownerUserID); err != nil {
		t.Fatalf("query owner user id: %v", err)
	}
	extra, rawToken, err := svc.PairComputerDirect(ctx, ownerUserID, "Extra Mac", "extra.local", "macos")
	if err != nil {
		t.Fatalf("pair extra computer: %v", err)
	}
	if _, err := svc.SetComputerStatus(ctx, extra.ID, "online", nil); err != nil {
		t.Fatalf("mark extra online: %v", err)
	}

	// Host an active agent on extra: deletion must be refused with CodeConflict.
	agent, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Runner",
		RoleText:     "Helper",
		ComputerID:   extra.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	requireCode(t, svc.DeleteComputer(ctx, owner, extra.ID), domain.CodeConflict)

	// Another account's admin in the same space cannot delete owner's computer.
	otherAuth, err := svc.Register(ctx, "bob@example.com", "secretpass", "Bob")
	if err != nil {
		t.Fatalf("register bob: %v", err)
	}
	if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(
			`INSERT INTO members (id, space_id, user_id, kind, display_name, access_level, created_at) VALUES ('m-bob', ?, ?, 'human', 'Bob', 'admin', ?)`,
			sp.ID, otherAuth.User.ID, store.FormatTime(time.Now().UTC()),
		)
		return err
	}); err != nil {
		t.Fatalf("add bob: %v", err)
	}
	bob, err := loadMember(ctx, svc.store.ReadDB(), "m-bob")
	if err != nil {
		t.Fatalf("load bob: %v", err)
	}
	requireCode(t, svc.DeleteComputer(ctx, bob, comp.ID), domain.CodePermissionDenied)

	// Retire the agent on extra; now owner can delete extra even though a retired agent references it.
	if err := svc.RetireAgent(ctx, owner, agent.ID); err != nil {
		t.Fatalf("retire agent: %v", err)
	}
	if err := svc.DeleteComputer(ctx, owner, extra.ID); err != nil {
		t.Fatalf("delete computer after retire: %v", err)
	}

	// Token is revoked, status updates fail, ListComputers hides it, and WS disconnect was triggered.
	_, err = svc.AuthenticateComputer(ctx, rawToken)
	requireCode(t, err, domain.CodeUnauthenticated)
	_, err = svc.SetComputerStatus(ctx, extra.ID, "online", nil)
	requireCode(t, err, domain.CodeNotFound)
	comps, err := svc.ListComputers(ctx, sp.ID)
	if err != nil {
		t.Fatalf("list computers: %v", err)
	}
	for _, c := range comps {
		if c.ID == extra.ID {
			t.Fatalf("deleted computer still returned by ListComputers")
		}
	}
	spy.mu.Lock()
	disconnected := append([]string(nil), spy.disconnected...)
	spy.mu.Unlock()
	if len(disconnected) != 1 || disconnected[0] != extra.ID {
		t.Fatalf("expected DisconnectComputer(%s), got %v", extra.ID, disconnected)
	}
	requireCode(t, svc.DeleteComputer(ctx, owner, extra.ID), domain.CodeNotFound)
}
