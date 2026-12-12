package lifecycle

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/datadir"
)

func TestFileLockExclusiveAndReacquire(t *testing.T) {
	lockPath := filepath.Join(t.TempDir(), "run", "computer.lock")
	first, err := AcquireFileLock(lockPath)
	if err != nil {
		t.Fatalf("first AcquireFileLock: %v", err)
	}
	defer first.Release()

	if _, err := AcquireFileLock(lockPath); !errors.Is(err, ErrAlreadyLocked) {
		t.Fatalf("second AcquireFileLock = %v, want ErrAlreadyLocked", err)
	}

	first.Release()

	second, err := AcquireFileLock(lockPath)
	if err != nil {
		t.Fatalf("re-acquire after Release: %v", err)
	}
	second.Release()
}

func TestComputerRunnerRejectsSecondInstanceWithoutDisturbingFirst(t *testing.T) {
	root := t.TempDir()
	cfg := ComputerRunnerConfig{
		DataRoot:      root,
		ServerURL:     "http://127.0.0.1:1",
		ComputerToken: "tok",
		DataDir:       datadir.ComputerDir(root),
		UseSidecar:    false,
		Logger:        slog.New(slog.DiscardHandler),
	}

	first, err := NewComputerRunner(cfg)
	if err != nil {
		t.Fatalf("NewComputerRunner first: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := first.Start(ctx); err != nil {
		t.Fatalf("first.Start: %v", err)
	}
	defer first.Shutdown(false)

	second, err := NewComputerRunner(cfg)
	if err != nil {
		t.Fatalf("NewComputerRunner second: %v", err)
	}
	if err := second.Start(ctx); !errors.Is(err, ErrAlreadyLocked) {
		second.Shutdown(false)
		t.Fatalf("second.Start = %v, want ErrAlreadyLocked", err)
	}

	// First runner's control socket and PID file must remain intact.
	ctl := NewControlClient(datadir.ComputerControlSocket(root))
	probeCtx, probeCancel := context.WithTimeout(context.Background(), time.Second)
	defer probeCancel()
	var st ComputerStatus
	if err := ctl.GetJSON(probeCtx, "/status", &st); err != nil {
		t.Fatalf("first runner /status failed after rejected duplicate: %v", err)
	}
	if st.PID != os.Getpid() {
		t.Fatalf("unexpected /status PID %d, want %d", st.PID, os.Getpid())
	}
}

func TestControlServerClosePreservesReplacedSocket(t *testing.T) {
	sock := datadir.DeterministicSocketPath(filepath.Join(t.TempDir(), "ctl.sock"), "test-ctl", t.TempDir())
	t.Cleanup(func() { _ = os.Remove(sock) })
	mux := http.NewServeMux()
	mux.HandleFunc("/ping", func(w http.ResponseWriter, _ *http.Request) {
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	first := NewControlServer(sock, mux)
	if err := first.Listen(); err != nil {
		t.Fatalf("first.Listen: %v", err)
	}
	second := NewControlServer(sock, mux)
	if err := second.Listen(); err != nil {
		t.Fatalf("second.Listen: %v", err)
	}
	defer second.Close()

	// Closing the superseded server must not unlink the newer server's socket.
	first.Close()

	client := NewControlClient(sock)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := client.GetJSON(ctx, "/ping", nil); err != nil {
		t.Fatalf("second server unreachable after first.Close(): %v", err)
	}
}
