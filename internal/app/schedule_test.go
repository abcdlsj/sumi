package app

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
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
