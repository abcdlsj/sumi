package computer

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSweepUnassignedAgentDirs(t *testing.T) {
	dataDir := t.TempDir()
	d := NewDaemon(Config{DataDir: dataDir}, nil)

	activeDir := filepath.Join(dataDir, "agents", "agent-active")
	staleDir := filepath.Join(dataDir, "agents", "agent-retired")
	for _, dir := range []string{activeDir, staleDir} {
		if err := os.MkdirAll(filepath.Join(dir, "workspace"), 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	now := time.Date(2026, 12, 5, 1, 0, 0, 0, time.UTC)

	// While offline / unsynced, sweep must not touch or mark anything.
	removed, err := d.SweepUnassignedAgentDirs(now, 7*24*time.Hour)
	if err != nil || removed != 0 {
		t.Fatalf("offline sweep should do nothing: removed=%d err=%v", removed, err)
	}
	if _, err := os.Stat(filepath.Join(staleDir, unassignedMarkerFile)); !os.IsNotExist(err) {
		t.Fatalf("offline sweep should not create marker")
	}

	// Mark daemon connected & synced with only agent-active assigned.
	d.mu.Lock()
	d.connected = true
	d.assignedSynced = true
	d.agents["agent-active"] = &hostedAgent{homeDir: activeDir}
	d.mu.Unlock()

	// First sweep marks agent-retired with .unassigned_since, does not delete yet.
	removed, err = d.SweepUnassignedAgentDirs(now, 7*24*time.Hour)
	if err != nil || removed != 0 {
		t.Fatalf("first sweep should only mark: removed=%d err=%v", removed, err)
	}
	if _, err := os.Stat(filepath.Join(staleDir, unassignedMarkerFile)); err != nil {
		t.Fatalf("expected marker on retired agent dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(activeDir, unassignedMarkerFile)); !os.IsNotExist(err) {
		t.Fatalf("active agent dir must not be marked")
	}

	// Within grace period (3 days later), retired dir is still kept.
	removed, err = d.SweepUnassignedAgentDirs(now.Add(3*24*time.Hour), 7*24*time.Hour)
	if err != nil || removed != 0 {
		t.Fatalf("within grace period should not remove: removed=%d err=%v", removed, err)
	}
	if _, err := os.Stat(staleDir); err != nil {
		t.Fatalf("retired dir should still exist within grace period: %v", err)
	}

	// After grace period (8 days later), retired dir is removed, active dir remains.
	removed, err = d.SweepUnassignedAgentDirs(now.Add(8*24*time.Hour), 7*24*time.Hour)
	if err != nil || removed != 1 {
		t.Fatalf("after grace period expected 1 removed, got %d (err=%v)", removed, err)
	}
	if _, err := os.Stat(staleDir); !os.IsNotExist(err) {
		t.Fatalf("retired dir should have been removed after grace period")
	}
	if _, err := os.Stat(activeDir); err != nil {
		t.Fatalf("active dir must remain: %v", err)
	}
}

func TestSweepStaleAgySessions(t *testing.T) {
	dataDir := t.TempDir()
	d := NewDaemon(Config{DataDir: dataDir}, nil)

	agentDir := filepath.Join(dataDir, "agents", "agent-agy")
	cliDir := filepath.Join(agentDir, "runtime", "agy", "antigravity-cli")
	for _, sub := range []string{"conversations", "brain", "annotations"} {
		if err := os.MkdirAll(filepath.Join(cliDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	settingsPath := filepath.Join(cliDir, "settings.json")
	if err := os.WriteFile(settingsPath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

	seedConv := func(id string, mod time.Time) {
		t.Helper()
		for _, ext := range []string{".db", ".db-wal", ".db-shm"} {
			p := filepath.Join(cliDir, "conversations", id+ext)
			if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(p, mod, mod); err != nil {
				t.Fatal(err)
			}
		}
		brainDir := filepath.Join(cliDir, "brain", id)
		if err := os.MkdirAll(brainDir, 0o700); err != nil {
			t.Fatal(err)
		}
		note := filepath.Join(brainDir, "note.md")
		if err := os.WriteFile(note, []byte("hi"), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(note, mod, mod)
		_ = os.Chtimes(brainDir, mod, mod)

		ann := filepath.Join(cliDir, "annotations", id+".pbtxt")
		if err := os.WriteFile(ann, []byte("a"), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(ann, mod, mod)
	}

	// 1) Two very old sessions -> should be removed.
	seedConv("conv-old-1", now.Add(-72*time.Hour))
	seedConv("conv-old-2", now.Add(-48*time.Hour))
	// 2) Old session referenced by agy-session.json -> must be preserved.
	seedConv("conv-pinned", now.Add(-60*time.Hour))
	if err := os.WriteFile(filepath.Join(agentDir, "agy-session.json"), []byte(`{"session_id":"conv-pinned"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// 3) Old DB but recently touched nested brain file -> must be preserved.
	seedConv("conv-recent-brain", now.Add(-50*time.Hour))
	recentNote := filepath.Join(cliDir, "brain", "conv-recent-brain", "fresh.md")
	if err := os.WriteFile(recentNote, []byte("fresh"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(recentNote, now.Add(-2*time.Hour), now.Add(-2*time.Hour))
	// 4) Two old sessions that happen to be in keepNewest=2 -> wait, conv-recent-brain and
	//    conv-fresh-1 are newer, so let's also test keepNewest with an idle agent below.
	seedConv("conv-fresh-1", now.Add(-3*time.Hour))

	removed, err := d.SweepStaleAgySessions(now, 24*time.Hour, 2)
	if err != nil {
		t.Fatalf("SweepStaleAgySessions: %v", err)
	}
	if removed != 2 {
		t.Fatalf("removed = %d, want 2", removed)
	}

	for _, gone := range []string{"conv-old-1", "conv-old-2"} {
		for _, p := range []string{
			filepath.Join(cliDir, "conversations", gone+".db"),
			filepath.Join(cliDir, "conversations", gone+".db-wal"),
			filepath.Join(cliDir, "conversations", gone+".db-shm"),
			filepath.Join(cliDir, "brain", gone),
			filepath.Join(cliDir, "annotations", gone+".pbtxt"),
		} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Errorf("expected %s to be removed", p)
			}
		}
	}
	for _, kept := range []string{"conv-pinned", "conv-recent-brain", "conv-fresh-1"} {
		if _, err := os.Stat(filepath.Join(cliDir, "conversations", kept+".db")); err != nil {
			t.Errorf("expected %s.db to remain: %v", kept, err)
		}
		if _, err := os.Stat(filepath.Join(cliDir, "brain", kept)); err != nil {
			t.Errorf("expected brain/%s to remain: %v", kept, err)
		}
	}
	if _, err := os.Stat(settingsPath); err != nil {
		t.Errorf("settings.json must remain: %v", err)
	}

	// Idle agent whose sessions are all > 24h old must still keep its newest `keepNewest` sessions.
	idleAgentDir := filepath.Join(dataDir, "agents", "agent-idle")
	idleConvDir := filepath.Join(idleAgentDir, "runtime", "agy", "antigravity-cli", "conversations")
	if err := os.MkdirAll(idleConvDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"idle-1", "idle-2", "idle-3", "idle-4"} {
		p := filepath.Join(idleConvDir, id+".db")
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := now.Add(-time.Duration(10-i) * 24 * time.Hour)
		_ = os.Chtimes(p, mt, mt)
	}
	removedIdle, err := d.SweepStaleAgySessions(now, 24*time.Hour, 2)
	if err != nil {
		t.Fatalf("SweepStaleAgySessions (idle): %v", err)
	}
	if removedIdle != 2 {
		t.Fatalf("idle removed = %d, want 2", removedIdle)
	}
	for _, kept := range []string{"idle-3", "idle-4"} {
		if _, err := os.Stat(filepath.Join(idleConvDir, kept+".db")); err != nil {
			t.Errorf("expected newest idle session %s to remain", kept)
		}
	}
}
