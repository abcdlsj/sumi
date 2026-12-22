package computer

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver/ryndriver"
	"github.com/abcdlsj/sumi/internal/protocol"
)

const (
	memoryNoticeCooldownTurns = 5
	memoryNoticeGrowthBytes   = 2 << 10
	notesNoticeCooldownTurns  = 20
	notesNoticeGrowthBytes    = 32 << 10
	memoryNoticeTopSections   = 3

	recycleWarnRatio           = 0.75
	recycleNoticeCooldownTurns = 3
)

type sizedItem struct {
	name  string
	bytes int64
}

type memoryUsageSnapshot struct {
	memBytes int64
	// memSections lists MEMORY.md's largest heading sections, biggest first.
	memSections []sizedItem
	notesBytes  int64
	notesFiles  int
	// bigNotes lists note files above noteFileNoticeBytes, biggest first.
	bigNotes []sizedItem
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

	lastNotesNoticeTurn int
	lastNotesKey        string
	lastNotesBytes      int64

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
	if n := t.notesNotice(snap.spec, snap.memoryDir, snap.mem); n != "" {
		notices = append(notices, n)
	}
	if n := t.recycleNotice(snap.spec, snap.memoryDir, snap.session); n != "" {
		notices = append(notices, n)
	}
	return notices
}

// memoryNotice asks the Agent to trim MEMORY.md once it crosses memoryNoticeBytes, naming the
// target size and the largest sections so the Agent never has to measure files itself.
func (t *turnHygieneTracker) memoryNotice(spec protocol.AssignedAgentSpec, memoryDir string, u memoryUsageSnapshot) string {
	if u.memBytes <= memoryNoticeBytes {
		t.lastMemNoticeTurn = 0
		t.lastMemBytes = 0
		return ""
	}
	due := t.lastMemNoticeTurn == 0 ||
		(t.turnSeq-t.lastMemNoticeTurn) >= memoryNoticeCooldownTurns ||
		u.memBytes >= t.lastMemBytes+memoryNoticeGrowthBytes
	if !due {
		return ""
	}
	t.lastMemNoticeTurn = t.turnSeq
	t.lastMemBytes = u.memBytes

	memFile, notesDir := memoryPaths(spec.DriverKind, memoryDir)
	var sections []string
	for _, sec := range u.memSections {
		sections = append(sections, fmt.Sprintf("%q %s", sec.name, kib(sec.bytes)))
	}
	largest := ""
	if len(sections) > 0 {
		largest = " Largest sections: " + strings.Join(sections, ", ") + "."
	}
	return fmt.Sprintf("[Sumi memory notice: %s is %s; fresh sessions truncate it above %d KiB. In one pass, trim it to about %d KiB (cut ~%s): delete finished items from \"Active Context\" and move details into topic files in %s.%s Sumi measures memory and will notify you again if needed, so do not check sizes yourself.]",
		memFile, kib(u.memBytes), startupMemoryLimit>>10, memoryTargetBytes>>10, kib(u.memBytes-memoryTargetBytes), notesDir, largest)
}

// notesNotice flags note files large enough to be costly to read, plus a loose backstop on the
// whole directory. Notes are never injected into context, so their total size alone is cheap.
func (t *turnHygieneTracker) notesNotice(spec protocol.AssignedAgentSpec, memoryDir string, u memoryUsageSnapshot) string {
	totalOver := u.notesBytes > notesTotalNoticeBytes
	if len(u.bigNotes) == 0 && !totalOver {
		t.lastNotesNoticeTurn = 0
		t.lastNotesKey = ""
		t.lastNotesBytes = 0
		return ""
	}
	var names []string
	for _, f := range u.bigNotes {
		names = append(names, f.name)
	}
	key := fmt.Sprintf("%s|%t", strings.Join(names, ","), totalOver)
	due := t.lastNotesNoticeTurn == 0 ||
		key != t.lastNotesKey ||
		(t.turnSeq-t.lastNotesNoticeTurn) >= notesNoticeCooldownTurns ||
		u.notesBytes >= t.lastNotesBytes+notesNoticeGrowthBytes
	if !due {
		return ""
	}
	t.lastNotesNoticeTurn = t.turnSeq
	t.lastNotesKey = key
	t.lastNotesBytes = u.notesBytes

	_, notesDir := memoryPaths(spec.DriverKind, memoryDir)
	var parts []string
	if len(u.bigNotes) > 0 {
		var files []string
		for _, f := range u.bigNotes {
			files = append(files, fmt.Sprintf("%s is %s", f.name, kib(f.bytes)))
		}
		parts = append(parts, fmt.Sprintf("%s (split notes above %d KiB by topic)", strings.Join(files, ", "), noteFileNoticeBytes>>10))
	}
	if totalOver {
		parts = append(parts, fmt.Sprintf("the directory holds %s in %d files (above %d KiB)", kib(u.notesBytes), u.notesFiles, notesTotalNoticeBytes>>10))
	}
	return fmt.Sprintf("[Sumi memory notice: in %s, %s. Notes cost tokens only when read, so keep each file focused and drop history that git, CHANGELOG, or Sumi messages already keep. Sumi measures sizes, so do not check them yourself.]",
		notesDir, strings.Join(parts, "; "))
}

func kib(n int64) string {
	return fmt.Sprintf("%.1f KiB", float64(n)/1024)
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
	return fmt.Sprintf("[Sumi session notice: this session will rotate into a fresh session after a future turn (not a hard context limit — you still have headroom in this turn). Finish this turn's work as usual; do not stop early or defer work to the next session. Right before finishing, sync \"Active Context\" in %s (prune finished items, keep only live state and links to %s).]",
		memFile, notesDir)
}

func inspectMemoryUsage(memoryDir string) memoryUsageSnapshot {
	var out memoryUsageSnapshot
	if strings.TrimSpace(memoryDir) == "" {
		return out
	}
	if raw, err := os.ReadFile(filepath.Join(memoryDir, "MEMORY.md")); err == nil {
		out.memBytes = int64(len(raw))
		if out.memBytes > memoryNoticeBytes {
			out.memSections = largestSections(string(raw), memoryNoticeTopSections)
		}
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
			if fi.Size() > noteFileNoticeBytes {
				rel, relErr := filepath.Rel(notesRoot, path)
				if relErr != nil {
					rel = d.Name()
				}
				out.bigNotes = append(out.bigNotes, sizedItem{name: filepath.ToSlash(rel), bytes: fi.Size()})
			}
		}
		return nil
	})
	sortBySizeDesc(out.bigNotes)
	return out
}

// largestSections splits Markdown by heading lines and returns the n biggest sections by bytes,
// each named after its heading (text before the first heading is "(preamble)").
func largestSections(body string, n int) []sizedItem {
	var secs []sizedItem
	cur := sizedItem{name: "(preamble)"}
	for _, line := range strings.SplitAfter(body, "\n") {
		if strings.HasPrefix(line, "#") {
			if cur.bytes > 0 {
				secs = append(secs, cur)
			}
			cur = sizedItem{name: strings.TrimSpace(strings.TrimLeft(line, "#"))}
		}
		cur.bytes += int64(len(line))
	}
	if cur.bytes > 0 {
		secs = append(secs, cur)
	}
	sortBySizeDesc(secs)
	if len(secs) > n {
		secs = secs[:n]
	}
	return secs
}

func sortBySizeDesc(items []sizedItem) {
	sort.SliceStable(items, func(i, j int) bool { return items[i].bytes > items[j].bytes })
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
		coldIdle = ryndriver.DefaultColdRecycleIdle
		coldMin = ryndriver.DefaultColdRecycleMinTokens
	case domain.ACPProviderPi:
		filename = "pi-session.json"
		coldIdle = ryndriver.DefaultColdRecycleIdle
		coldMin = ryndriver.DefaultColdRecycleMinTokens
	case domain.ACPProviderClaude:
		filename = "claude-session.json"
		coldIdle = ryndriver.DefaultColdRecycleIdle
		coldMin = ryndriver.DefaultColdRecycleMinTokens
	case domain.ACPProviderCodex:
		filename = "codex-session.json"
		coldIdle = ryndriver.DefaultColdRecycleIdle
		coldMin = ryndriver.DefaultColdRecycleMinTokens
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

	if ryndriver.CompactsBeforeRecycle(spec.DriverConfig.Provider) && (spec.DriverConfig.ContextWindow > 0 || s.LastContextWindow > 0) {
		// The driver compacts this session instead of rotating it, so there is no handoff to warn about.
		return sessionRecycleSnapshot{}
	}

	var hardLimit int
	switch spec.DriverConfig.Provider {
	case domain.ACPProviderAgy:
		model := spec.DriverConfig.AgyModel
		if model == "" {
			model = s.ActiveModel
		}
		hardLimit = ryndriver.ModelHardRecycleDefault(model)
	case domain.ACPProviderPi, domain.ACPProviderClaude, domain.ACPProviderCodex:
		hardLimit = ryndriver.DefaultHardRecycleTokens
	}
	hardCeiling := ryndriver.HardRecycleCeiling(spec.DriverConfig.ContextWindow, s.LastContextWindow, hardLimit)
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
