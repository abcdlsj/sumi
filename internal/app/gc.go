package app

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// DefaultOrphanObjectMinAge prevents GC from ever touching freshly uploaded
	// objects whose DB row may still be in flight or unbound.
	DefaultOrphanObjectMinAge = 24 * time.Hour

	// DefaultOrphanObjectGCInitialDelay keeps startup fast and quiet.
	DefaultOrphanObjectGCInitialDelay = 10 * time.Minute

	// DefaultOrphanObjectGCInterval runs disk hygiene at low frequency (once per day).
	DefaultOrphanObjectGCInterval = 24 * time.Hour
)

type ObjectGCResult struct {
	Removed    int
	BytesFreed int64
}

// GCOrphanObjects scans the content-addressed object directory and removes files
// that are no longer referenced by any row in `attachments` and are older than minAge.
// Empty shard directories left behind are also pruned.
func (s *Service) GCOrphanObjects(ctx context.Context, minAge time.Duration) (ObjectGCResult, error) {
	var res ObjectGCResult
	if s.store == nil || s.store.Objects() == nil {
		return res, nil
	}
	root := s.store.Objects().Root()
	if strings.TrimSpace(root) == "" {
		return res, nil
	}

	referenced := make(map[string]struct{})
	rows, err := s.store.ReadDB().QueryContext(ctx, `SELECT DISTINCT sha256 FROM attachments`)
	if err != nil {
		return res, err
	}
	for rows.Next() {
		var sha string
		if err := rows.Scan(&sha); err != nil {
			rows.Close()
			return res, err
		}
		if sha != "" {
			referenced[sha] = struct{}{}
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return res, err
	}
	rows.Close()

	now := time.Now()
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return res, nil
		}
		return res, err
	}

	for _, entry := range entries {
		if ctx.Err() != nil {
			return res, ctx.Err()
		}
		name := entry.Name()
		full := filepath.Join(root, name)

		// Clean stale aborted upload temp files (`.upload-*`) older than minAge.
		if !entry.IsDir() {
			if strings.HasPrefix(name, ".upload-") {
				if info, statErr := entry.Info(); statErr == nil && now.Sub(info.ModTime()) >= minAge {
					if err := os.Remove(full); err == nil {
						res.Removed++
						res.BytesFreed += info.Size()
					}
				}
			}
			continue
		}

		// Shard directories are two-character hex prefixes (<root>/<sha[:2]>/<sha>).
		if len(name) != 2 || strings.HasPrefix(name, ".") {
			continue
		}
		files, err := os.ReadDir(full)
		if err != nil {
			continue
		}
		remaining := len(files)
		for _, f := range files {
			if ctx.Err() != nil {
				return res, ctx.Err()
			}
			if f.IsDir() || strings.HasPrefix(f.Name(), ".") {
				continue
			}
			sha := f.Name()
			if _, ok := referenced[sha]; ok {
				continue
			}
			info, statErr := f.Info()
			if statErr != nil {
				continue
			}
			if minAge > 0 && now.Sub(info.ModTime()) < minAge {
				continue
			}
			if err := os.Remove(filepath.Join(full, sha)); err == nil {
				res.Removed++
				res.BytesFreed += info.Size()
				remaining--
			}
		}
		if remaining == 0 {
			_ = os.Remove(full)
		}
	}
	return res, nil
}

// StartObjectGC launches a low-frequency background goroutine that periodically
// reclaims orphaned attachment objects on disk until ctx is canceled.
func (s *Service) StartObjectGC(ctx context.Context, logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}
	go func() {
		timer := time.NewTimer(DefaultOrphanObjectGCInitialDelay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}

		runOnce := func() {
			res, err := s.GCOrphanObjects(ctx, DefaultOrphanObjectMinAge)
			if err != nil {
				if ctx.Err() == nil {
					logger.Warn("orphan attachment GC failed", "error", err.Error())
				}
				return
			}
			if res.Removed > 0 {
				logger.Info("reclaimed orphaned attachment objects", "removed", res.Removed, "bytes_freed", res.BytesFreed)
			}
		}

		runOnce()
		ticker := time.NewTicker(DefaultOrphanObjectGCInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				runOnce()
			}
		}
	}()
}
