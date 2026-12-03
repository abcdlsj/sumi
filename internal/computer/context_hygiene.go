package computer

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	agydriver "github.com/abcdlsj/sumi/internal/driver/agy"
	claudedriver "github.com/abcdlsj/sumi/internal/driver/claude"
	codexdriver "github.com/abcdlsj/sumi/internal/driver/codex"
	pidriver "github.com/abcdlsj/sumi/internal/driver/pi"
	"github.com/abcdlsj/sumi/internal/protocol"
)

const (
	memoryNoticeCooldownTurns = 5
	memoryNoticeGrowthBytes   = 2 << 10
	notesNoticeGrowthBytes    = 16 << 10
	notesNoticeGrowthFiles    = 4

	recycleWarnRatio           = 0.75
	recycleWindowRatio         = 0.85
	recycleNoticeCooldownTurns = 3
)

type memoryUsageSnapshot struct {
	memBytes   int64
	notesBytes int64
	notesFiles int
}

type sessionRecycleSnapshot struct {
	sessionKey    string
	contextTokens int
	hardCeiling   int
	approaching   bool
}

type turnHygieneSnapshot struct {
	spec      protocol.AssignedAgentSpec
	memoryDir string
	mem       memoryUsageSnapshot
	session   sessionRecycleSnapshot
}

// turnHygieneTracker throttles lightweight per-turn UserPrompt notices for memory hygiene
// and upcoming session hard-recycle handoffs without ever mutating the SystemPrompt.
type turnHygieneTracker struct {
	turnSeq int

	lastMemNoticeTurn int
	lastMemBytes      int64
	lastNotesBytes    int64
	lastNotesFiles    int

	lastRecycleSession    string
	lastRecycleNoticeTurn int
}

func (t *turnHygieneTracker) reset() {
	*t = turnHygieneTracker{}
}

func collectTurnHygieneSnapshot(spec protocol.AssignedAgentSpec, homeDir, memoryDir string, now time.Time) turnHygieneSnapshot {
	return turnHygieneSnapshot{
		spec:      spec,
		memoryDir: memoryDir,
		mem:       inspectMemoryUsage(memoryDir),
		session:   inspectSessionRecycleProximity(spec, homeDir, now),
	}
}

func (t *turnHygieneTracker) applySnapshot(snap turnHygieneSnapshot) []string {
	t.turnSeq++
	var notices []string
	if n := t.memoryNotice(snap.spec, snap.memoryDir, snap.mem); n != "" {
		notices = append(notices, n)
	}
	if n := t.recycleNotice(snap.spec, snap.memoryDir, snap.session); n != "" {
		notices = append(notices, n)
	}
	return notices
}

func (t *turnHygieneTracker) memoryNotice(spec protocol.AssignedAgentSpec, memoryDir string, u memoryUsageSnapshot) string {
	memOver := u.memBytes > memorySoftLimit
	notesOver := u.notesBytes > memoryNotesSoftLimit || u.notesFiles > memoryNotesSoftFiles
	if !memOver && !notesOver {
		t.lastMemNoticeTurn = 0
		t.lastMemBytes = 0
		t.lastNotesBytes = 0
		t.lastNotesFiles = 0
		return ""
	}
	due := t.lastMemNoticeTurn == 0 ||
		(t.turnSeq-t.lastMemNoticeTurn) >= memoryNoticeCooldownTurns ||
		(memOver && u.memBytes >= t.lastMemBytes+memoryNoticeGrowthBytes) ||
		(notesOver && (u.notesBytes >= t.lastNotesBytes+notesNoticeGrowthBytes || u.notesFiles >= t.lastNotesFiles+notesNoticeGrowthFiles))
	if !due {
		return ""
	}
	t.lastMemNoticeTurn = t.turnSeq
	t.lastMemBytes = u.memBytes
	t.lastNotesBytes = u.notesBytes
	t.lastNotesFiles = u.notesFiles

	memFile, notesDir := memoryPaths(spec.DriverKind, memoryDir)
	var parts []string
	if memOver {
		parts = append(parts, fmt.Sprintf("%s is %.1f KiB (target <=%d KiB; fresh sessions truncate above %d KiB)",
			memFile, float64(u.memBytes)/1024, memorySoftLimit>>10, startupMemoryLimit>>10))
	}
	if notesOver {
		parts = append(parts, fmt.Sprintf("%s has %d files / %.1f KiB (target <=%d files / %d KiB)",
			notesDir, u.notesFiles, float64(u.notesBytes)/1024, memoryNotesSoftFiles, memoryNotesSoftLimit>>10))
	}
	return fmt.Sprintf("[Sumi memory notice: %s. Before finishing, prune completed items from \"Active Context\", move bulky details into topic files in %s, and merge or remove obsolete notes.]",
		strings.Join(parts, "; "), notesDir)
}

func (t *turnHygieneTracker) recycleNotice(spec protocol.AssignedAgentSpec, memoryDir string, s sessionRecycleSnapshot) string {
	if !s.approaching || s.sessionKey == "" || s.hardCeiling <= 0 {
		t.lastRecycleSession = ""
		t.lastRecycleNoticeTurn = 0
		return ""
	}
	due := t.lastRecycleSession != s.sessionKey ||
		t.lastRecycleNoticeTurn == 0 ||
		(t.turnSeq-t.lastRecycleNoticeTurn) >= recycleNoticeCooldownTurns
	if !due {
		return ""
	}
	t.lastRecycleSession = s.sessionKey
	t.lastRecycleNoticeTurn = t.turnSeq

	memFile, notesDir := memoryPaths(spec.DriverKind, memoryDir)
	return fmt.Sprintf("[Sumi session notice: context is at ~%dK/%dK tokens and will recycle into a fresh session soon. Before finishing this turn, update \"Active Context\" in %s (prune finished items, keep only live state and links to %s) so the next session resumes cleanly.]",
		(s.contextTokens+500)/1000, (s.hardCeiling+500)/1000, memFile, notesDir)
}

func inspectMemoryUsage(memoryDir string) memoryUsageSnapshot {
	var out memoryUsageSnapshot
	if strings.TrimSpace(memoryDir) == "" {
		return out
	}
	if fi, err := os.Stat(filepath.Join(memoryDir, "MEMORY.md")); err == nil && !fi.IsDir() {
		out.memBytes = fi.Size()
	}
	notesRoot := filepath.Join(memoryDir, "notes")
	_ = filepath.WalkDir(notesRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if path == notesRoot {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || d.IsDir() {
			return nil
		}
		if fi, infoErr := d.Info(); infoErr == nil && fi.Mode().IsRegular() {
			out.notesFiles++
			out.notesBytes += fi.Size()
		}
		return nil
	})
	return out
}

type persistedSessionUsage struct {
	SessionID         string `json:"session_id"`
	SessionFile       string `json:"session_file"`
	ActiveModel       string `json:"active_model"`
	LastActiveAt      string `json:"last_active_at"`
	LastContextTokens int    `json:"last_context_tokens"`
	LastContextWindow int    `json:"last_context_window"`
}

func inspectSessionRecycleProximity(spec protocol.AssignedAgentSpec, homeDir string, now time.Time) sessionRecycleSnapshot {
	if spec.DriverKind != domain.DriverACP || strings.TrimSpace(homeDir) == "" {
		return sessionRecycleSnapshot{}
	}
	var filename string
	var coldIdle time.Duration
	var coldMin int
	switch spec.DriverConfig.Provider {
	case domain.ACPProviderAgy:
		filename = "agy-session.json"
		coldIdle = agydriver.DefaultColdRecycleIdle
		coldMin = agydriver.DefaultColdRecycleMinTokens
	case domain.ACPProviderPi:
		filename = "pi-session.json"
		coldIdle = pidriver.DefaultColdRecycleIdle
		coldMin = pidriver.DefaultColdRecycleMinTokens
	case domain.ACPProviderClaude:
		filename = "claude-session.json"
		coldIdle = claudedriver.DefaultColdRecycleIdle
		coldMin = claudedriver.DefaultColdRecycleMinTokens
	case domain.ACPProviderCodex:
		filename = "codex-session.json"
		coldIdle = codexdriver.DefaultColdRecycleIdle
		coldMin = codexdriver.DefaultColdRecycleMinTokens
	default:
		return sessionRecycleSnapshot{}
	}
	raw, err := os.ReadFile(filepath.Join(homeDir, filename))
	if err != nil {
		return sessionRecycleSnapshot{}
	}
	var s persistedSessionUsage
	if json.Unmarshal(raw, &s) != nil || s.LastContextTokens <= 0 {
		return sessionRecycleSnapshot{}
	}
	sessionKey := s.SessionID
	if sessionKey == "" {
		sessionKey = s.SessionFile
	}
	if sessionKey == "" {
		return sessionRecycleSnapshot{}
	}
	if s.LastActiveAt != "" {
		if t, err := time.Parse(time.RFC3339Nano, s.LastActiveAt); err == nil {
			if s.LastContextTokens > coldMin && now.Sub(t) >= coldIdle {
				// Driver will cold-recycle before running this turn, so this turn starts fresh.
				return sessionRecycleSnapshot{}
			}
		}
	}

	var hardLimit int
	switch spec.DriverConfig.Provider {
	case domain.ACPProviderAgy:
		model := spec.DriverConfig.AgyModel
		if model == "" {
			model = s.ActiveModel
		}
		hardLimit = agydriver.ModelHardRecycleDefault(model)
	case domain.ACPProviderPi:
		hardLimit = pidriver.DefaultHardRecycleTokens
	case domain.ACPProviderClaude:
		hardLimit = claudedriver.DefaultHardRecycleTokens
	case domain.ACPProviderCodex:
		hardLimit = codexdriver.DefaultHardRecycleTokens
	}
	effWindow := minPositive(spec.DriverConfig.ContextWindow, s.LastContextWindow)
	hardCeiling := capByWindow(effWindow, hardLimit, recycleWindowRatio)
	if hardCeiling <= 0 {
		return sessionRecycleSnapshot{}
	}
	// If already over hardCeiling, driver recycles on load/startup so this turn will be fresh.
	if s.LastContextTokens > hardCeiling {
		return sessionRecycleSnapshot{}
	}
	warnAt := int(float64(hardCeiling) * recycleWarnRatio)
	return sessionRecycleSnapshot{
		sessionKey:    sessionKey,
		contextTokens: s.LastContextTokens,
		hardCeiling:   hardCeiling,
		approaching:   warnAt > 0 && s.LastContextTokens >= warnAt,
	}
}

func minPositive(a, b int) int {
	switch {
	case a > 0 && b > 0:
		return min(a, b)
	case a > 0:
		return a
	case b > 0:
		return b
	default:
		return 0
	}
}

func capByWindow(window, limit int, ratio float64) int {
	if limit <= 0 {
		return 0
	}
	if window > 0 {
		if c := int(float64(window) * ratio); c > 0 && c < limit {
			return c
		}
	}
	return limit
}
