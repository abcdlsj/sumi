package computer

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestMemoryHygieneNoticeCooldownAndGrowth(t *testing.T) {
	home := t.TempDir()
	memDir := filepath.Join(home, "memory")
	notesDir := filepath.Join(memDir, "notes")
	if err := os.MkdirAll(notesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	spec := protocol.AssignedAgentSpec{
		DriverKind:   domain.DriverACP,
		DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderPi},
	}
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	var tracker turnHygieneTracker

	// Healthy MEMORY.md (<= 8 KiB) emits no notice.
	memFile := filepath.Join(memDir, "MEMORY.md")
	_ = os.WriteFile(memFile, []byte(strings.Repeat("a", 6<<10)), 0o600)
	if got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(got) != 0 {
		t.Fatalf("healthy memory should emit no notices, got %v", got)
	}

	// Crossing 8 KiB triggers a memory notice immediately.
	_ = os.WriteFile(memFile, []byte(strings.Repeat("a", 9<<10)), 0o600)
	got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	if len(got) != 1 || !strings.Contains(got[0], "[Sumi memory notice:") || !strings.Contains(got[0], "target <=8 KiB") {
		t.Fatalf("expected memory notice at 9 KiB, got %v", got)
	}

	// Subsequent turns with little/no growth stay quiet during the 5-turn cooldown.
	for i := 0; i < memoryNoticeCooldownTurns-1; i++ {
		if n := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(n) != 0 {
			t.Fatalf("turn +%d should be cooled down, got %v", i+1, n)
		}
	}

	// 5th turn after notice re-triggers.
	got = tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	if len(got) != 1 || !strings.Contains(got[0], "[Sumi memory notice:") {
		t.Fatalf("expected cooldown expiry re-trigger, got %v", got)
	}

	// Significant growth (>= 2 KiB) bypasses cooldown immediately.
	_ = os.WriteFile(memFile, []byte(strings.Repeat("a", 12<<10)), 0o600)
	got = tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	if len(got) != 1 || !strings.Contains(got[0], "[Sumi memory notice:") {
		t.Fatalf("expected growth bypass re-trigger, got %v", got)
	}

	// Pruning back below 8 KiB clears state; crossing again triggers immediately.
	_ = os.WriteFile(memFile, []byte(strings.Repeat("a", 4<<10)), 0o600)
	if n := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(n) != 0 {
		t.Fatalf("expected silence after pruning, got %v", n)
	}
	_ = os.WriteFile(memFile, []byte(strings.Repeat("a", 9<<10)), 0o600)
	if n := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(n) != 1 {
		t.Fatalf("expected immediate trigger after re-breach, got %v", n)
	}
}

func TestNotesHygieneNoticeByFileCountAndSize(t *testing.T) {
	home := t.TempDir()
	memDir := filepath.Join(home, "memory")
	notesDir := filepath.Join(memDir, "notes")
	if err := os.MkdirAll(notesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(memDir, "MEMORY.md"), []byte("# Memory\nshort"), 0o600)
	// Hidden file and symlink must not be counted.
	_ = os.WriteFile(filepath.Join(notesDir, ".DS_Store"), []byte(strings.Repeat("x", 80<<10)), 0o600)
	_ = os.Symlink(filepath.Join(memDir, "MEMORY.md"), filepath.Join(notesDir, "link.md"))

	spec := protocol.AssignedAgentSpec{
		DriverKind:   domain.DriverACP,
		DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderClaude},
	}
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	var tracker turnHygieneTracker

	if got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(got) != 0 {
		t.Fatalf("dotfiles and symlinks must be ignored, got %v", got)
	}

	// Create 17 small note files (> 16 soft file cap).
	for i := 0; i < memoryNotesSoftFiles+1; i++ {
		_ = os.WriteFile(filepath.Join(notesDir, fmt.Sprintf("n%02d.md", i)), []byte("note"), 0o600)
	}
	got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	if len(got) != 1 || !strings.Contains(got[0], "17 files") || !strings.Contains(got[0], "target <=16 files / 64 KiB") {
		t.Fatalf("expected notes count hygiene notice, got %v", got)
	}

	// Remove files down to 1 big note > 64 KiB -> resets on drop, triggers on byte cap.
	entries, _ := os.ReadDir(notesDir)
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), ".") && e.Name() != "link.md" {
			_ = os.Remove(filepath.Join(notesDir, e.Name()))
		}
	}
	_ = tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	_ = os.WriteFile(filepath.Join(notesDir, "big.md"), []byte(strings.Repeat("b", 70<<10)), 0o600)
	got = tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	if len(got) != 1 || !strings.Contains(got[0], "1 files / 70.0 KiB") {
		t.Fatalf("expected notes byte hygiene notice, got %v", got)
	}
}

func TestSessionRecycleProximityAcrossProviders(t *testing.T) {
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	writeSession := func(t *testing.T, home, name string, rec map[string]any) {
		t.Helper()
		raw, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, name), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("agy flagship warns at 180K/240K and cools down", func(t *testing.T) {
		home := t.TempDir()
		memDir := filepath.Join(home, "memory")
		spec := protocol.AssignedAgentSpec{
			DriverKind:   domain.DriverACP,
			DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderAgy, AgyModel: "gemini-4-neon"},
		}
		var tracker turnHygieneTracker

		// 170K < 75% of 240K (180K): no notice.
		writeSession(t, home, "agy-session.json", map[string]any{
			"session_id":          "s1",
			"active_model":        "gemini-4-neon",
			"last_active_at":      now.Add(-5 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 170_000,
			"last_context_window": 1_048_576,
		})
		if got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(got) != 0 {
			t.Fatalf("below 75%% should not warn, got %v", got)
		}

		// 185K >= 180K: emits recycle notice.
		writeSession(t, home, "agy-session.json", map[string]any{
			"session_id":          "s1",
			"active_model":        "gemini-4-neon",
			"last_active_at":      now.Add(-2 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 185_000,
			"last_context_window": 1_048_576,
		})
		snap := collectTurnHygieneSnapshot(spec, home, memDir, now)
		if snap.session.hardCeiling != 240_000 {
			t.Fatalf("expected agy flagship hardCeiling 240000, got %d", snap.session.hardCeiling)
		}
		got := tracker.applySnapshot(snap)
		if len(got) != 1 || !strings.Contains(got[0], "[Sumi session notice:") || !strings.Contains(got[0], "do not stop early") || strings.Contains(got[0], "K/") {
			t.Fatalf("expected agy flagship recycle notice without scary ratio, got %v", got)
		}

		// Cooldown for next 2 turns on same session.
		for i := 0; i < recycleNoticeCooldownTurns-1; i++ {
			if n := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(n) != 0 {
				t.Fatalf("expected cooldown on turn +%d, got %v", i+1, n)
			}
		}
		// 3rd turn re-reminds.
		if n := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(n) != 1 {
			t.Fatalf("expected re-remind after cooldown, got %v", n)
		}

		// New session ID notifies immediately without waiting for cooldown.
		writeSession(t, home, "agy-session.json", map[string]any{
			"session_id":          "s2",
			"active_model":        "gemini-4-neon",
			"last_active_at":      now.Add(-1 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 190_000,
			"last_context_window": 1_048_576,
		})
		if n := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(n) != 1 {
			t.Fatalf("new session should warn immediately, got %v", n)
		}
	})

	t.Run("skips when cold recycle or hard recycle will already happen", func(t *testing.T) {
		home := t.TempDir()
		memDir := filepath.Join(home, "memory")
		spec := protocol.AssignedAgentSpec{
			DriverKind:   domain.DriverACP,
			DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderAgy, AgyModel: "gemini-4-hydrogen"},
		}
		var tracker turnHygieneTracker

		// Idle >= 60m with >64K tokens: cold recycle will start fresh anyway -> skip.
		writeSession(t, home, "agy-session.json", map[string]any{
			"session_id":          "s-cold",
			"last_active_at":      now.Add(-75 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 130_000,
			"last_context_window": 1_048_576,
		})
		if got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(got) != 0 {
			t.Fatalf("cold-recycling session must not warn, got %v", got)
		}

		// Already above 160K light hard ceiling: loadSavedSession recycles on startup -> skip.
		writeSession(t, home, "agy-session.json", map[string]any{
			"session_id":          "s-over",
			"last_active_at":      now.Add(-1 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 170_000,
			"last_context_window": 1_048_576,
		})
		if got := tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now)); len(got) != 0 {
			t.Fatalf("already-over-ceiling session must not warn, got %v", got)
		}
	})

	t.Run("pi and claude respect 400K ceiling and custom context_window", func(t *testing.T) {
		home := t.TempDir()
		memDir := filepath.Join(home, "memory")

		piSpec := protocol.AssignedAgentSpec{
			DriverKind:   domain.DriverACP,
			DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderPi},
		}
		writeSession(t, home, "pi-session.json", map[string]any{
			"session_file":        "/tmp/pi-1.jsonl",
			"last_active_at":      now.Add(-2 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 310_000,
			"last_context_window": 1_000_000,
		})
		var piTracker turnHygieneTracker
		piSnap := collectTurnHygieneSnapshot(piSpec, home, memDir, now)
		if piSnap.session.hardCeiling != 400_000 {
			t.Fatalf("expected pi hardCeiling 400000, got %d", piSnap.session.hardCeiling)
		}
		got := piTracker.applySnapshot(piSnap)
		if len(got) != 1 || !strings.Contains(got[0], "[Sumi session notice:") {
			t.Fatalf("expected pi recycle notice, got %v", got)
		}

		// Custom 200K context_window on claude clamps hard ceiling to 85% (170K), warns at 75% (127.5K).
		claudeSpec := protocol.AssignedAgentSpec{
			DriverKind:   domain.DriverACP,
			DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderClaude, ContextWindow: 200_000},
		}
		writeSession(t, home, "claude-session.json", map[string]any{
			"session_id":          "c1",
			"last_active_at":      now.Add(-2 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 135_000,
			"last_context_window": 600_000,
		})
		var claudeTracker turnHygieneTracker
		claudeSnap := collectTurnHygieneSnapshot(claudeSpec, home, memDir, now)
		if claudeSnap.session.hardCeiling != 170_000 {
			t.Fatalf("expected claude custom-window hardCeiling 170000, got %d", claudeSnap.session.hardCeiling)
		}
		got = claudeTracker.applySnapshot(claudeSnap)
		if len(got) != 1 || !strings.Contains(got[0], "[Sumi session notice:") {
			t.Fatalf("expected claude custom-window recycle notice, got %v", got)
		}

		// Explicit 600K context_window on a 1M model raises hard ceiling to 85% (510K) instead of clamping at 400K.
		claudeBigSpec := protocol.AssignedAgentSpec{
			DriverKind:   domain.DriverACP,
			DriverConfig: domain.DriverConfig{Provider: domain.ACPProviderClaude, ContextWindow: 600_000},
		}
		writeSession(t, home, "claude-session.json", map[string]any{
			"session_id":          "c2",
			"last_active_at":      now.Add(-2 * time.Minute).Format(time.RFC3339Nano),
			"last_context_tokens": 390_000,
			"last_context_window": 1_000_000,
		})
		var claudeBigTracker turnHygieneTracker
		claudeBigSnap := collectTurnHygieneSnapshot(claudeBigSpec, home, memDir, now)
		if claudeBigSnap.session.hardCeiling != 510_000 {
			t.Fatalf("expected claude explicit 600K window hardCeiling 510000, got %d", claudeBigSnap.session.hardCeiling)
		}
		got = claudeBigTracker.applySnapshot(claudeBigSnap)
		if len(got) != 1 || !strings.Contains(got[0], "[Sumi session notice:") {
			t.Fatalf("expected claude explicit 600K window recycle notice, got %v", got)
		}
	})
}
