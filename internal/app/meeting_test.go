package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestMeetingLifecycleKeepsTranscriptOutOfMessagesAndWakesAgentOnce(t *testing.T) {
	svc, spy, owner, lead, worker, ch := taskReminderFixture(t)
	ctx := context.Background()
	resetSpyWakes(spy)

	m, err := svc.StartMeeting(ctx, owner, StartMeetingInput{
		ChannelID:     ch.ID,
		Title:         "Weekly sync",
		AgentMemberID: lead.ID,
		Capture:       domain.MeetingCaptureMicSystem,
		Timezone:      "Asia/Shanghai",
	})
	if err != nil {
		t.Fatalf("start meeting: %v", err)
	}
	if m.Status != domain.MeetingRecording || m.ConversationID == "" || m.CardMessageID == "" {
		t.Fatalf("unexpected meeting: %+v", m)
	}
	if _, err := svc.StartMeeting(ctx, owner, StartMeetingInput{ChannelID: ch.ID}); err == nil {
		t.Fatal("expected a second concurrent recording to be rejected")
	}
	if got := spyWakes(spy); len(got) != 0 {
		t.Fatalf("starting a meeting must not wake agents, got %+v", got)
	}

	segs := []MeetingSegmentInput{
		{Seq: 1, Source: domain.MeetingSourceMic, StartMS: 0, EndMS: 2100, Text: "第一期先做麦克风和系统声音"},
		{Seq: 2, Source: domain.MeetingSourceSystem, StartMS: 2500, EndMS: 4200, Text: "同意，音频也要保存"},
	}
	if _, err := svc.AppendMeetingSegments(ctx, owner, m.ID, segs); err != nil {
		t.Fatalf("append: %v", err)
	}
	// A retried batch must not double count.
	got, err := svc.AppendMeetingSegments(ctx, owner, m.ID, segs)
	if err != nil {
		t.Fatalf("append retry: %v", err)
	}
	if got.SegmentCount != 2 {
		t.Fatalf("expected 2 segments after retry, got %d", got.SegmentCount)
	}
	if _, err := svc.AppendMeetingSegments(ctx, lead, m.ID, segs); err == nil {
		t.Fatal("expected a non-recorder to be refused")
	}
	if got := spyWakes(spy); len(got) != 0 {
		t.Fatalf("transcript segments must not wake agents, got %+v", got)
	}

	page, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: m.ConversationID, Limit: 50})
	if err != nil {
		t.Fatalf("list thread: %v", err)
	}
	if len(page.Messages) != 0 {
		t.Fatalf("transcript must not become thread messages, got %d", len(page.Messages))
	}

	tr, err := svc.ReadMeetingTranscript(ctx, lead, m.ConversationID, 1, 0)
	if err != nil {
		t.Fatalf("agent read by thread id: %v", err)
	}
	if len(tr.Segments) != 1 || tr.Segments[0].Seq != 2 {
		t.Fatalf("expected only seq 2 after_seq=1, got %+v", tr.Segments)
	}

	ended, err := svc.EndMeeting(ctx, owner, m.ID, EndMeetingInput{})
	if err != nil {
		t.Fatalf("end meeting: %v", err)
	}
	if ended.Status != domain.MeetingDone || !strings.HasPrefix(ended.ArtifactSlug, "meeting-") {
		t.Fatalf("unexpected ended meeting: %+v", ended)
	}
	if _, err := svc.EndMeeting(ctx, owner, m.ID, EndMeetingInput{}); err == nil {
		t.Fatal("expected ending twice to fail")
	}
	if _, err := svc.AppendMeetingSegments(ctx, owner, m.ID, []MeetingSegmentInput{{Seq: 3, Source: domain.MeetingSourceMic, Text: "late"}}); err == nil {
		t.Fatal("expected appends after end to fail")
	}

	art, err := svc.GetArtifact(ctx, lead, ended.ArtifactSlug)
	if err != nil {
		t.Fatalf("read artifact: %v", err)
	}
	for _, want := range []string{"# Weekly sync", "**我**: 第一期先做麦克风和系统声音", "`00:02` **对方**: 同意，音频也要保存", "## Notes"} {
		if !strings.Contains(art.BodyMarkdown, want) {
			t.Fatalf("artifact missing %q:\n%s", want, art.BodyMarkdown)
		}
	}
	if art.ChannelID != ch.ID {
		t.Fatalf("artifact should belong to the meeting channel, got %q", art.ChannelID)
	}

	wakes := spyWakes(spy)
	if len(wakes) != 1 || wakes[0].AgentMemberID != lead.ID || wakes[0].ConversationID != m.ConversationID || wakes[0].Reason != "mention" {
		t.Fatalf("expected exactly one mention wake for the note-taking agent, got %+v", wakes)
	}
	for _, w := range wakes {
		if w.AgentMemberID == worker.ID {
			t.Fatal("other channel agents must not be woken")
		}
	}
	inbox, err := svc.ListInbox(ctx, lead, "needs_me")
	if err != nil {
		t.Fatalf("lead inbox: %v", err)
	}
	found := false
	for _, it := range inbox {
		if it.ConversationID == m.ConversationID {
			found = true
		}
	}
	if !found {
		t.Fatal("meeting thread should be in the note-taking agent's needs_me inbox")
	}

	chPage, err := svc.ListMessages(ctx, owner, ListMessagesInput{ConversationID: ch.ID, Latest: true, Limit: 50})
	if err != nil {
		t.Fatalf("list channel: %v", err)
	}
	var card *domain.Message
	for i := range chPage.Messages {
		if chPage.Messages[i].ID == m.CardMessageID {
			card = &chPage.Messages[i]
		}
	}
	if card == nil || card.ActionKind != domain.ActionMeeting {
		t.Fatalf("meeting card missing from channel")
	}
	var p domain.MeetingCardPayload
	if err := json.Unmarshal([]byte(card.PayloadJSON), &p); err != nil {
		t.Fatalf("card payload: %v", err)
	}
	if p.Status != domain.MeetingDone || p.SegmentCount != 2 || p.ArtifactSlug != ended.ArtifactSlug || p.ThreadConvID != m.ConversationID {
		t.Fatalf("card payload not finalized: %+v", p)
	}
}

func TestMeetingRejectsAgentOutsideChannelAndNonHumanStarter(t *testing.T) {
	svc, _, owner, lead, _, _ := taskReminderFixture(t)
	ctx := context.Background()
	convs, err := svc.ListConversations(ctx, owner)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	var generalID string
	for _, c := range convs {
		if c.Slug == "general" {
			generalID = c.ID
		}
	}
	solo, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Slug: "solo", Kind: domain.ConversationPrivate})
	if err != nil {
		t.Fatalf("create channel: %v", err)
	}
	if _, err := svc.StartMeeting(ctx, owner, StartMeetingInput{ChannelID: solo.ID, AgentMemberID: lead.ID}); err == nil {
		t.Fatal("expected an agent outside the channel to be rejected")
	}
	if _, err := svc.StartMeeting(ctx, lead, StartMeetingInput{ChannelID: generalID}); err == nil {
		t.Fatal("expected agents to be unable to start meetings")
	}
	if _, err := svc.StartMeeting(ctx, owner, StartMeetingInput{ChannelID: solo.ID, Capture: "video"}); err == nil {
		t.Fatal("expected unknown capture mode to be rejected")
	}
}

func TestMeetingArtifactSlugsStayUniqueForCJKTitles(t *testing.T) {
	svc, _, owner, _, _, ch := taskReminderFixture(t)
	ctx := context.Background()
	seen := map[string]bool{}
	for i := 0; i < 3; i++ {
		m, err := svc.StartMeeting(ctx, owner, StartMeetingInput{ChannelID: ch.ID, Title: "周会"})
		if err != nil {
			t.Fatalf("start %d: %v", i, err)
		}
		ended, err := svc.EndMeeting(ctx, owner, m.ID, EndMeetingInput{})
		if err != nil {
			t.Fatalf("end %d: %v", i, err)
		}
		if err := domain.ValidateArtifactSlug(ended.ArtifactSlug); err != nil || seen[ended.ArtifactSlug] {
			t.Fatalf("slug %q invalid or repeated: %v", ended.ArtifactSlug, err)
		}
		seen[ended.ArtifactSlug] = true
	}
}
