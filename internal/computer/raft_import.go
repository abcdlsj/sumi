package computer

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
)

const (
	raftMemoryPreviewMaxBytes = 32 * 1024
	raftMigrateMaxFileBytes   = 32 * 1024 * 1024  // 32 MiB per file cap
	raftMigrateMaxTotalBytes  = 256 * 1024 * 1024 // 256 MiB total workspace copy cap
	raftMigrateMaxFiles       = 5000
)

var raftDaemonStateDirs = map[string]bool{
	".agent-state":           true,
	"runtime-outcome-outbox": true,
	".raft":                  true,
	".git":                   true,
	"node_modules":           true,
}

func resolveRaftHomeDir(raw string) (resolved string, checked []string, err error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", nil, domain.WrapError(domain.CodeInternal, "resolve user home directory", err)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" {
		expanded := expandHomePath(trimmed, home)
		abs, err := filepath.Abs(expanded)
		if err != nil {
			return "", nil, domain.NewError(domain.CodeInvalidArgument, "invalid raft home path")
		}
		return abs, []string{abs}, nil
	}
	candidates := []string{
		filepath.Join(home, ".raft"),
		filepath.Join(home, ".slock"),
	}
	for _, cand := range candidates {
		checked = append(checked, cand)
		if info, statErr := os.Stat(filepath.Join(cand, "agents")); statErr == nil && info.IsDir() {
			return cand, checked, nil
		}
	}
	for _, cand := range candidates {
		if info, statErr := os.Stat(cand); statErr == nil && info.IsDir() {
			return cand, checked, nil
		}
	}
	return candidates[0], checked, nil
}

func expandHomePath(p, home string) string {
	if p == "~" {
		return home
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		return filepath.Join(home, p[2:])
	}
	return p
}

func discoverRaftLocal(rawHome string) (*domain.RaftDiscoverResult, error) {
	raftHome, checked, err := resolveRaftHomeDir(rawHome)
	if err != nil {
		return nil, err
	}
	out := &domain.RaftDiscoverResult{
		RaftHome:     raftHome,
		HomesChecked: checked,
		Agents:       []domain.RaftDiscoveredAgent{},
	}
	agentsRoot := filepath.Join(raftHome, "agents")
	entries, err := os.ReadDir(agentsRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return nil, domain.WrapError(domain.CodeInternal, "read raft agents directory", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || strings.HasPrefix(name, ".") || raftDaemonStateDirs[strings.ToLower(name)] {
			continue
		}
		agentDir := filepath.Join(agentsRoot, name)
		discovered := inspectRaftAgentDir(agentDir, name)
		out.Agents = append(out.Agents, discovered)
	}
	sort.Slice(out.Agents, func(i, j int) bool {
		if !out.Agents[i].LastModified.Equal(out.Agents[j].LastModified) {
			return out.Agents[i].LastModified.After(out.Agents[j].LastModified)
		}
		return out.Agents[i].SourceDir < out.Agents[j].SourceDir
	})
	return out, nil
}

func inspectRaftAgentDir(agentDir, dirName string) domain.RaftDiscoveredAgent {
	item := domain.RaftDiscoveredAgent{
		SourceDir: dirName,
	}
	if info, err := os.Stat(agentDir); err == nil {
		item.LastModified = info.ModTime().UTC()
	}

	memPath := filepath.Join(agentDir, "MEMORY.md")
	if info, err := os.Lstat(memPath); err == nil && info.Mode().IsRegular() {
		item.HasMemoryMD = true
		item.MemoryBytes = info.Size()
		if info.ModTime().UTC().After(item.LastModified) {
			item.LastModified = info.ModTime().UTC()
		}
		if raw, readErr := readLimitedFile(memPath, raftMemoryPreviewMaxBytes); readErr == nil {
			item.InferredName, item.InferredRole = inferRaftAgentMeta(string(raw))
		}
	}

	notesDir := filepath.Join(agentDir, "notes")
	if info, err := os.Lstat(notesDir); err == nil && info.IsDir() {
		_ = filepath.WalkDir(notesDir, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.IsDir() {
				item.NotesCount++
				if fi, err := d.Info(); err == nil && fi.ModTime().UTC().After(item.LastModified) {
					item.LastModified = fi.ModTime().UTC()
				}
			}
			return nil
		})
	}

	_ = filepath.WalkDir(agentDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == agentDir {
			return nil
		}
		rel, err := filepath.Rel(agentDir, p)
		if err != nil {
			return nil
		}
		top := strings.Split(filepath.ToSlash(rel), "/")[0]
		if top == "MEMORY.md" || top == "notes" || raftDaemonStateDirs[strings.ToLower(top)] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.IsDir() {
			item.WorkspaceFileCount++
			if item.WorkspaceFileCount >= raftMigrateMaxFiles {
				return filepath.SkipAll
			}
		}
		return nil
	})

	return item
}

var (
	raftNameLineRe = regexp.MustCompile(`(?i)^\s*[-*]?\s*(?:\*\*)?(?:display\s*name|name|agent)(?:\*\*)?\s*[:：]\s*(.+)$`)
	raftRoleLineRe = regexp.MustCompile(`(?i)^\s*[-*]?\s*(?:\*\*)?(?:role|responsibility|职责|角色)(?:\*\*)?\s*[:：]\s*(.+)$`)
	raftHandleRe   = regexp.MustCompile(`\s*\(@?[^)]+\)\s*$`)
)

func inferRaftAgentMeta(memoryMD string) (name, role string) {
	lines := strings.Split(memoryMD, "\n")
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if name == "" {
			if m := raftNameLineRe.FindStringSubmatch(line); len(m) == 2 {
				cand := strings.TrimSpace(m[1])
				cand = raftHandleRe.ReplaceAllString(cand, "")
				cand = strings.Trim(cand, "`*\"' ")
				if cand != "" && len([]rune(cand)) <= 48 {
					name = cand
				}
			}
		}
		if role == "" {
			if m := raftRoleLineRe.FindStringSubmatch(line); len(m) == 2 {
				cand := strings.TrimSpace(m[1])
				cand = strings.Trim(cand, "`* ")
				if len([]rune(cand)) > 200 {
					cand = string([]rune(cand)[:200])
				}
				role = cand
			}
		}
		if name != "" && role != "" {
			break
		}
	}
	return name, role
}

func readLimitedFile(p string, limit int64) ([]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}

func validateSingleDirSegment(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return domain.NewError(domain.CodeInvalidArgument, "invalid directory name")
	}
	if strings.ContainsAny(trimmed, `/\`) || strings.Contains(trimmed, "..") {
		return domain.NewError(domain.CodeInvalidArgument, "invalid directory name")
	}
	if raftDaemonStateDirs[strings.ToLower(trimmed)] {
		return domain.NewError(domain.CodeInvalidArgument, "cannot migrate daemon state directory")
	}
	return nil
}

func migrateRaftAgentLocal(dataDir, rawHome, sourceDir, targetAgentID string) (*domain.RaftMigrateAgentResult, error) {
	if err := validateSingleDirSegment(sourceDir); err != nil {
		return nil, err
	}
	if err := validateSingleDirSegment(targetAgentID); err != nil {
		return nil, err
	}
	raftHome, _, err := resolveRaftHomeDir(rawHome)
	if err != nil {
		return nil, err
	}

	srcRoot := filepath.Join(raftHome, "agents", sourceDir)
	info, err := os.Lstat(srcRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, domain.NewError(domain.CodeNotFound, "source raft agent directory not found")
		}
		return nil, domain.WrapError(domain.CodeInternal, "stat source raft agent directory", err)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, domain.NewError(domain.CodeInvalidArgument, "source raft agent path is not a regular directory")
	}

	targetHome := filepath.Join(dataDir, "agents", targetAgentID)
	targetMemoryDir := filepath.Join(targetHome, "memory")
	targetNotesDir := filepath.Join(targetMemoryDir, "notes")
	targetWorkDir := filepath.Join(targetHome, "workspace")
	for _, dir := range []string{targetMemoryDir, targetNotesDir, targetWorkDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "create target agent directory", err)
		}
	}

	res := &domain.RaftMigrateAgentResult{}
	var copiedBytes int64
	copiedCount := 0

	// 1. Copy MEMORY.md with a concise migration note so the agent updates any remaining `raft` commands on first turn.
	srcMem := filepath.Join(srcRoot, "MEMORY.md")
	if fi, err := os.Lstat(srcMem); err == nil && fi.Mode().IsRegular() && fi.Size() <= raftMigrateMaxFileBytes {
		raw, err := os.ReadFile(srcMem)
		if err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "read raft MEMORY.md", err)
		}
		banner := fmt.Sprintf("> Migrated from Raft on %s. On your first turn, update any remaining `raft` CLI references in your memory to `sumi`.\n\n", time.Now().UTC().Format("2006-01-02"))
		content := string(raw)
		if !strings.Contains(content, "Migrated from Raft on ") {
			content = banner + content
		}
		if err := os.WriteFile(filepath.Join(targetMemoryDir, "MEMORY.md"), []byte(content), 0o600); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "write migrated MEMORY.md", err)
		}
		res.MemoryCopied = true
		copiedBytes += int64(len(content))
	}

	// 2. Copy notes/ into memory/notes/.
	srcNotes := filepath.Join(srcRoot, "notes")
	if fi, err := os.Lstat(srcNotes); err == nil && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 {
		err := filepath.WalkDir(srcNotes, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if p == srcNotes {
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			rel, err := filepath.Rel(srcNotes, p)
			if err != nil {
				return nil
			}
			dst := filepath.Join(targetNotesDir, rel)
			if d.IsDir() {
				return os.MkdirAll(dst, 0o700)
			}
			n, ok, err := copyRegularFileBounded(p, dst, raftMigrateMaxFileBytes, raftMigrateMaxTotalBytes-copiedBytes)
			if err != nil {
				return err
			}
			if ok {
				copiedBytes += n
				copiedCount++
				res.NotesCopied++
				if copiedCount >= raftMigrateMaxFiles {
					return filepath.SkipAll
				}
			}
			return nil
		})
		if err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "copy raft notes", err)
		}
	}

	// 3. Copy remaining workspace files into workspace/.
	err = filepath.WalkDir(srcRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == srcRoot {
			return nil
		}
		rel, err := filepath.Rel(srcRoot, p)
		if err != nil {
			return nil
		}
		top := strings.Split(filepath.ToSlash(rel), "/")[0]
		if top == "MEMORY.md" || top == "notes" || raftDaemonStateDirs[strings.ToLower(top)] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		dst := filepath.Join(targetWorkDir, rel)
		if d.IsDir() {
			return os.MkdirAll(dst, 0o700)
		}
		n, ok, err := copyRegularFileBounded(p, dst, raftMigrateMaxFileBytes, raftMigrateMaxTotalBytes-copiedBytes)
		if err != nil {
			return err
		}
		if ok {
			copiedBytes += n
			copiedCount++
			res.WorkspaceFilesCopied++
			if copiedCount >= raftMigrateMaxFiles {
				return filepath.SkipAll
			}
		}
		return nil
	})
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "copy raft workspace files", err)
	}

	return res, nil
}

func copyRegularFileBounded(src, dst string, maxFileBytes, remainingBytes int64) (int64, bool, error) {
	info, err := os.Lstat(src)
	if err != nil || !info.Mode().IsRegular() {
		return 0, false, nil
	}
	if info.Size() > maxFileBytes || info.Size() > remainingBytes {
		return 0, false, nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return 0, false, err
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, false, err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, false, err
	}
	n, copyErr := io.Copy(out, io.LimitReader(in, maxFileBytes))
	closeErr := out.Close()
	if copyErr != nil {
		return 0, false, copyErr
	}
	if closeErr != nil {
		return 0, false, closeErr
	}
	return n, true, nil
}
