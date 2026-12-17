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

func TestMemoryHygieneNoticeHysteresisAndSections(t *testing.T) {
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
	memFile := filepath.Join(memDir, "MEMORY.md")
	writeMem := func(knowledge, active int) {
		body := "# MEMORY\n## Role\n- agent\n## Key Knowledge\n" + strings.Repeat("k", knowledge) + "\n## Active Context\n" + strings.Repeat("a", active) + "\n"
		if err := os.WriteFile(memFile, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	notice := func() []string {
		return tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	}

	// 9 KiB used to trip the old 8 KiB line; it now stays quiet below the 10 KiB notice line.
	writeMem(6<<10, 3<<10)
	if got := notice(); len(got) != 0 {
		t.Fatalf("9 KiB memory should emit no notice, got %v", got)
	}

	// Crossing 10 KiB names the target, the amount to cut, and the largest sections.
	writeMem(7<<10, 4<<10)
	got := notice()
	if len(got) != 1 || !strings.Contains(got[0], "[Sumi memory notice:") ||
		!strings.Contains(got[0], "trim it to about 6 KiB") ||
		!strings.Contains(got[0], `Largest sections: "Key Knowledge" 7.0 KiB, "Active Context" 4.0 KiB`) ||
		!strings.Contains(got[0], "do not check sizes yourself") {
		t.Fatalf("expected memory notice at 11 KiB, got %v", got)
	}

	// Quiet during the cooldown, then repeats while still above the line.
	for i := 0; i < memoryNoticeCooldownTurns-1; i++ {
		if n := notice(); len(n) != 0 {
			t.Fatalf("turn +%d should be cooled down, got %v", i+1, n)
		}
	}
	if n := notice(); len(n) != 1 {
		t.Fatalf("expected cooldown expiry re-trigger, got %v", n)
	}

	// Growth of 2 KiB bypasses the cooldown.
	writeMem(9<<10, 4<<10)
	if n := notice(); len(n) != 1 {
		t.Fatalf("expected growth bypass re-trigger, got %v", n)
	}

	// Trimming below the line clears state; hovering between target and line stays quiet.
	writeMem(5<<10, 4<<10)
	for i := 0; i < memoryNoticeCooldownTurns+1; i++ {
		if n := notice(); len(n) != 0 {
			t.Fatalf("expected silence below the notice line, got %v", n)
		}
	}
	writeMem(7<<10, 4<<10)
	if n := notice(); len(n) != 1 {
		t.Fatalf("expected immediate trigger after re-crossing, got %v", n)
	}
}

func TestNotesHygieneNoticeByFileSizeAndTotal(t *testing.T) {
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
	notice := func() []string {
		return tracker.applySnapshot(collectTurnHygieneSnapshot(spec, home, memDir, now))
	}

	if got := notice(); len(got) != 0 {
		t.Fatalf("dotfiles and symlinks must be ignored, got %v", got)
	}

	// Many small files totalling ~94 KiB (Ship's real shape) no longer trigger anything.
	for i := 0; i < 20; i++ {
		_ = os.WriteFile(filepath.Join(notesDir, fmt.Sprintf("n%02d.md", i)), []byte(strings.Repeat("n", 4700)), 0o600)
	}
	if got := notice(); len(got) != 0 {
		t.Fatalf("20 small notes should emit no notice, got %v", got)
	}

	// A single oversized note is named with its size.
	_ = os.WriteFile(filepath.Join(notesDir, "sumi.md"), []byte(strings.Repeat("b", 40<<10)), 0o600)
	got := notice()
	if len(got) != 1 || !strings.Contains(got[0], "sumi.md is 40.0 KiB") || !strings.Contains(got[0], "split notes above 32 KiB") {
		t.Fatalf("expected oversized note notice, got %v", got)
	}
	// Same oversized set stays quiet until the long cooldown passes.
	for i := 0; i < notesNoticeCooldownTurns-1; i++ {
		if n := notice(); len(n) != 0 {
			t.Fatalf("turn +%d should be cooled down, got %v", i+1, n)
		}
	}
	if n := notice(); len(n) != 1 {
		t.Fatalf("expected notes cooldown expiry re-trigger, got %v", n)
	}
	// A newly oversized file re-triggers at once.
	_ = os.WriteFile(filepath.Join(notesDir, "quiet.md"), []byte(strings.Repeat("q", 33<<10)), 0o600)
	if n := notice(); len(n) != 1 || !strings.Contains(n[0], "sumi.md is 40.0 KiB, quiet.md is 33.0 KiB") {
		t.Fatalf("expected re-trigger on new oversized note, got %v", n)
	}

	// Splitting everything below 32 KiB clears the notice.
	_ = os.Remove(filepath.Join(notesDir, "sumi.md"))
	_ = os.Remove(filepath.Join(notesDir, "quiet.md"))
	if n := notice(); len(n) != 0 {
		t.Fatalf("expected silence after splitting, got %v", n)
	}

	// The loose total backstop still fires.
	for i := 0; i < 9; i++ {
		_ = os.WriteFile(filepath.Join(notesDir, fmt.Sprintf("big%d.md", i)), []byte(strings.Repeat("t", 20<<10)), 0o600)
	}
	if n := notice(); len(n) != 1 || !strings.Contains(n[0], "above 256 KiB") {
		t.Fatalf("expected total backstop notice, got %v", n)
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
