package cli

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/computer"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/server"
	"github.com/abcdlsj/sumi/internal/store"
)

type checkDriver struct{ started chan struct{} }

func (d *checkDriver) RunTurn(ctx context.Context, _ driver.TurnInput) (driver.TurnResult, error) {
	select {
	case d.started <- struct{}{}:
	default:
	}
	<-ctx.Done()
	return driver.TurnResult{}, ctx.Err()
}
func (*checkDriver) ResetSession() error { return nil }
func (*checkDriver) Close() error        { return nil }

func TestScheduleCheckEndToEnd(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	svc := app.NewService(db, nil, nil)
	ts := httptest.NewServer(server.New(svc, server.Config{}, nil).Handler())
	defer ts.Close()
	auth, err := svc.Register(ctx, "check@example.com", "test-password", "Owner")
	if err != nil {
		t.Fatal(err)
	}
	_, owner, err := svc.CreateSpace(ctx, auth.User, "studio", "Studio")
	if err != nil {
		t.Fatal(err)
	}
	comp, token, err := svc.PairComputerDirect(ctx, auth.User.ID, "host", "host", "macos")
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.SetComputerStatus(ctx, comp.ID, "online", &app.ComputerHello{DaemonVersion: "2.0.0"})
	if err != nil {
		t.Fatal(err)
	}
	agent, err := svc.CreateAgent(ctx, owner, app.CreateAgentInput{DisplayName: "Watcher", RoleText: "dev", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: domain.DriverConfig{BaseURL: "http://127.0.0.1:1/v1", Model: "test"}})
	if err != nil {
		t.Fatal(err)
	}
	ch, err := svc.CreateChannel(ctx, owner, app.CreateChannelInput{Slug: "checks", Kind: domain.ConversationPublic, MemberIDs: []string{agent.ID}})
	if err != nil {
		t.Fatal(err)
	}
	ready := make(chan string, 1)
	drv := &checkDriver{started: make(chan struct{}, 1)}
	d := computer.NewDaemon(computer.Config{DataDir: t.TempDir(), ServerURL: ts.URL, ComputerToken: token, DriverFactory: func(_ protocol.AssignedAgentSpec, home string) (driver.SessionDriver, error) {
		ready <- home
		return drv, nil
	}}, nil)
	if err = d.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); d.Stop() }()
	var home string
	select {
	case home = <-ready:
	case <-ctx.Done():
		t.Fatal("provision timeout")
	}
	b, err := os.ReadFile(filepath.Join(home, "driver.token"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("SUMI_SOCKET", d.SocketPath())
	t.Setenv("SUMI_DRIVER_TOKEN", strings.TrimSpace(string(b)))
	t.Setenv("SUMI_AGENT_HOME", home)
	work := filepath.Join(home, "workspace")
	if err = os.WriteFile(filepath.Join(work, "check"), []byte("#!/bin/sh\ntouch ran\nif test -f changed; then exit 10; fi\nexit 0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	create, code := runCLI(t, "schedule", "create", "--in", ch.ID, "--cron", "0 * * * *", "--check", "check", "--prompt", "inspect")
	if code != 0 {
		t.Fatalf("create: %v", create.Error)
	}
	var data struct {
		Schedule app.ChannelSchedule `json:"schedule"`
	}
	if err = json.Unmarshal(create.Data, &data); err != nil || !data.Schedule.HasCheck {
		t.Fatal("check not registered", err)
	}
	fire := func() {
		t.Helper()
		if err := db.WithWriteTx(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, "UPDATE channel_schedules SET next_run_at=? WHERE id=?", store.FormatTime(time.Now().Add(-time.Minute)), data.Schedule.ID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if n, err := svc.RunDueSchedules(ctx, time.Now()); err != nil || n != 1 {
			t.Fatalf("fired %d: %v", n, err)
		}
	}
	fire()
	if _, err = os.Stat(filepath.Join(work, "ran")); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = db.ReadDB().QueryRowContext(ctx, "SELECT count(*) FROM messages WHERE conversation_id=? AND action_kind='schedule_fired'", ch.ID).Scan(&n); err != nil || n != 0 {
		t.Fatal("unnecessary wake", n, err)
	}
	if err = os.WriteFile(filepath.Join(work, "changed"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	fire()
	select {
	case <-drv.started:
	case <-ctx.Done():
		t.Fatal("change did not wake agent")
	}
	if err = db.ReadDB().QueryRowContext(ctx, "SELECT count(*) FROM messages WHERE conversation_id=? AND action_kind='schedule_fired'", ch.ID).Scan(&n); err != nil || n != 1 {
		t.Fatal("missing wake", n, err)
	}
	if res, code := runCLI(t, "schedule", "delete", data.Schedule.ID); code != 0 {
		t.Fatal(res.Error)
	}
	if _, err = os.Stat(filepath.Join(home, "schedule-checks", data.Schedule.ID)); !os.IsNotExist(err) {
		t.Fatal("snapshot remained")
	}
}
