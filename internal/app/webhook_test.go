package app

import (
	"context"
	"strings"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestChannelWebhooksLifecycleAndDelivery(t *testing.T) {
	svc, _, space, owner, comp := setupTestService(t)
	ctx := context.Background()

	bob := addHumanMemberForTest(t, svc, space.ID, "bob-wh@example.com", "Bob")
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName:  "Lin",
		RoleText:     "Engineer",
		ComputerID:   comp.ID,
		DriverKind:   domain.DriverBuiltin,
		DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create lin: %v", err)
	}

	convs, err := svc.ListConversations(ctx, owner)
	if err != nil || len(convs) == 0 {
		t.Fatalf("list conversations: %v", err)
	}
	generalID := convs[0].ID

	// Non-admin member cannot create a webhook.
	if _, err := svc.CreateChannelWebhook(ctx, bob, generalID, "CI"); err == nil {
		t.Fatalf("expected non-admin webhook create to fail")
	}

	// Owner creates a webhook.
	created, err := svc.CreateChannelWebhook(ctx, owner, generalID, "GitHub CI")
	if err != nil {
		t.Fatalf("create webhook: %v", err)
	}
	if !strings.HasPrefix(created.Token, "swh_") {
		t.Fatalf("expected swh_ token prefix, got %q", created.Token)
	}
	if !strings.HasSuffix(created.Path, created.Token) {
		t.Fatalf("unexpected webhook path: %q", created.Path)
	}

	// Listing webhooks returns prefix, never full token, and last_used_at is initially nil.
	list, err := svc.ListChannelWebhooks(ctx, owner, generalID)
	if err != nil {
		t.Fatalf("list webhooks: %v", err)
	}
	if len(list) != 1 || list[0].ID != created.Webhook.ID || list[0].LastUsedAt != nil {
		t.Fatalf("unexpected webhook list: %+v", list)
	}

	// Delivering a webhook with @Lin wakes Lin and posts a formatted message.
	res, err := svc.DeliverIncomingWebhook(ctx, DeliverWebhookInput{
		Token: created.Token,
		Title: "Build Failed",
		Body:  "main branch failed tests @Lin",
	})
	if err != nil {
		t.Fatalf("deliver webhook: %v", err)
	}
	if res.WokenCount != 1 {
		t.Fatalf("expected @Lin to wake 1 agent, got %d", res.WokenCount)
	}
	if !strings.Contains(res.Message.BodyMarkdown, "**[GitHub CI] Build Failed**") {
		t.Fatalf("unexpected formatted message: %q", res.Message.BodyMarkdown)
	}
	if !strings.Contains(res.Message.BodyMarkdown, "@Lin") {
		t.Fatalf("missing mention in body: %q", res.Message.BodyMarkdown)
	}

	// last_used_at is now populated.
	listAfter, err := svc.ListChannelWebhooks(ctx, owner, generalID)
	if err != nil || len(listAfter) != 1 || listAfter[0].LastUsedAt == nil {
		t.Fatalf("expected last_used_at to be set after delivery, got %+v", listAfter)
	}

	// Revoking the webhook prevents further deliveries.
	if err := svc.DeleteChannelWebhook(ctx, owner, generalID, created.Webhook.ID); err != nil {
		t.Fatalf("delete webhook: %v", err)
	}
	if _, err := svc.DeliverIncomingWebhook(ctx, DeliverWebhookInput{
		Token: created.Token,
		Body:  "should fail",
	}); err == nil {
		t.Fatalf("expected revoked webhook delivery to fail")
	}
	_ = lin
}
