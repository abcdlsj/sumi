package lifecycle

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/agenthost"
	"github.com/abcdlsj/sumi/internal/datadir"
)

const (
	// DefaultKeepReleases keeps the 3 most recently staged releases in addition to any
	// active symlink target or currently running server/computer/agent-host binaries.
	DefaultKeepReleases = 3

	// DefaultKeepBackups keeps the 10 most recent pre-upgrade SQLite snapshots.
	DefaultKeepBackups = 10
)

type releaseEntry struct {
	name    string
	modTime time.Time
}

// PruneReleases removes old staged binaries under `<dataRoot>/releases`, always preserving:
//   - the `keep` most recent release directories,
//   - the active `~/.sumi/bin/sumi` symlink target and current process executable,
//   - any release directory backing a live server, computer, or agent-host process, and
//   - any caller-specified `protectedDirs` names.
func PruneReleases(dataRoot string, keep int, protectedDirs ...string) (int, error) {
	if keep < 1 {
		keep = 1
	}
	releasesDir := datadir.ReleasesDir(dataRoot)
	entries, err := os.ReadDir(releasesDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	protected := make(map[string]struct{}, len(protectedDirs)+4)
	for _, dir := range protectedDirs {
		if trimmed := strings.TrimSpace(dir); trimmed != "" {
			protected[trimmed] = struct{}{}
		}
	}
	if active := ActiveBinaryPath(dataRoot); active != "" {
		if name := releaseDirName(releasesDir, active); name != "" {
			protected[name] = struct{}{}
		}
	}
	if exe, err := os.Executable(); err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			exe = resolved
		}
		if name := releaseDirName(releasesDir, exe); name != "" {
			protected[name] = struct{}{}
		}
	}

	liveHashes := collectLiveBinaryHashes(dataRoot)
	for h := range liveHashes {
		if len(h) >= 12 {
			protected[h[:12]] = struct{}{}
		}
	}

	var dirs []releaseEntry
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		name := entry.Name()
		var modTime time.Time
		if st, err := os.Stat(filepath.Join(releasesDir, name, "sumi")); err == nil {
			modTime = st.ModTime()
		} else if info, err := entry.Info(); err == nil {
			modTime = info.ModTime()
		}
		dirs = append(dirs, releaseEntry{name: name, modTime: modTime})
	}

	sort.Slice(dirs, func(i, j int) bool {
		if !dirs[i].modTime.Equal(dirs[j].modTime) {
			return dirs[i].modTime.After(dirs[j].modTime)
		}
		return dirs[i].name > dirs[j].name
	})

	var kept []releaseEntry
	var candidates []releaseEntry
	for i, d := range dirs {
		if _, ok := protected[d.name]; ok || i < keep {
			kept = append(kept, d)
			continue
		}
		candidates = append(candidates, d)
	}
	if len(candidates) == 0 {
		return 0, nil
	}

	// On macOS, ad-hoc codesigning in StageBinary changes the staged binary's SHA-256
	// relative to its parent directory name (<pre-sign hash[:12]>). Resolve any live
	// hashes against kept releases first so the common case avoids hashing old releases.
	unmatched := make(map[string]struct{}, len(liveHashes))
	for h := range liveHashes {
		unmatched[h] = struct{}{}
	}
	if len(unmatched) > 0 {
		for _, d := range kept {
			if len(unmatched) == 0 {
				break
			}
			if h, err := FileHash(filepath.Join(releasesDir, d.name, "sumi")); err == nil {
				delete(unmatched, h)
			}
		}
	}

	removed := 0
	for _, d := range candidates {
		if len(unmatched) > 0 {
			if h, err := FileHash(filepath.Join(releasesDir, d.name, "sumi")); err == nil {
				if _, ok := unmatched[h]; ok {
					delete(unmatched, h)
					continue
				}
			}
		}
		if err := os.RemoveAll(filepath.Join(releasesDir, d.name)); err == nil {
			removed++
		}
	}
	return removed, nil
}

// PruneBackups removes older pre-upgrade SQLite snapshots under `<dataRoot>/backups`,
// retaining the `keep` newest `sumi-*.db` files.
func PruneBackups(dataRoot string, keep int) (int, error) {
	if keep < 1 {
		keep = 1
	}
	backupsDir := datadir.BackupsDir(dataRoot)
	entries, err := os.ReadDir(backupsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	type backupEntry struct {
		name    string
		modTime time.Time
	}
	var backups []backupEntry
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, "sumi-") || !strings.HasSuffix(name, ".db") {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		backups = append(backups, backupEntry{name: name, modTime: info.ModTime()})
	}

	if len(backups) <= keep {
		return 0, nil
	}

	sort.Slice(backups, func(i, j int) bool {
		if !backups[i].modTime.Equal(backups[j].modTime) {
			return backups[i].modTime.After(backups[j].modTime)
		}
		return backups[i].name > backups[j].name
	})

	removed := 0
	for _, b := range backups[keep:] {
		if err := os.Remove(filepath.Join(backupsDir, b.name)); err == nil {
			removed++
		}
	}
	return removed, nil
}

func releaseDirName(releasesDir, binPath string) string {
	cleanRoot := filepath.Clean(releasesDir)
	if resolved, err := filepath.EvalSymlinks(cleanRoot); err == nil {
		cleanRoot = resolved
	}
	cleanBin := filepath.Clean(binPath)
	if resolved, err := filepath.EvalSymlinks(cleanBin); err == nil {
		cleanBin = resolved
	}
	rel, err := filepath.Rel(cleanRoot, cleanBin)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return ""
	}
	parts := strings.Split(rel, string(filepath.Separator))
	if len(parts) == 0 || parts[0] == "" || parts[0] == "." {
		return ""
	}
	return parts[0]
}

func collectLiveBinaryHashes(dataRoot string) map[string]struct{} {
	hashes := make(map[string]struct{})
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	var srvStatus ServerStatus
	if err := NewControlClient(datadir.ServerControlSocket(dataRoot)).GetJSON(ctx, "/status", &srvStatus); err == nil && srvStatus.BinaryHash != "" {
		hashes[srvStatus.BinaryHash] = struct{}{}
	}
	var cmpStatus ComputerStatus
	if err := NewControlClient(datadir.ComputerControlSocket(dataRoot)).GetJSON(ctx, "/status", &cmpStatus); err == nil && cmpStatus.BinaryHash != "" {
		hashes[cmpStatus.BinaryHash] = struct{}{}
	}

	agentsRoot := filepath.Join(datadir.ComputerDir(dataRoot), "agents")
	entries, err := os.ReadDir(agentsRoot)
	if err != nil {
		return hashes
	}
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		raw, err := os.ReadFile(agenthost.MetaPath(filepath.Join(agentsRoot, entry.Name())))
		if err != nil {
			continue
		}
		var meta agenthost.Meta
		if json.Unmarshal(raw, &meta) == nil && meta.BuildHash != "" && ProcessAlive(meta.PID) {
			hashes[meta.BuildHash] = struct{}{}
		}
	}
	return hashes
}
