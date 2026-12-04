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
