package schedulecheck

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestSnapshotExecution(t *testing.T) {
	home := t.TempDir()
	work := filepath.Join(home, "workspace")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SUMI_DRIVER_TOKEN", "test")
	t.Setenv("CHECK_PARENT_ENV", "test")
	for _, tc := range []struct{ src, want string }{
		{`test -z "$CHECK_PARENT_ENV$SUMI_DRIVER_TOKEN" && test "$HOME" -ef "$PWD" || exit 2
exit 0`, protocol.CheckUnchanged},
		{"exit 10", protocol.CheckChanged}, {"exit 1", protocol.CheckFailed}, {"sleep 10", protocol.CheckTimeout},
	} {
		if err := os.WriteFile(filepath.Join(work, "probe"), []byte("#!/bin/sh\n"+tc.src+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		id, err := Register(home, "probe")
		if err != nil {
			t.Fatal(err)
		}
		if err = os.Remove(filepath.Join(work, "probe")); err != nil {
			t.Fatal(err)
		}
		limit := 5 * time.Second
		if tc.want == protocol.CheckTimeout {
			limit = 200 * time.Millisecond
		}
		ctx, cancel := context.WithTimeout(context.Background(), limit)
		got := Run(ctx, home, work, id)
		cancel()
		if got != tc.want {
			t.Fatalf("got %q want %q", got, tc.want)
		}
		Remove(home, id)
		if Run(context.Background(), home, work, id) != protocol.CheckFailed {
			t.Fatal("removed check still works")
		}
	}
}

func TestCheckPathIsolation(t *testing.T) {
	home := t.TempDir()
	work := filepath.Join(home, "workspace")
	if err := os.MkdirAll(filepath.Join(work, "attachments"), 0700); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(work, "attachments", "check")
	if err := os.WriteFile(src, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(src, filepath.Join(work, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(src, filepath.Join(work, "hard")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"", "../file", src, "attachments/check", "link", "hard", "./attachments/../link"} {
		if _, err := Register(home, name); err == nil {
			t.Errorf("accepted %s", name)
		}
	}
	if got := Run(context.Background(), home, work, "../workspace/attachments/check"); got != protocol.CheckFailed {
		t.Fatal(got)
	}
}
