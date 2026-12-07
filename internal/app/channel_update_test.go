package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestUpdateChannelRenameVisibilityAndGuards(t *testing.T) {
	svc, _, space, owner, _ := setupTestService(t)
	ctx := context.Background()

	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug:  "eng",
		Kind:  domain.ConversationPublic,
		Topic: "Initial topic",
	})
	if err != nil {
		t.Fatalf("create channel: %v", err)
	}
	other, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug: "design",
		Kind: domain.ConversationPublic,
	})
	if err != nil {
		t.Fatalf("create second channel: %v", err)
	}

	// Rename + make private + update topic.
	newSlug := "eng_core"
	priv := domain.ConversationPrivate
	newTopic := "Core engineering"
	updated, err := svc.UpdateChannel(ctx, owner, ch.ID, UpdateChannelInput{
		Slug:  &newSlug,
		Kind:  &priv,
		Topic: &newTopic,
	})
	if err != nil {
		t.Fatalf("update channel: %v", err)
	}
	if updated.Slug != newSlug || updated.PreviousSlug != "eng" || updated.Kind != domain.ConversationPrivate || updated.Topic != newTopic {
		t.Fatalf("unexpected updated channel: %+v", updated)
	}

	// Verify channel_renamed action message was recorded in the channel.
	msgList, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: ch.ID})
	if err != nil {
		t.Fatalf("list channel messages: %v", err)
	}
	var renameNotices int
	for _, m := range msgList.Messages {
		if m.Kind == domain.MessageKindAction && m.ActionKind == domain.ActionChannelRenamed {
			renameNotices++
			var p map[string]string
			if err := json.Unmarshal([]byte(m.PayloadJSON), &p); err != nil {
				t.Fatalf("unmarshal channel_renamed payload: %v", err)
			}
			if p["from_slug"] != "eng" || p["to_slug"] != newSlug {
				t.Fatalf("unexpected channel_renamed payload: %+v", p)
			}
		}
	}
	if renameNotices != 1 {
		t.Fatalf("expected 1 channel_renamed action message, got %d", renameNotices)
	}

	// Switch back to public (no rename -> preserves previous_slug and does not add another rename notice).
	pub := domain.ConversationPublic
	updated, err = svc.UpdateChannel(ctx, owner, ch.ID, UpdateChannelInput{Kind: &pub})
	if err != nil {
		t.Fatalf("make public: %v", err)
	}
	if updated.Kind != domain.ConversationPublic || updated.Slug != newSlug || updated.PreviousSlug != "eng" {
		t.Fatalf("unexpected after make public: %+v", updated)
	}

	// Reusing the old slug on a new channel clears the stale previous_slug on the renamed channel.
	reused, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "eng", Kind: domain.ConversationPublic})
	if err != nil {
		t.Fatalf("create channel with reused slug: %v", err)
	}
	listed, err := svc.ListConversations(ctx, owner)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	for _, c := range listed {
		if c.ID == ch.ID && c.PreviousSlug != "" {
			t.Fatalf("expected stale previous_slug cleared after %s claimed #eng, got %q", reused.ID, c.PreviousSlug)
		}
	}

	// Duplicate slug must return conflict.
	dupSlug := other.Slug
	if _, err := svc.UpdateChannel(ctx, owner, ch.ID, UpdateChannelInput{Slug: &dupSlug}); err == nil {
		t.Fatalf("expected conflict on duplicate slug")
	} else {
		var appErr *domain.Error
		if !errors.As(err, &appErr) || appErr.Code != domain.CodeConflict {
			t.Fatalf("expected conflict error, got %v", err)
		}
	}

	// #general cannot be renamed or made private.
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
		t.Fatalf("missing #general in space %s", space.Slug)
	}
	renamedGen := "lobby"
	if _, err := svc.UpdateChannel(ctx, owner, generalID, UpdateChannelInput{Slug: &renamedGen}); err == nil {
		t.Fatalf("expected error renaming #general")
	}
	if _, err := svc.UpdateChannel(ctx, owner, generalID, UpdateChannelInput{Kind: &priv}); err == nil {
		t.Fatalf("expected error making #general private")
	}

	// Archived channel cannot be updated.
	if _, err := svc.ArchiveChannel(ctx, owner, ch.ID); err != nil {
		t.Fatalf("archive channel: %v", err)
	}
	anotherSlug := "eng_v2"
	if _, err := svc.UpdateChannel(ctx, owner, ch.ID, UpdateChannelInput{Slug: &anotherSlug}); err == nil {
		t.Fatalf("expected error updating archived channel")
	}

	// Regular member cannot update channels.
	member := domain.Member{ID: "m-regular", SpaceID: space.ID, Kind: domain.MemberKindHuman, AccessLevel: domain.AccessMember}
	if _, err := svc.UpdateChannel(ctx, member, other.ID, UpdateChannelInput{Kind: &priv}); err == nil {
		t.Fatalf("expected permission denied for non-admin")
	} else {
		var appErr *domain.Error
		if !errors.As(err, &appErr) || appErr.Code != domain.CodePermissionDenied {
			t.Fatalf("expected permission_denied, got %v", err)
		}
	}
}

func TestSetConversationPinned(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()

	chZ, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "zebra", Kind: domain.ConversationPublic})
	if err != nil {
		t.Fatalf("create #zebra: %v", err)
	}
	chPriv, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "secret", Kind: domain.ConversationPrivate})
	if err != nil {
		t.Fatalf("create #secret: %v", err)
	}

	// Pin #secret (private) and verify it sorts first ahead of #general and #zebra.
	if err := svc.SetConversationPinned(ctx, owner, chPriv.ID, true); err != nil {
		t.Fatalf("pin #secret: %v", err)
	}
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	if len(convs) < 3 || convs[0].ID != chPriv.ID || !convs[0].Pinned {
		t.Fatalf("expected pinned #secret first, got %+v", convs)
	}

	// Pin #zebra as well; both should be pinned, #secret before #zebra by pinned_at.
	if err := svc.SetConversationPinned(ctx, owner, chZ.ID, true); err != nil {
		t.Fatalf("pin #zebra: %v", err)
	}
	convs, err = svc.ListConversations(ctx, owner)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	if !convs[0].Pinned || !convs[1].Pinned || convs[2].Pinned {
		t.Fatalf("expected two pinned channels followed by unpinned, got %+v", convs)
	}

	// Unpin #secret and verify #zebra is now first.
	if err := svc.SetConversationPinned(ctx, owner, chPriv.ID, false); err != nil {
		t.Fatalf("unpin #secret: %v", err)
	}
	convs, err = svc.ListConversations(ctx, owner)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	if convs[0].ID != chZ.ID || !convs[0].Pinned {
		t.Fatalf("expected #zebra first after unpinning #secret, got %+v", convs)
	}

	// Archived channel cannot be pinned.
	if _, err := svc.ArchiveChannel(ctx, owner, chPriv.ID); err != nil {
		t.Fatalf("archive #secret: %v", err)
	}
	if err := svc.SetConversationPinned(ctx, owner, chPriv.ID, true); err == nil {
		t.Fatalf("expected error pinning archived channel")
	}
}
