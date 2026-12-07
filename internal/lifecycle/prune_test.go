package lifecycle

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/agenthost"
	"github.com/abcdlsj/sumi/internal/datadir"
)

func TestPruneReleasesPreservesRecentActiveAndLiveSidecar(t *testing.T) {
	root := t.TempDir()
	releasesDir := datadir.ReleasesDir(root)

	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	makeRelease := func(dirName, content string, mod time.Time) string {
		t.Helper()
		dir := filepath.Join(releasesDir, dirName)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		bin := filepath.Join(dir, "sumi")
		if err := os.WriteFile(bin, []byte(content), 0o700); err != nil {
			t.Fatalf("write %s: %v", bin, err)
		}
		if err := os.Chtimes(bin, mod, mod); err != nil {
			t.Fatalf("chtimes %s: %v", bin, err)
		}
		return bin
	}

	// Create 6 releases ordered oldest -> newest.
	_ = makeRelease("rel-old-1", "binary-old-1", base.Add(1*time.Hour))
	activeBin := makeRelease("rel-active-old", "binary-active", base.Add(2*time.Hour))
	sidecarBin := makeRelease("rel-sidecar-old", "binary-sidecar-drifted-hash", base.Add(3*time.Hour))
	_ = makeRelease("rel-keep-3", "binary-keep-3", base.Add(4*time.Hour))
	_ = makeRelease("rel-keep-2", "binary-keep-2", base.Add(5*time.Hour))
	_ = makeRelease("rel-keep-1", "binary-keep-1", base.Add(6*time.Hour))
	_ = makeRelease("rel-dead-sidecar", "binary-dead-sidecar", base.Add(30*time.Minute))

	// Point ~/.sumi/bin/sumi at rel-active-old.
	if err := updateActiveSymlink(root, activeBin); err != nil {
		t.Fatalf("update active symlink: %v", err)
	}

	// Write a live agent-host host.json referencing sidecarBin's actual hash (whose dir name
	// "rel-sidecar-old" deliberately does not match hash[:12], simulating macOS ad-hoc signing).
	sidecarHash, err := FileHash(sidecarBin)
	if err != nil {
		t.Fatalf("hash sidecar: %v", err)
	}
	liveMetaDir := filepath.Join(datadir.ComputerDir(root), "agents", "agent-live")
	if err := os.MkdirAll(liveMetaDir, 0o700); err != nil {
		t.Fatal(err)
	}
	liveMeta, _ := json.Marshal(agenthost.Meta{PID: os.Getpid(), BuildHash: sidecarHash})
	if err := os.WriteFile(agenthost.MetaPath(liveMetaDir), liveMeta, 0o600); err != nil {
		t.Fatal(err)
	}

	// Write a stale agent-host host.json with an unalive PID; its release must NOT be protected.
	deadBin := filepath.Join(releasesDir, "rel-dead-sidecar", "sumi")
	deadHash, _ := FileHash(deadBin)
	deadMetaDir := filepath.Join(datadir.ComputerDir(root), "agents", "agent-dead")
	if err := os.MkdirAll(deadMetaDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deadMeta, _ := json.Marshal(agenthost.Meta{PID: 99999999, BuildHash: deadHash})
	if err := os.WriteFile(agenthost.MetaPath(deadMetaDir), deadMeta, 0o600); err != nil {
		t.Fatal(err)
	}

	removed, err := PruneReleases(root, 3)
	if err != nil {
		t.Fatalf("PruneReleases: %v", err)
	}
	if removed != 2 {
		t.Fatalf("removed = %d, want 2 (rel-old-1 and rel-dead-sidecar)", removed)
	}

	for _, mustExist := range []string{"rel-active-old", "rel-sidecar-old", "rel-keep-3", "rel-keep-2", "rel-keep-1"} {
		if _, err := os.Stat(filepath.Join(releasesDir, mustExist)); err != nil {
			t.Errorf("expected %s to be preserved: %v", mustExist, err)
		}
	}
	for _, mustRemove := range []string{"rel-old-1", "rel-dead-sidecar"} {
		if _, err := os.Stat(filepath.Join(releasesDir, mustRemove)); !os.IsNotExist(err) {
			t.Errorf("expected %s to be removed", mustRemove)
		}
	}
}

func TestPruneBackupsKeepsNewestAndIgnoresUnrelated(t *testing.T) {
	root := t.TempDir()
	backupsDir := datadir.BackupsDir(root)
	if err := os.MkdirAll(backupsDir, 0o700); err != nil {
		t.Fatal(err)
	}

	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	names := []string{
		"sumi-20261201-010000.db",
		"sumi-20261202-010000.db",
		"sumi-20261203-010000.db",
		"sumi-20261204-010000.db",
		"sumi-20261205-010000.db",
	}
	for i, name := range names {
		p := filepath.Join(backupsDir, name)
		if err := os.WriteFile(p, []byte("db"), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := base.Add(time.Duration(i) * time.Hour)
		if err := os.Chtimes(p, mt, mt); err != nil {
			t.Fatal(err)
		}
	}
	// Unrelated file must not be touched.
	keepNote := filepath.Join(backupsDir, "README.txt")
	if err := os.WriteFile(keepNote, []byte("manual"), 0o600); err != nil {
		t.Fatal(err)
	}

	removed, err := PruneBackups(root, 2)
	if err != nil {
		t.Fatalf("PruneBackups: %v", err)
	}
	if removed != 3 {
		t.Fatalf("removed = %d, want 3", removed)
	}

	for _, name := range names[:3] {
		if _, err := os.Stat(filepath.Join(backupsDir, name)); !os.IsNotExist(err) {
			t.Errorf("expected old backup %s to be removed", name)
		}
	}
	for _, name := range names[3:] {
		if _, err := os.Stat(filepath.Join(backupsDir, name)); err != nil {
			t.Errorf("expected recent backup %s to remain: %v", name, err)
		}
	}
	if _, err := os.Stat(keepNote); err != nil {
		t.Errorf("unrelated file should remain: %v", err)
	}
}
