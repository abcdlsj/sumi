package app

import (
	"context"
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
	if updated.Slug != newSlug || updated.Kind != domain.ConversationPrivate || updated.Topic != newTopic {
		t.Fatalf("unexpected updated channel: %+v", updated)
	}

	// Switch back to public.
	pub := domain.ConversationPublic
	updated, err = svc.UpdateChannel(ctx, owner, ch.ID, UpdateChannelInput{Kind: &pub})
	if err != nil {
		t.Fatalf("make public: %v", err)
	}
	if updated.Kind != domain.ConversationPublic || updated.Slug != newSlug {
		t.Fatalf("unexpected after make public: %+v", updated)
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
