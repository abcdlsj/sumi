package app

import (
	"bytes"
	"context"
	"errors"
	"os"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestDeleteSpaceCleansEverythingAndRetiresAgents(t *testing.T) {
	svc, spy, space, owner, comp := setupTestService(t)
	ctx := context.Background()

	var user domain.User
	if err := svc.Store().ReadDB().QueryRowContext(ctx,
		`SELECT id, email_normalized, display_name FROM users LIMIT 1`,
	).Scan(&user.ID, &user.EmailNormalized, &user.DisplayName); err != nil {
		t.Fatalf("load owner user: %v", err)
	}

	// Create a second space sharing an identical attachment payload to verify content-addressed dedup safety.
	otherSpace, otherOwner, err := svc.CreateSpace(ctx, user, "other", "Other")
	if err != nil {
		t.Fatalf("create other space: %v", err)
	}
	sharedBytes := []byte("shared-object-bytes")
	uniqueBytes := []byte("unique-space-bytes")
	if _, err := svc.UploadAttachment(ctx, otherOwner, "shared.txt", "text/plain", bytes.NewReader(sharedBytes)); err != nil {
		t.Fatalf("upload shared attachment in other space: %v", err)
	}

	ag, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Builder",
		RoleText:     "Builds code",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	if err := svc.SetMemberPermission(ctx, owner, ag.ID, domain.PermChannelCreate, true); err != nil {
		t.Fatalf("grant perm: %v", err)
	}

	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug:      "sumi_dev",
		Kind:      domain.ConversationPrivate,
		MemberIDs: []string{ag.ID},
	})
	if err != nil {
		t.Fatalf("create channel with underscore: %v", err)
	}
	if _, err := svc.CreateChannelGroup(ctx, owner, "Core"); err != nil {
		t.Fatalf("create channel group: %v", err)
	}
	attShared, err := svc.UploadAttachment(ctx, owner, "shared.txt", "text/plain", bytes.NewReader(sharedBytes))
	if err != nil {
		t.Fatalf("upload shared: %v", err)
	}
	attUnique, err := svc.UploadAttachment(ctx, owner, "unique.txt", "text/plain", bytes.NewReader(uniqueBytes))
	if err != nil {
		t.Fatalf("upload unique: %v", err)
	}
	rootRes, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: ch.ID,
		BodyMarkdown:   "hello @Builder",
		AttachmentIDs:  []string{attShared.ID, attUnique.ID},
	})
	if err != nil {
		t.Fatalf("send root message: %v", err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID:   ch.ID,
		ReplyToMessageID: rootRes.Message.ID,
		BodyMarkdown:     "thread reply",
	}); err != nil {
		t.Fatalf("send thread reply: %v", err)
	}
	task, err := svc.CreateTask(ctx, owner, CreateTaskInput{
		ChannelID:       ch.ID,
		SourceMessageID: rootRes.Message.ID,
		Title:           "Ship it",
	})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	if _, err := svc.EnsureTaskConversation(ctx, owner, task.ID); err != nil {
		t.Fatalf("ensure task conv: %v", err)
	}

	// Non-owner cannot delete the space.
	var de *domain.Error
	if err := svc.DeleteSpace(ctx, ag); !errors.As(err, &de) || de.Code != domain.CodePermissionDenied {
		t.Fatalf("expected permission_denied for non-owner DeleteSpace, got %v", err)
	}

	// Record unique sha before deletion.
	var uniqueSHA, sharedSHA string
	_ = svc.Store().ReadDB().QueryRow(`SELECT sha256 FROM attachments WHERE id = ?`, attUnique.ID).Scan(&uniqueSHA)
	_ = svc.Store().ReadDB().QueryRow(`SELECT sha256 FROM attachments WHERE id = ?`, attShared.ID).Scan(&sharedSHA)

	eventsCh, cancel := svc.Hub().Subscribe(space.ID)
	defer cancel()
	spy.mu.Lock()
	spy.controls = nil
	spy.mu.Unlock()

	if err := svc.DeleteSpace(ctx, owner); err != nil {
		t.Fatalf("DeleteSpace: %v", err)
	}

	spaces, err := svc.ListUserSpaces(ctx, user.ID)
	if err != nil {
		t.Fatalf("ListUserSpaces: %v", err)
	}
	if len(spaces) != 1 || spaces[0].ID != otherSpace.ID {
		t.Fatalf("expected only otherSpace remaining, got %+v", spaces)
	}

	// Verify retire frame was sent to online computer.
	sawRetire := false
	spy.mu.Lock()
	for _, f := range spy.controls {
		if f.AgentMemberID == ag.ID && f.Action == "retire" {
			sawRetire = true
		}
	}
	spy.mu.Unlock()
	if !sawRetire {
		t.Fatalf("expected retire control frame for %s, got %+v", ag.ID, spy.controls)
	}

	// Verify space.deleted event was published.
	select {
	case ev := <-eventsCh:
		if ev.Kind != "space.deleted" {
			t.Fatalf("expected space.deleted event, got %q", ev.Kind)
		}
	default:
		t.Fatal("expected space.deleted event on hub")
	}

	// Unique object removed; shared object preserved.
	if f, err := svc.Store().Objects().Open(uniqueSHA); err == nil {
		_ = f.Close()
		t.Fatalf("expected unreferenced unique object %s to be removed", uniqueSHA)
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected open error for unique object: %v", err)
	}
	if f, err := svc.Store().Objects().Open(sharedSHA); err != nil {
		t.Fatalf("expected shared object %s to remain: %v", sharedSHA, err)
	} else {
		_ = f.Close()
	}
}

func TestDeleteChannelAndSlugReuse(t *testing.T) {
	svc, _, space, owner, comp := setupTestService(t)
	ctx := context.Background()

	ag, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Dev",
		RoleText:     "Engineer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug:      "sumi_dev",
		Kind:      domain.ConversationPublic,
		MemberIDs: []string{ag.ID},
	})
	if err != nil {
		t.Fatalf("create channel: %v", err)
	}
	res, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID: ch.ID,
		BodyMarkdown:   "first phase",
	})
	if err != nil {
		t.Fatalf("send msg: %v", err)
	}
	if _, err := svc.SendMessage(ctx, owner, SendMessageInput{
		ConversationID:   ch.ID,
		ReplyToMessageID: res.Message.ID,
		BodyMarkdown:     "thread msg",
	}); err != nil {
		t.Fatalf("send thread: %v", err)
	}
	task, err := svc.CreateTask(ctx, owner, CreateTaskInput{
		ChannelID:       ch.ID,
		SourceMessageID: res.Message.ID,
		Title:           "Old task",
	})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
	if _, err := svc.EnsureTaskConversation(ctx, owner, task.ID); err != nil {
		t.Fatalf("ensure task conv: %v", err)
	}

	// #general cannot be deleted.
	var generalID string
	_ = svc.Store().ReadDB().QueryRow(`SELECT id FROM conversations WHERE space_id = ? AND slug = 'general'`, space.ID).Scan(&generalID)
	var de *domain.Error
	if err := svc.DeleteChannel(ctx, owner, generalID); !errors.As(err, &de) || de.Code != domain.CodeInvalidArgument {
		t.Fatalf("expected invalid_argument deleting #general, got %v", err)
	}

	// Non-admin cannot delete a channel.
	if err := svc.DeleteChannel(ctx, ag, ch.ID); !errors.As(err, &de) || de.Code != domain.CodePermissionDenied {
		t.Fatalf("expected permission_denied for agent DeleteChannel, got %v", err)
	}

	if err := svc.DeleteChannel(ctx, owner, ch.ID); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}

	// Creating a brand-new #sumi_dev succeeds immediately with empty history.
	fresh, err := svc.CreateChannel(ctx, owner, CreateChannelInput{
		Slug: "sumi_dev",
		Kind: domain.ConversationPublic,
	})
	if err != nil {
		t.Fatalf("recreate #sumi_dev: %v", err)
	}
	if fresh.ID == ch.ID || fresh.NextSeq != 1 {
		t.Fatalf("expected fresh channel with next_seq=1, got %+v", fresh)
	}
}

func TestRetireAgentUpdateProfileAndResetMemory(t *testing.T) {
	svc, spy, space, owner, comp := setupTestService(t)
	ctx := context.Background()

	ag, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Coordinator",
		RoleText:     "Old role",
		AvatarSeed:   "preset:sprout",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	if ag.Agent == nil || ag.Agent.AvatarSeed != "preset:sprout" {
		t.Fatalf("expected initial avatar_seed preset:sprout, got %+v", ag.Agent)
	}
	if err := svc.SetMemberPermission(ctx, owner, ag.ID, domain.PermAgentCreate, true); err != nil {
		t.Fatalf("grant perm: %v", err)
	}

	// Update profile (name + role).
	spy.mu.Lock()
	spy.controls = nil
	spy.mu.Unlock()
	newName := "F"
	newRole := "Warren orchestrator"
	updated, err := svc.UpdateAgentProfile(ctx, owner, ag.ID, &newName, &newRole, nil)
	if err != nil {
		t.Fatalf("UpdateAgentProfile: %v", err)
	}
	if updated.DisplayName != "F" || updated.Agent == nil || updated.Agent.RoleText != "Warren orchestrator" || updated.Agent.AvatarSeed != "preset:sprout" {
		t.Fatalf("unexpected updated agent: %+v", updated)
	}
	if len(spy.controls) != 1 || spy.controls[0].Action != "provision" || spy.controls[0].Spec.DisplayName != "F" {
		t.Fatalf("expected provision frame after profile update, got %+v", spy.controls)
	}

	// Update avatar_seed alone persists without re-provisioning the hosting Computer.
	spy.mu.Lock()
	spy.controls = nil
	spy.mu.Unlock()
	newAvatar := "preset:mochi"
	updatedAvatar, err := svc.UpdateAgentProfile(ctx, owner, ag.ID, nil, nil, &newAvatar)
	if err != nil {
		t.Fatalf("UpdateAgentProfile avatar_seed: %v", err)
	}
	if updatedAvatar.Agent == nil || updatedAvatar.Agent.AvatarSeed != "preset:mochi" {
		t.Fatalf("expected updated avatar_seed preset:mochi, got %+v", updatedAvatar.Agent)
	}
	if len(spy.controls) != 0 {
		t.Fatalf("expected no provision frame when only avatar_seed changes, got %+v", spy.controls)
	}
	badAvatar := "bad seed with spaces!"
	if _, err := svc.UpdateAgentProfile(ctx, owner, ag.ID, nil, nil, &badAvatar); err == nil {
		t.Fatalf("expected error for invalid avatar_seed")
	}

	// reset_memory is accepted by ControlAgent.
	spy.mu.Lock()
	spy.controls = nil
	spy.mu.Unlock()
	if err := svc.ControlAgent(ctx, owner, ag.ID, "reset_memory"); err != nil {
		t.Fatalf("ControlAgent reset_memory: %v", err)
	}
	if len(spy.controls) != 1 || spy.controls[0].Action != "reset_memory" {
		t.Fatalf("expected reset_memory control frame, got %+v", spy.controls)
	}

	// Retire agent.
	spy.mu.Lock()
	spy.controls = nil
	spy.mu.Unlock()
	if err := svc.RetireAgent(ctx, owner, ag.ID); err != nil {
		t.Fatalf("RetireAgent: %v", err)
	}
	if len(spy.controls) != 1 || spy.controls[0].Action != "retire" {
		t.Fatalf("expected retire control frame, got %+v", spy.controls)
	}

	members, err := svc.ListMembers(ctx, space.ID)
	if err != nil {
		t.Fatalf("ListMembers: %v", err)
	}
	for _, m := range members {
		if m.ID == ag.ID {
			t.Fatalf("retired agent %s must not appear in active members", ag.ID)
		}
	}

	retiredMembers, err := svc.ListRetiredMembers(ctx, space.ID)
	if err != nil {
		t.Fatalf("ListRetiredMembers: %v", err)
	}
	if len(retiredMembers) != 1 || retiredMembers[0].ID != ag.ID {
		t.Fatalf("expected retired agent %s in ListRetiredMembers, got %+v", ag.ID, retiredMembers)
	}
	if retiredMembers[0].AvatarSeed != "preset:mochi" || retiredMembers[0].DisplayName != "F" || retiredMembers[0].RetiredAt.IsZero() {
		t.Fatalf("retired agent must preserve avatar_seed and identity, got %+v", retiredMembers[0])
	}

	// Retired agent cannot be controlled.
	var de *domain.Error
	if err := svc.ControlAgent(ctx, owner, ag.ID, "restart"); !errors.As(err, &de) || de.Code != domain.CodeNotFound {
		t.Fatalf("expected not_found controlling retired agent, got %v", err)
	}

	// Name "F" is immediately reusable for a fresh agent.
	fresh, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "F",
		RoleText:     "Fresh orchestrator",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("expected retired display name F to be reusable, got %v", err)
	}
	if fresh.ID == ag.ID || fresh.DisplayName != "F" {
		t.Fatalf("unexpected fresh agent: %+v", fresh)
	}
}
