package app

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestParseCronAndNext(t *testing.T) {
	base := time.Date(2026, 12, 14, 8, 30, 0, 0, time.UTC)

	s, err := ParseCron("0 9 * * 1-5")
	if err != nil {
		t.Fatalf("ParseCron: %v", err)
	}
	next, err := s.Next(base, time.UTC)
	if err != nil {
		t.Fatalf("Next: %v", err)
	}
	// 2026-12-14 is Monday; 09:00 UTC is the next match.
	want := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
	if !next.Equal(want) {
		t.Fatalf("want %v, got %v", want, next)
	}

	ev, err := ParseCron("@every 15m")
	if err != nil {
		t.Fatalf("ParseCron @every: %v", err)
	}
	nextEv, err := ev.Next(base, time.UTC)
	if err != nil {
		t.Fatalf("Next @every: %v", err)
	}
	if !nextEv.Equal(base.Add(15 * time.Minute)) {
		t.Fatalf("want +15m, got %v", nextEv)
	}

	if _, err := ParseCron("bad expr"); err == nil {
		t.Fatal("expected invalid cron error")
	}
	if _, err := ParseCron("@every 10s"); err == nil {
		t.Fatal("expected @every <1m error")
	}
}

func TestChannelScheduleCRUDAndFire(t *testing.T) {
	svc, _, space, owner, _ := setupTestService(t)
	ctx := context.Background()

	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Kind: domain.ConversationPublic, Slug: "ops", Topic: "Ops"})
	if err != nil {
		t.Fatal(err)
	}

	sc, err := svc.CreateChannelSchedule(ctx, owner, ch.ID, CreateChannelScheduleInput{
		Name:           "Daily check",
		CronExpr:       "0 9 * * *",
		Timezone:       "Asia/Shanghai",
		PromptMarkdown: "Please summarize open PRs and CI status.",
	})
	if err != nil {
		t.Fatalf("CreateChannelSchedule: %v", err)
	}
	if !sc.Enabled || sc.Timezone != "Asia/Shanghai" {
		t.Fatalf("unexpected schedule: %+v", sc)
	}

	list, err := svc.ListChannelSchedules(ctx, owner, ch.ID)
	if err != nil || len(list) != 1 || list[0].ID != sc.ID {
		t.Fatalf("ListChannelSchedules: %+v err=%v", list, err)
	}

	// Run now posts message into channel.
	res, err := svc.RunChannelScheduleNow(ctx, owner, ch.ID, sc.ID)
	if err != nil {
		t.Fatalf("RunChannelScheduleNow: %v", err)
	}
	if !strings.Contains(res.Message.BodyMarkdown, "[Schedule: Daily check]") {
		t.Fatalf("unexpected schedule message: %q", res.Message.BodyMarkdown)
	}

	// Force next_run_at into the past and verify RunDueSchedules fires and advances next_run_at.
	past := time.Now().UTC().Add(-2 * time.Minute)
	if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx,
			`UPDATE channel_schedules SET next_run_at = ? WHERE id = ?`,
			past.Format(time.RFC3339Nano), sc.ID,
		)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	fired, err := svc.RunDueSchedules(ctx, time.Now().UTC())
	if err != nil || fired != 1 {
		t.Fatalf("expected 1 due schedule fired, got fired=%d err=%v", fired, err)
	}

	// Pause and delete.
	disabled := false
	updated, err := svc.UpdateChannelSchedule(ctx, owner, ch.ID, sc.ID, UpdateChannelScheduleInput{Enabled: &disabled})
	if err != nil || updated.Enabled {
		t.Fatalf("UpdateChannelSchedule disable: %+v err=%v", updated, err)
	}
	if err := svc.DeleteChannelSchedule(ctx, owner, ch.ID, sc.ID); err != nil {
		t.Fatalf("DeleteChannelSchedule: %v", err)
	}
	_ = space
}

func TestAgentScheduleWakesOnlyCreator(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	momo, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Momo", RoleText: "dev", ComputerID: comp.ID,
		DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}
	other, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Kira", RoleText: "dev", ComputerID: comp.ID,
		DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}
	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Kind: domain.ConversationPublic, Slug: "cny", Topic: "CNY", MemberIDs: []string{momo.ID, other.ID}})
	if err != nil {
		t.Fatal(err)
	}
	agent, err := loadMember(ctx, svc.store.ReadDB(), momo.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreateAgentSchedule(ctx, owner, CreateAgentScheduleInput{ConversationID: ch.ID, RunAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), PromptMarkdown: "x"}); err == nil {
		t.Fatal("humans must not use the agent schedule API")
	}
	if _, err := svc.CreateAgentSchedule(ctx, agent, CreateAgentScheduleInput{ConversationID: ch.ID, CronExpr: "* * * * *", PromptMarkdown: "x"}); err == nil {
		t.Fatal("expected sub-5-minute cron to be rejected")
	}
	if _, err := svc.CreateAgentSchedule(ctx, agent, CreateAgentScheduleInput{ConversationID: ch.ID, RunAt: time.Now().Add(-time.Minute).UTC().Format(time.RFC3339), PromptMarkdown: "x"}); err == nil {
		t.Fatal("expected past run_at to be rejected")
	}

	sc, err := svc.CreateAgentSchedule(ctx, agent, CreateAgentScheduleInput{
		ConversationID: ch.ID,
		RunAt:          time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		PromptMarkdown: "Ask abcdlsj about the danmaku data source.",
	})
	if err != nil {
		t.Fatalf("CreateAgentSchedule: %v", err)
	}
	if sc.CronExpr != "" || sc.Name == "" {
		t.Fatalf("unexpected one-off schedule: %+v", sc)
	}
	// Humans still see agent schedules in the channel list.
	if list, err := svc.ListChannelSchedules(ctx, owner, ch.ID); err != nil || len(list) != 1 {
		t.Fatalf("owner list: %+v err=%v", list, err)
	}

	if err := svc.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE channel_schedules SET next_run_at = ? WHERE id = ?`,
			time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano), sc.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	spy.mu.Lock()
	spy.wakes = nil
	spy.mu.Unlock()
	fired, err := svc.RunDueSchedules(ctx, time.Now().UTC())
	if err != nil || fired != 1 {
		t.Fatalf("RunDueSchedules fired=%d err=%v", fired, err)
	}
	spy.mu.Lock()
	wakes := append([]protocol.WakeFrame(nil), spy.wakes...)
	spy.mu.Unlock()
	if len(wakes) != 1 || wakes[0].AgentMemberID != momo.ID || wakes[0].Reason != "schedule" || wakes[0].ConversationID != ch.ID {
		t.Fatalf("expected one schedule wake for Momo, got %+v", wakes)
	}

	inbox, err := svc.ListInbox(ctx, agent, "needs_me")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, it := range inbox {
		if it.ConversationID == ch.ID {
			found = it.Reason == "schedule" && it.UnreadCount == 1
		}
	}
	if !found {
		t.Fatalf("expected schedule item in creator inbox, got %+v", inbox)
	}
	kira, err := loadMember(ctx, svc.store.ReadDB(), other.ID)
	if err != nil {
		t.Fatal(err)
	}
	kiraInbox, err := svc.ListInbox(ctx, kira, "needs_me")
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range kiraInbox {
		if it.ConversationID == ch.ID {
			t.Fatalf("schedule message must not page other agents: %+v", it)
		}
	}

	// One-off schedules are consumed after firing.
	if list, err := svc.ListAgentSchedules(ctx, agent); err != nil || len(list) != 0 {
		t.Fatalf("expected one-off schedule to be deleted, got %+v err=%v", list, err)
	}

	cron, err := svc.CreateAgentSchedule(ctx, agent, CreateAgentScheduleInput{ConversationID: ch.ID, CronExpr: "0 10 * * 1-5", Timezone: "Asia/Shanghai", PromptMarkdown: "daily check"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteAgentSchedule(ctx, kira, cron.ID); err == nil {
		t.Fatal("agents must not delete schedules they did not create")
	}
	if err := svc.DeleteAgentSchedule(ctx, agent, cron.ID); err != nil {
		t.Fatalf("DeleteAgentSchedule: %v", err)
	}
}

type testScheduleChecker struct {
	*spyNotifier
	run func() string
}

func (c testScheduleChecker) RunScheduleCheck(context.Context, string, string, string) string {
	return c.run()
}

func TestLocalScheduleFallbackAndDeletion(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	a, err := svc.CreateAgent(ctx, owner, CreateAgentInput{DisplayName: "Watcher", RoleText: "dev", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig})
	if err != nil {
		t.Fatal(err)
	}
	agent, err := loadMember(ctx, svc.store.ReadDB(), a.ID)
	if err != nil {
		t.Fatal(err)
	}
	ch, err := svc.CreateChannel(ctx, owner, CreateChannelInput{Kind: domain.ConversationPublic, Slug: "checks", MemberIDs: []string{agent.ID}})
	if err != nil {
		t.Fatal(err)
	}
	input := CreateAgentScheduleInput{ConversationID: ch.ID, CronExpr: "0 * * * *", PromptMarkdown: "check", CheckID: "../invalid"}
	if _, err = svc.CreateAgentSchedule(ctx, agent, input); err == nil {
		t.Fatal("path as local ID accepted")
	}
	input.CheckID = "cb5a1373-6b61-47c1-88fc-42f87ec0f869"
	once := input
	once.CronExpr = ""
	once.RunAt = time.Now().Add(time.Hour).Format(time.RFC3339)
	if _, err = svc.CreateAgentSchedule(ctx, agent, once); err == nil {
		t.Fatal("one-off check accepted")
	}
	sc, err := svc.CreateAgentSchedule(ctx, agent, input)
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"offline", protocol.CheckTimeout, "invalid", protocol.CheckFailed, protocol.CheckUnchanged} {
		if status != "offline" {
			svc.SetNotifier(testScheduleChecker{spy, func() string { return status }})
		}
		prior := len(spy.wakes)
		_, err = svc.RunChannelScheduleNow(ctx, owner, ch.ID, sc.ID)
		if err != nil {
			t.Fatal(err)
		}
		list, err := svc.ListAgentSchedules(ctx, agent)
		if err != nil || len(list) != 1 || !list[0].HasCheck || list[0].LastRunAt == nil {
			t.Fatal("missing schedule state", err)
		}
		wantWake := status != protocol.CheckUnchanged
		if (len(spy.wakes) == prior+1) != wantWake || (list[0].LastError != "") != wantWake {
			t.Errorf("status %s: wakes %d error recorded %t", status, len(spy.wakes)-prior, list[0].LastError != "")
		}
	}
	count := len(spy.wakes)
	svc.SetNotifier(testScheduleChecker{spy, func() string {
		if err := svc.DeleteAgentSchedule(ctx, agent, sc.ID); err != nil {
			t.Fatal(err)
		}
		return protocol.CheckChanged
	}})
	if _, err = svc.RunChannelScheduleNow(ctx, owner, ch.ID, sc.ID); err == nil || len(spy.wakes) != count {
		t.Fatal("deleted check must not wake")
	}
}
