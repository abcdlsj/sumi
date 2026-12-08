package app

import (
	"context"
	"errors"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestChannelMembershipIsExplicitForAgents(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Lin",
		RoleText:     "Engineer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Lin: %v", err)
	}
	kira, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Kira",
		RoleText:     "Reviewer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Kira: %v", err)
	}

	// New public channel with only Lin invited must NOT include Kira.
	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug:      "design",
		Kind:      domain.ConversationPublic,
		MemberIDs: []string{lin.ID},
	})
	if err != nil {
		t.Fatalf("create channel: %v", err)
	}

	members, err := svc.ListConversationMembers(ctx, owner, ch.ID)
	if err != nil {
		t.Fatalf("list members: %v", err)
	}
	if len(members) != 2 {
		t.Fatalf("expected 2 members (owner + Lin), got %d: %+v", len(members), members)
	}

	// Kira cannot list, read, or wake from #design before being invited.
	kiraConvs, err := svc.ListConversations(ctx, kira)
	if err != nil {
		t.Fatalf("kira list convs: %v", err)
	}
	for _, c := range kiraConvs {
		if c.ID == ch.ID {
			t.Fatalf("uninvited agent Kira should not see #design in conversations")
		}
	}
	if _, err := svc.ListMessages(ctx, kira, ListMessagesInput{ConversationID: ch.ID}); err == nil {
		t.Fatalf("uninvited agent Kira should not read #design")
	} else {
		var de *domain.Error
		if !errors.As(err, &de) || de.Code != domain.CodePermissionDenied {
			t.Fatalf("want permission_denied, got %v", err)
		}
	}

	// @all and @Kira in #design must wake only Lin, not Kira.
	spy.mu.Lock()
	spy.wakes = nil
	spy.mu.Unlock()
	res, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: ch.ID,
		BodyMarkdown:   "Hey @all and @Kira",
	})
	if err != nil {
		t.Fatalf("send: %v", err)
	}
	if res.WokenCount != 1 {
		t.Fatalf("expected woken_count=1 (only Lin), got %d", res.WokenCount)
	}
	spy.mu.Lock()
	if len(spy.wakes) != 1 || spy.wakes[0].AgentMemberID != lin.ID {
		t.Fatalf("expected only Lin woken, got %+v", spy.wakes)
	}
	spy.mu.Unlock()

	// Inviting Kira grants access, emits a single join action message, and enables wakes.
	if err := svc.InviteToChannel(ctx, owner, ch.ID, kira.ID); err != nil {
		t.Fatalf("invite Kira: %v", err)
	}
	// Re-inviting an already-present member is a no-op and must not duplicate the join notice.
	if err := svc.InviteToChannel(ctx, owner, ch.ID, kira.ID); err != nil {
		t.Fatalf("re-invite Kira: %v", err)
	}
	listed, err := svc.ListMessages(ctx, kira, ListMessagesInput{ConversationID: ch.ID})
	if err != nil {
		t.Fatalf("invited Kira should read #design: %v", err)
	}
	var joinNotices int
	for _, m := range listed.Messages {
		if m.Kind == domain.MessageKindAction && m.ActionKind == domain.ActionChannelMemberJoined {
			joinNotices++
		}
	}
	if joinNotices != 1 {
		t.Fatalf("expected 1 channel_member_joined action message, got %d", joinNotices)
	}
	spy.mu.Lock()
	spy.wakes = nil
	spy.mu.Unlock()
	res2, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: ch.ID,
		BodyMarkdown:   "Welcome @Kira",
	})
	if err != nil || res2.WokenCount != 2 {
		t.Fatalf("expected Kira (mention) and Lin (default channel_all) woken after invite: res=%+v err=%v", res2, err)
	}
	spy.mu.Lock()
	var kiraWoken, linWoken bool
	for _, w := range spy.wakes {
		if w.AgentMemberID == kira.ID && w.Reason == "mention" {
			kiraWoken = true
		}
		if w.AgentMemberID == lin.ID && w.Reason == "channel_all" {
			linWoken = true
		}
	}
	spy.mu.Unlock()
	if !kiraWoken || !linWoken {
		t.Fatalf("expected Kira (mention) and Lin (channel_all) woken, got kira=%v lin=%v", kiraWoken, linWoken)
	}

	// Removing Kira revokes access again.
	if err := svc.RemoveFromChannel(ctx, owner, ch.ID, kira.ID); err != nil {
		t.Fatalf("remove Kira: %v", err)
	}
	if _, err := svc.ListMessages(ctx, kira, ListMessagesInput{ConversationID: ch.ID}); err == nil {
		t.Fatalf("removed agent Kira should lose access to #design")
	}
}

func TestCreateAgentGrantsDefaultChannelPermissions(t *testing.T) {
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
		t.Fatalf("create Lin: %v", err)
	}
	kira, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Kira",
		RoleText:     "Reviewer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Kira: %v", err)
	}

	// Newly created agents can create channels and manage channel members by default.
	ch, err := svc.CreateChannel(ctx, lin, CreateChannelInput{
		Slug: "sdk_design",
		Kind: domain.ConversationPublic,
	})
	if err != nil {
		t.Fatalf("new agent should have channel.create by default: %v", err)
	}
	if err := svc.InviteToChannel(ctx, lin, ch.ID, kira.ID); err != nil {
		t.Fatalf("new agent should have channel.manage_members by default: %v", err)
	}
	if err := svc.RemoveFromChannel(ctx, lin, ch.ID, kira.ID); err != nil {
		t.Fatalf("new agent should remove member with default channel.manage_members: %v", err)
	}

	// agent.create remains off by default.
	if _, err := svc.CreateAgent(ctx, lin, CreateAgentInput{
		DisplayName:  "Unauthorized",
		RoleText:     "Engineer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	}); err == nil {
		t.Fatalf("agent.create must not be granted by default")
	}

	// Revoking either default permission denies the action again.
	if err := svc.SetMemberPermission(ctx, owner, lin.ID, domain.PermChannelCreate, false); err != nil {
		t.Fatalf("revoke channel.create: %v", err)
	}
	if _, err := svc.CreateChannel(ctx, lin, CreateChannelInput{
		Slug: "blocked",
		Kind: domain.ConversationPublic,
	}); err == nil {
		t.Fatalf("revoked channel.create should deny channel creation")
	}
	if err := svc.SetMemberPermission(ctx, owner, lin.ID, domain.PermChannelManageMembers, false); err != nil {
		t.Fatalf("revoke channel.manage_members: %v", err)
	}
	if err := svc.InviteToChannel(ctx, lin, ch.ID, kira.ID); err == nil {
		t.Fatalf("revoked channel.manage_members should deny inviting members")
	}
}

func TestAgentChannelNotifyDefaultsFirstVisitAndMemberManagement(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	convs, err := svc.ListConversations(ctx, owner)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	var generalID string
	for _, c := range convs {
		if c.Slug == "general" {
			generalID = c.ID
			break
		}
	}
	if generalID == "" {
		t.Fatalf("expected #general conversation")
	}

	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Lin",
		RoleText:     "Engineer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create Lin: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug:      "workspace",
		Kind:      domain.ConversationPrivate,
		MemberIDs: []string{lin.ID},
	})
	if err != nil {
		t.Fatalf("create #workspace: %v", err)
	}

	// #general defaults to mentions for agents; non-#general channels default to all.
	genMembers, err := svc.ListConversationMembers(ctx, owner, generalID)
	if err != nil {
		t.Fatalf("list #general members: %v", err)
	}
	for _, m := range genMembers {
		if m.ID == lin.ID && m.NotifyLevel != domain.NotifyMentions {
			t.Fatalf("expected Lin in #general to default to mentions, got %q", m.NotifyLevel)
		}
	}
	wsMembers, err := svc.ListConversationMembers(ctx, owner, ch.ID)
	if err != nil {
		t.Fatalf("list #workspace members: %v", err)
	}
	for _, m := range wsMembers {
		if m.ID == lin.ID && m.NotifyLevel != domain.NotifyAll {
			t.Fatalf("expected Lin in #workspace to default to all, got %q", m.NotifyLevel)
		}
	}

	// Sending a message in #workspace wakes Lin via default notify=all and marks FirstVisit=true until read.
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: ch.ID,
		BodyMarkdown:   "hello workspace",
	}); err != nil {
		t.Fatalf("send to #workspace: %v", err)
	}
	inbox, err := svc.ListInbox(ctx, lin, "needs_me")
	if err != nil {
		t.Fatalf("list inbox: %v", err)
	}
	if len(inbox) != 1 || inbox[0].ConversationID != ch.ID || inbox[0].NotifyLevel != domain.NotifyAll || !inbox[0].FirstVisit {
		t.Fatalf("expected first-visit notify=all inbox item for #workspace, got %+v", inbox)
	}

	// After Lin reads #workspace, FirstVisit is false on subsequent messages.
	if err := svc.MarkRead(ctx, lin, ch.ID, 0); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: ch.ID,
		BodyMarkdown:   "follow-up message",
	}); err != nil {
		t.Fatalf("send follow-up: %v", err)
	}
	inbox2, err := svc.ListInbox(ctx, lin, "needs_me")
	if err != nil {
		t.Fatalf("list inbox 2: %v", err)
	}
	if len(inbox2) != 1 || inbox2[0].FirstVisit {
		t.Fatalf("expected FirstVisit=false after first read, got %+v", inbox2)
	}

	// Owner can switch an agent's channel notify level directly from the Members panel.
	if err := svc.SetMemberNotifyLevel(ctx, owner, ch.ID, lin.ID, domain.NotifyMentions); err != nil {
		t.Fatalf("set member notify level: %v", err)
	}
	wsMembers2, err := svc.ListConversationMembers(ctx, owner, ch.ID)
	if err != nil {
		t.Fatalf("list #workspace members after update: %v", err)
	}
	for _, m := range wsMembers2 {
		if m.ID == lin.ID && m.NotifyLevel != domain.NotifyMentions {
			t.Fatalf("expected Lin notify level updated to mentions, got %q", m.NotifyLevel)
		}
	}
	// Changing another human's notify level is rejected.
	if err := svc.SetMemberNotifyLevel(ctx, lin, ch.ID, owner.ID, domain.NotifyMute); err == nil {
		t.Fatalf("expected changing human member notify level by another member to fail")
	}
}
