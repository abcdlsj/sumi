package computer

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	unassignedMarkerFile = ".unassigned_since"

	// DefaultRetiredAgentGrace keeps local agent workspaces/memory for 7 days after
	// an agent is no longer assigned before reclaiming disk space automatically.
	DefaultRetiredAgentGrace = 7 * 24 * time.Hour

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
		removed, err := d.SweepUnassignedAgentDirs(time.Now().UTC(), DefaultRetiredAgentGrace)
		if err != nil {
			d.logger.Warn("retired agent directory sweep failed", "error", err.Error())
			return
		}
		if removed > 0 {
			d.logger.Info("reclaimed retired agent local directories", "removed", removed)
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
