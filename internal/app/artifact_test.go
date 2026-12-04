package app

import (
	"context"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestArtifactLifecycleVersionsAndPin(t *testing.T) {
	svc, _, space, owner, _ := setupTestService(t)
	ctx := context.Background()

	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	generalID := convs[0].ID

	// Create artifact with auto-derived slug and summary.
	art, err := svc.CreateArtifact(ctx, owner, CreateArtifactInput{
		Title:        "Sumi UI Guidelines",
		BodyMarkdown: "# Core Rules\n\nReuse existing tokens and components without inventing parallel styles.",
		ChannelID:    generalID,
	})
	if err != nil {
		t.Fatalf("CreateArtifact: %v", err)
	}
	if art.Slug != "sumi-ui-guidelines" {
		t.Fatalf("expected slug sumi-ui-guidelines, got %q", art.Slug)
	}
	if art.CurrentVersion != 1 {
		t.Fatalf("expected v1, got v%d", art.CurrentVersion)
	}
	if art.Summary == "" {
		t.Fatalf("expected auto-derived summary")
	}

	// Pinning alone must not bump CurrentVersion.
	pinTrue := true
	pinned, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID: art.ID,
		Pinned:     &pinTrue,
	})
	if err != nil {
		t.Fatalf("pin artifact: %v", err)
	}
	if !pinned.Pinned || pinned.CurrentVersion != 1 {
		t.Fatalf("expected pinned=true and v1, got pinned=%v v%d", pinned.Pinned, pinned.CurrentVersion)
	}

	// Updating body bumps to v2 and records revision.
	bodyV2 := "# Core Rules\n\nReuse existing tokens. Keep copy direct."
	v2, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID:      art.Slug,
		BodyMarkdown:    &bodyV2,
		ChangeNote:      "Tighten copy rule",
		ExpectedVersion: 1,
	})
	if err != nil {
		t.Fatalf("update to v2: %v", err)
	}
	if v2.CurrentVersion != 2 {
		t.Fatalf("expected v2, got v%d", v2.CurrentVersion)
	}

	// Stale ExpectedVersion must fail with conflict.
	bodyStale := "stale"
	if _, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID:      art.ID,
		BodyMarkdown:    &bodyStale,
		ExpectedVersion: 1,
	}); err == nil {
		t.Fatalf("expected version conflict error")
	}

	revs, err := svc.ListArtifactRevisions(ctx, owner, art.ID)
	if err != nil {
		t.Fatalf("ListArtifactRevisions: %v", err)
	}
	if len(revs) != 2 || revs[0].Version != 2 || revs[1].Version != 1 {
		t.Fatalf("unexpected revisions: %+v", revs)
	}
	if revs[0].ChangeNote != "Tighten copy rule" {
		t.Fatalf("unexpected change note: %q", revs[0].ChangeNote)
	}

	// Share artifact to #general.
	msg, err := svc.ShareArtifact(ctx, owner, art.Slug, generalID, "Updated guidelines:")
	if err != nil {
		t.Fatalf("ShareArtifact: %v", err)
	}
	if msg.ActionKind != domain.ActionArtifactRef {
		t.Fatalf("expected action_kind=artifact_ref, got %q", msg.ActionKind)
	}
	if msg.SpaceID != space.ID {
		t.Fatalf("unexpected space id")
	}
}

func TestArtifactPrivateChannelIsolationAndComments(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	// Create an agent member (not in private channel).
	agent, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Ink",
		RoleText:    "Engineer",
		ComputerID:  comp.ID,
		DriverKind:  domain.DriverBuiltin,
		DriverConfig: domain.DriverConfig{
			BaseURL: "https://api.example.com",
			Model:   "test-model",
			APIKey:  "sk-test",
		},
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	convs, _ := svc.ListConversations(ctx, owner)
	generalID := convs[0].ID

	privCh, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug: "secret-plan",
		Kind: domain.ConversationPrivate,
	})
	if err != nil {
		t.Fatalf("create private channel: %v", err)
	}

	privArt, err := svc.CreateArtifact(ctx, owner, CreateArtifactInput{
		Slug:         "secret-rfc",
		Title:        "Secret RFC",
		BodyMarkdown: "Private roadmap details",
		ChannelID:    privCh.ID,
	})
	if err != nil {
		t.Fatalf("create private artifact: %v", err)
	}

	// Agent cannot read or list private-channel artifact.
	if _, err := svc.GetArtifact(ctx, agent, privArt.Slug); err == nil {
		t.Fatalf("expected agent to be denied access to private channel artifact")
	}
	agentArts, err := svc.ListArtifacts(ctx, agent, ListArtifactsFilter{})
	if err != nil {
		t.Fatalf("ListArtifacts for agent: %v", err)
	}
	if len(agentArts) != 0 {
		t.Fatalf("expected 0 artifacts for agent, got %d", len(agentArts))
	}

	// Owner cannot share private-channel artifact into #general.
	if _, err := svc.ShareArtifact(ctx, owner, privArt.Slug, generalID, "leaking"); err == nil {
		t.Fatalf("expected sharing private artifact to #general to fail")
	}

	// Space-wide artifact created by agent is visible to both and comments wake creator.
	spaceArt, err := svc.CreateArtifact(ctx, agent, CreateArtifactInput{
		Slug:         "design-taste",
		Title:        "Design Taste",
		BodyMarkdown: "Keep interfaces calm and structured.",
		Pinned:       true,
	})
	if err != nil {
		t.Fatalf("agent create space-wide artifact: %v", err)
	}

	// Owner ensures conversation and posts a comment.
	spaceArt, err = svc.EnsureArtifactConversation(ctx, owner, spaceArt.ID)
	if err != nil {
		t.Fatalf("EnsureArtifactConversation: %v", err)
	}
	if spaceArt.ConversationID == "" {
		t.Fatalf("expected conversation_id to be materialized")
	}

	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: spaceArt.ConversationID,
		BodyMarkdown:   "Looks great, let's add a diff section.",
	}); err != nil {
		t.Fatalf("comment on artifact: %v", err)
	}

	// Agent must receive a wake frame for the artifact comment.
	spy.mu.Lock()
	woke := false
	for _, w := range spy.wakes {
		if w.AgentMemberID == agent.ID && w.ConversationID == spaceArt.ConversationID {
			woke = true
		}
	}
	spy.mu.Unlock()
	if !woke {
		t.Fatalf("expected agent creator to be woken on artifact comment")
	}

	// Agent's inbox must show the artifact comment with target artifact:design-taste.
	inbox, err := svc.ListInbox(ctx, agent, "needs_me")
	if err != nil {
		t.Fatalf("ListInbox: %v", err)
	}
	found := false
	for _, item := range inbox {
		if item.Kind == domain.ConversationArtifact && item.Target == "artifact:design-taste" {
			found = true
			if item.Reason != "artifact" {
				t.Fatalf("expected reason=artifact, got %q", item.Reason)
			}
		}
	}
	if !found {
		t.Fatalf("expected artifact:design-taste in agent needs_me inbox, got %+v", inbox)
	}

	// Deleting private channel cleans up its artifacts.
	if err := svc.DeleteChannel(ctx, owner, privCh.ID); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}
	if _, err := svc.GetArtifact(ctx, owner, privArt.ID); err == nil {
		t.Fatalf("expected private channel artifact to be deleted with channel")
	}
}
