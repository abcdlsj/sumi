package app

import (
	"context"
	"errors"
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

func TestArtifactPartialEdits(t *testing.T) {
	ctx := context.Background()
	svc, _, _, owner, _ := setupTestService(t)

	art, err := svc.CreateArtifact(ctx, owner, CreateArtifactInput{
		Slug:         "chapter-1",
		Title:        "Chapter 1",
		BodyMarkdown: "The river ran cold.\nThe wind was sharp.\nThe river ran cold again.",
	})
	if err != nil {
		t.Fatalf("CreateArtifact: %v", err)
	}

	// Reject combining body_markdown and edits.
	body := "overwrite"
	if _, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID:   art.Slug,
		BodyMarkdown: &body,
		Edits:        []domain.ArtifactEdit{{OldText: "wind", NewText: "rain"}},
	}); err == nil {
		t.Fatalf("expected error when combining body_markdown and edits")
	}

	// Ambiguous match without replace_all must fail cleanly without modifying the artifact.
	if _, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID: art.Slug,
		Edits:      []domain.ArtifactEdit{{OldText: "The river ran cold", NewText: "The river froze"}},
	}); err == nil {
		t.Fatalf("expected conflict on ambiguous old_text")
	}

	// Missing old_text must fail atomically even if an earlier edit in the batch matched.
	if _, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID: art.Slug,
		Edits: []domain.ArtifactEdit{
			{OldText: "wind was sharp", NewText: "wind was calm"},
			{OldText: "does not exist", NewText: "nope"},
		},
	}); err == nil {
		t.Fatalf("expected conflict when second edit fails")
	}
	unchanged, err := svc.GetArtifact(ctx, owner, art.Slug)
	if err != nil {
		t.Fatalf("GetArtifact: %v", err)
	}
	if unchanged.CurrentVersion != 1 || unchanged.BodyMarkdown != art.BodyMarkdown {
		t.Fatalf("expected failed batch edit to leave artifact untouched, got v%d", unchanged.CurrentVersion)
	}

	// Valid multi-hunk edit including replace_all.
	updated, err := svc.UpdateArtifact(ctx, owner, UpdateArtifactInput{
		ArtifactID:      art.Slug,
		ExpectedVersion: 1,
		ChangeNote:      "tighten prose",
		Edits: []domain.ArtifactEdit{
			{OldText: "wind was sharp", NewText: "wind was biting"},
			{OldText: "The river ran cold", NewText: "The creek ran dark", ReplaceAll: true},
		},
	})
	if err != nil {
		t.Fatalf("UpdateArtifact edits: %v", err)
	}
	want := "The creek ran dark.\nThe wind was biting.\nThe creek ran dark again."
	if updated.CurrentVersion != 2 || updated.BodyMarkdown != want {
		t.Fatalf("unexpected patched artifact: v%d body=%q", updated.CurrentVersion, updated.BodyMarkdown)
	}
	revs, err := svc.ListArtifactRevisions(ctx, owner, art.Slug)
	if err != nil || len(revs) != 2 || revs[0].ChangeNote != "tighten prose" {
		t.Fatalf("expected 2 revisions with change note, got %d (%v)", len(revs), err)
	}
}

func TestArtifactInlineAnnotations(t *testing.T) {
	ctx := context.Background()
	svc, _, _, owner, comp := setupTestService(t)

	agent, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "EditorBot",
		RoleText:     "editor",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverACP,
		DriverConfig: domain.DriverConfig{Provider: "pi"},
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	art, err := svc.CreateArtifact(ctx, owner, CreateArtifactInput{
		Slug:         "draft-v1",
		Title:        "Draft v1",
		BodyMarkdown: "Opening paragraph. This phrasing feels stiff and robotic. Closing sentence.",
	})
	if err != nil {
		t.Fatalf("CreateArtifact: %v", err)
	}

	msg, err := svc.CreateArtifactAnnotation(ctx, owner, art.Slug, CreateArtifactAnnotationInput{
		Quote:        "This phrasing feels stiff and robotic.",
		BodyMarkdown: "@" + agent.DisplayName + " please make this more natural",
	})
	if err != nil {
		t.Fatalf("CreateArtifactAnnotation: %v", err)
	}
	if msg.ActionKind != domain.ActionArtifactAnnotation {
		t.Fatalf("expected action_kind=artifact_annotation, got %q", msg.ActionKind)
	}

	// Mention in annotation wakes the mentioned agent via standard Conversation inbox.
	inbox, err := svc.ListInbox(ctx, agent, "needs_me")
	if err != nil {
		t.Fatalf("ListInbox: %v", err)
	}
	woken := false
	for _, item := range inbox {
		if item.Kind == domain.ConversationArtifact && item.Target == "artifact:draft-v1" {
			woken = true
		}
	}
	if !woken {
		t.Fatalf("expected annotation @mention to wake EditorBot, got %+v", inbox)
	}

	// List open annotations: auto-derived prefix/suffix and anchored=true.
	listed, err := svc.ListArtifactAnnotations(ctx, agent, art.Slug, "open")
	if err != nil {
		t.Fatalf("ListArtifactAnnotations: %v", err)
	}
	if listed.OpenCount != 1 || listed.ResolvedCount != 0 || len(listed.Annotations) != 1 {
		t.Fatalf("unexpected open annotations: %+v", listed)
	}
	ann := listed.Annotations[0]
	if !ann.Anchored || ann.Annotation.Prefix != "Opening paragraph. " || ann.Annotation.Suffix != " Closing sentence." {
		t.Fatalf("unexpected anchor metadata: anchored=%v prefix=%q suffix=%q", ann.Anchored, ann.Annotation.Prefix, ann.Annotation.Suffix)
	}

	// Partial edit changes the annotated passage -> annotation becomes outdated (anchored=false).
	if _, err := svc.UpdateArtifact(ctx, agent, UpdateArtifactInput{
		ArtifactID: art.Slug,
		Edits: []domain.ArtifactEdit{{
			OldText: "This phrasing feels stiff and robotic.",
			NewText: "The line lands cleanly.",
		}},
		ChangeNote: "address annotation",
	}); err != nil {
		t.Fatalf("UpdateArtifact: %v", err)
	}
	afterEdit, err := svc.ListArtifactAnnotations(ctx, agent, art.Slug, "open")
	if err != nil {
		t.Fatalf("ListArtifactAnnotations after edit: %v", err)
	}
	if len(afterEdit.Annotations) != 1 || afterEdit.Annotations[0].Anchored {
		t.Fatalf("expected annotation to be unanchored after passage edit, got %+v", afterEdit.Annotations)
	}

	// Resolve and reopen.
	resolvedMsg, err := svc.ResolveArtifactAnnotation(ctx, agent, art.Slug, msg.ID, true)
	if err != nil {
		t.Fatalf("ResolveArtifactAnnotation(true): %v", err)
	}
	if resolvedMsg.ActionKind != domain.ActionArtifactAnnotation {
		t.Fatalf("unexpected action_kind after resolve: %q", resolvedMsg.ActionKind)
	}
	openOnly, err := svc.ListArtifactAnnotations(ctx, owner, art.Slug, "open")
	if err != nil || openOnly.OpenCount != 0 || openOnly.ResolvedCount != 1 || len(openOnly.Annotations) != 0 {
		t.Fatalf("expected 0 open, 1 resolved, got %+v (%v)", openOnly, err)
	}
	if _, err := svc.ResolveArtifactAnnotation(ctx, owner, art.Slug, msg.ID, false); err != nil {
		t.Fatalf("ResolveArtifactAnnotation(false): %v", err)
	}
	reopened, err := svc.ListArtifactAnnotations(ctx, owner, art.Slug, "open")
	if err != nil || reopened.OpenCount != 1 || len(reopened.Annotations) != 1 {
		t.Fatalf("expected 1 open after reopen, got %+v (%v)", reopened, err)
	}
}

func TestArtifactSoftDeleteTrashAndRestore(t *testing.T) {
	ctx := context.Background()
	svc, _, _, owner, comp := setupTestService(t)

	agent, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "DraftBot",
		RoleText:     "writer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverACP,
		DriverConfig: domain.DriverConfig{Provider: "pi"},
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	assertErrCode := func(t *testing.T, err error, want domain.Code) {
		t.Helper()
		if err == nil {
			t.Fatalf("expected error %q, got nil", want)
		}
		var de *domain.Error
		if !errors.As(err, &de) || de.Code != want {
			t.Fatalf("expected error code %q, got %v", want, err)
		}
	}

	// Agent creates an artifact and edits it to v2.
	art, err := svc.CreateArtifact(ctx, agent, CreateArtifactInput{
		Slug:         "agent-draft",
		Title:        "Agent Draft",
		BodyMarkdown: "Initial body",
	})
	if err != nil {
		t.Fatalf("CreateArtifact: %v", err)
	}
	v2Body := "Revised body with details"
	if _, err := svc.UpdateArtifact(ctx, agent, UpdateArtifactInput{
		ArtifactID:   art.ID,
		BodyMarkdown: &v2Body,
		ChangeNote:   "expand draft",
	}); err != nil {
		t.Fatalf("UpdateArtifact: %v", err)
	}
	// Ensure comment conversation and add a comment.
	art, err = svc.EnsureArtifactConversation(ctx, owner, art.ID)
	if err != nil {
		t.Fatalf("EnsureArtifactConversation: %v", err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: art.ConversationID,
		BodyMarkdown:   "Looks good so far",
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	// Agent cannot permanently delete.
	assertErrCode(t, svc.DeleteArtifact(ctx, agent, art.ID, true), domain.CodePermissionDenied)

	// Agent soft-deletes own artifact.
	if err := svc.DeleteArtifact(ctx, agent, art.Slug, false); err != nil {
		t.Fatalf("soft DeleteArtifact: %v", err)
	}

	// Hidden from agent across list, get, search, revisions.
	agentList, err := svc.ListArtifacts(ctx, agent, ListArtifactsFilter{})
	if err != nil || len(agentList) != 0 {
		t.Fatalf("expected 0 live artifacts for agent, got %d (%v)", len(agentList), err)
	}
	_, err = svc.GetArtifact(ctx, agent, art.ID)
	assertErrCode(t, err, domain.CodeNotFound)
	_, err = svc.ListArtifacts(ctx, agent, ListArtifactsFilter{DeletedOnly: true})
	assertErrCode(t, err, domain.CodePermissionDenied)
	_, err = svc.RestoreArtifact(ctx, agent, art.ID)
	assertErrCode(t, err, domain.CodePermissionDenied)

	hits, err := svc.SearchArtifacts(ctx, owner, "Revised body", "", 10)
	if err != nil || len(hits) != 0 {
		t.Fatalf("expected trashed artifact excluded from search, got %+v (%v)", hits, err)
	}
	// Posting a comment to a trashed artifact's conversation is blocked.
	_, err = svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: art.ConversationID,
		BodyMarkdown:   "Should fail while in trash",
	})
	assertErrCode(t, err, domain.CodeConflict)

	// Human can inspect it in Trash, view body & revisions.
	trash, err := svc.ListArtifacts(ctx, owner, ListArtifactsFilter{DeletedOnly: true})
	if err != nil || len(trash) != 1 {
		t.Fatalf("expected 1 trashed artifact for human, got %d (%v)", len(trash), err)
	}
	if trash[0].DeletedAt == nil || trash[0].DeletedByMemberID != agent.ID {
		t.Fatalf("expected deleted metadata from agent, got %+v", trash[0])
	}
	trashedDoc, err := svc.GetArtifact(ctx, owner, art.ID)
	if err != nil || trashedDoc.BodyMarkdown != v2Body || trashedDoc.DeletedAt == nil {
		t.Fatalf("human GetArtifact on trashed doc failed: %+v (%v)", trashedDoc, err)
	}
	revs, err := svc.ListArtifactRevisions(ctx, owner, art.ID)
	if err != nil || len(revs) != 2 {
		t.Fatalf("expected 2 preserved revisions in trash, got %d (%v)", len(revs), err)
	}

	// Creating a new artifact with the same slug succeeds while the old one is in Trash.
	replacement, err := svc.CreateArtifact(ctx, owner, CreateArtifactInput{
		Slug:         "agent-draft",
		Title:        "New Draft",
		BodyMarkdown: "Fresh body",
	})
	if err != nil {
		t.Fatalf("CreateArtifact reusing trashed slug: %v", err)
	}
	if replacement.Slug != "agent-draft" {
		t.Fatalf("expected slug agent-draft, got %q", replacement.Slug)
	}

	// Human restores the trashed artifact -> auto-renames slug to avoid collision and preserves history.
	restored, err := svc.RestoreArtifact(ctx, owner, art.ID)
	if err != nil {
		t.Fatalf("RestoreArtifact: %v", err)
	}
	if restored.DeletedAt != nil || restored.Slug != "agent-draft-restored" {
		t.Fatalf("expected restored slug agent-draft-restored, got slug=%q deleted_at=%v", restored.Slug, restored.DeletedAt)
	}
	revsAfter, err := svc.ListArtifactRevisions(ctx, owner, restored.ID)
	if err != nil || len(revsAfter) != 2 {
		t.Fatalf("expected 2 revisions after restore, got %d (%v)", len(revsAfter), err)
	}

	// Human soft-deletes and then permanently deletes the restored artifact.
	if err := svc.DeleteArtifact(ctx, owner, restored.ID, false); err != nil {
		t.Fatalf("human soft delete: %v", err)
	}
	if err := svc.DeleteArtifact(ctx, owner, restored.ID, true); err != nil {
		t.Fatalf("human permanent delete: %v", err)
	}
	_, err = svc.GetArtifact(ctx, owner, restored.ID)
	assertErrCode(t, err, domain.CodeNotFound)
}
