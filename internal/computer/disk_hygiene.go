package computer

import (
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver/ryndriver"
)

const (
	unassignedMarkerFile = ".unassigned_since"

	// DefaultRetiredAgentGrace keeps local agent workspaces/memory for 7 days after
	// an agent is no longer assigned before reclaiming disk space automatically.
	DefaultRetiredAgentGrace = 7 * 24 * time.Hour

	// DefaultAgySessionMaxAge reclaims recycled Antigravity CLI conversation artifacts
	// older than 24 hours; active and recent sessions are always preserved.
	DefaultAgySessionMaxAge = 24 * time.Hour

	// DefaultAgySessionKeepNewest always retains at least the 3 most recently modified
	// agy conversation sets per agent regardless of age.
	DefaultAgySessionKeepNewest = 3

	// DefaultDiskHygieneInitialDelay keeps startup fast and ensures the daemon has
	// synced its authoritative assignment list from the server first.
	DefaultDiskHygieneInitialDelay = 15 * time.Minute

	// DefaultDiskHygieneInterval runs local disk cleanup at low frequency (once per day).
	DefaultDiskHygieneInterval = 24 * time.Hour
)

func clearUnassignedMarker(agentHomeDir string) {
	if strings.TrimSpace(agentHomeDir) == "" {
		return
	}
	_ = os.Remove(filepath.Join(agentHomeDir, unassignedMarkerFile))
}

// SweepUnassignedAgentDirs marks unassigned local agent directories under
// `<DataDir>/agents/<id>` with `.unassigned_since` and deletes those that have
// remained continuously unassigned for at least `grace`.
//
// It only runs when the daemon is connected and has received an authoritative
// assignment snapshot from the server, preventing accidental deletion while offline.
func (d *Daemon) SweepUnassignedAgentDirs(now time.Time, grace time.Duration) (int, error) {
	d.mu.RLock()
	ready := d.connected && d.assignedSynced
	active := make(map[string]struct{}, len(d.agents))
	for id := range d.agents {
		active[id] = struct{}{}
	}
	d.mu.RUnlock()

	if !ready {
		return 0, nil
	}

	agentsRoot := filepath.Join(d.cfg.DataDir, "agents")
	entries, err := os.ReadDir(agentsRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	removed := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		id := entry.Name()
		if strings.HasPrefix(id, ".") {
			continue
		}
		agentDir := filepath.Join(agentsRoot, id)
		if _, ok := active[id]; ok {
			clearUnassignedMarker(agentDir)
			continue
		}

		markerPath := filepath.Join(agentDir, unassignedMarkerFile)
		raw, err := os.ReadFile(markerPath)
		if err != nil {
			if os.IsNotExist(err) {
				_ = os.WriteFile(markerPath, []byte(now.UTC().Format(time.RFC3339)+"\n"), 0o600)
			}
			continue
		}

		since, parseErr := time.Parse(time.RFC3339, strings.TrimSpace(string(raw)))
		if parseErr != nil {
			_ = os.WriteFile(markerPath, []byte(now.UTC().Format(time.RFC3339)+"\n"), 0o600)
			continue
		}

		if now.Sub(since) < grace {
			continue
		}

		// Re-check under lock right before deleting so a concurrent re-assignment is safe.
		d.mu.RLock()
		stillInactive := d.connected && d.assignedSynced && d.agents[id] == nil
		d.mu.RUnlock()
		if !stillInactive {
			clearUnassignedMarker(agentDir)
			continue
		}

		if err := os.RemoveAll(agentDir); err == nil {
			removed++
		}
	}
	return removed, nil
}

// SweepStaleAgySessions reclaims old recycled Antigravity CLI session artifacts
// under `<DataDir>/agents/*/runtime/agy/antigravity-cli/{conversations,brain,annotations}`.
// For each agent, it always preserves:
//   - the `keepNewest` (at least 1) most recently modified conversation IDs,
//   - any conversation ID referenced directly by `agy-session.json`, and
//   - any conversation modified within `maxAge` of `now`.
func (d *Daemon) SweepStaleAgySessions(now time.Time, maxAge time.Duration, keepNewest int) (int, error) {
	if keepNewest < 1 {
		keepNewest = 1
	}
	agentsRoot := filepath.Join(d.cfg.DataDir, "agents")
	entries, err := os.ReadDir(agentsRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	removed := 0
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		agentDir := filepath.Join(agentsRoot, entry.Name())
		n, err := sweepAgentAgySessions(agentDir, now, maxAge, keepNewest)
		if err != nil {
			continue
		}
		removed += n
	}
	return removed, nil
}

func sweepAgentAgySessions(agentDir string, now time.Time, maxAge time.Duration, keepNewest int) (int, error) {
	cliDir := filepath.Join(acpRuntimeDir(agentDir, domain.ACPProviderAgy), "antigravity-cli")
	if st, err := os.Stat(cliDir); err != nil || !st.IsDir() {
		return 0, nil
	}

	protected := make(map[string]struct{})
	if raw, err := os.ReadFile(ryndriver.SessionStateFile(agentDir, domain.ACPProviderAgy)); err == nil {
		var s struct {
			SessionID string `json:"session_id"`
		}
		if json.Unmarshal(raw, &s) == nil && strings.TrimSpace(s.SessionID) != "" {
			protected[strings.TrimSpace(s.SessionID)] = struct{}{}
		}
	}

	type convGroup struct {
		id        string
		latestMod time.Time
		paths     []string
	}
	groups := make(map[string]*convGroup)
	addPath := func(convID, path string, mod time.Time) {
		if convID == "" {
			return
		}
		g, ok := groups[convID]
		if !ok {
			g = &convGroup{id: convID, latestMod: mod}
			groups[convID] = g
		}
		if mod.After(g.latestMod) {
			g.latestMod = mod
		}
		g.paths = append(g.paths, path)
	}

	scanSubdir := func(sub string, stripExt bool) {
		dir := filepath.Join(cliDir, sub)
		items, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, item := range items {
			name := item.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			convID := name
			if stripExt {
				convID, _, _ = strings.Cut(name, ".")
			}
			if convID == "" {
				continue
			}
			fullPath := filepath.Join(dir, name)
			mod := latestModTime(fullPath, item)
			addPath(convID, fullPath, mod)
		}
	}

	scanSubdir("conversations", true)
	scanSubdir("brain", false)
	scanSubdir("annotations", true)

	if len(groups) <= keepNewest {
		return 0, nil
	}

	list := make([]*convGroup, 0, len(groups))
	for _, g := range groups {
		list = append(list, g)
	}
	sort.Slice(list, func(i, j int) bool {
		if !list[i].latestMod.Equal(list[j].latestMod) {
			return list[i].latestMod.After(list[j].latestMod)
		}
		return list[i].id > list[j].id
	})

	removed := 0
	for i, g := range list {
		if i < keepNewest {
			continue
		}
		if _, ok := protected[g.id]; ok {
			continue
		}
		if now.Sub(g.latestMod) < maxAge {
			continue
		}
		allOK := true
		for _, p := range g.paths {
			if err := os.RemoveAll(p); err != nil && !os.IsNotExist(err) {
				allOK = false
			}
		}
		if allOK {
			removed++
		}
	}
	return removed, nil
}

func latestModTime(path string, entry fs.DirEntry) time.Time {
	info, err := entry.Info()
	if err != nil {
		return time.Time{}
	}
	latest := info.ModTime()
	if !entry.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return latest
	}
	_ = filepath.WalkDir(path, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if fi, err := d.Info(); err == nil && fi.ModTime().After(latest) {
			latest = fi.ModTime()
		}
		return nil
	})
	return latest
}

func (d *Daemon) diskHygieneLoop(ctx context.Context) {
	timer := time.NewTimer(DefaultDiskHygieneInitialDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-d.stopCh:
		return
	case <-timer.C:
	}

	runOnce := func() {
		now := time.Now().UTC()
		if removed, err := d.SweepUnassignedAgentDirs(now, DefaultRetiredAgentGrace); err != nil {
			d.logger.Warn("retired agent directory sweep failed", "error", err.Error())
		} else if removed > 0 {
			d.logger.Info("reclaimed retired agent local directories", "removed", removed)
		}
		if removed, err := d.SweepStaleAgySessions(now, DefaultAgySessionMaxAge, DefaultAgySessionKeepNewest); err != nil {
			d.logger.Warn("stale agy session sweep failed", "error", err.Error())
		} else if removed > 0 {
			d.logger.Info("reclaimed stale agy session artifacts", "removed", removed)
		}
	}

	runOnce()
	ticker := time.NewTicker(DefaultDiskHygieneInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-d.stopCh:
			return
		case <-ticker.C:
			runOnce()
		}
	}
}
