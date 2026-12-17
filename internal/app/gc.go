package app

import (
	"context"
	"database/sql"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/store"
)

const (
	// DefaultOrphanObjectMinAge prevents GC from ever touching freshly uploaded
	// objects whose DB row may still be in flight or unbound.
	DefaultOrphanObjectMinAge = 24 * time.Hour

	// DefaultEventsRetentionAge bounds the SSE replay log table so sumi.db stays lean.
	DefaultEventsRetentionAge = 14 * 24 * time.Hour

	// DefaultIdempotencyRetentionAge cleans up expired idempotency records.
	DefaultIdempotencyRetentionAge = 24 * time.Hour

	// DefaultActivityRetentionAge keeps persisted agent tool activity lean across turns.
	DefaultActivityRetentionAge = 7 * 24 * time.Hour

	// DefaultOrphanObjectGCInitialDelay keeps startup fast and quiet.
	DefaultOrphanObjectGCInitialDelay = 10 * time.Minute

	// DefaultOrphanObjectGCInterval runs disk hygiene at low frequency (once per day).
	DefaultOrphanObjectGCInterval = 24 * time.Hour
)

type MetadataGCResult struct {
	EventsRemoved      int64
	IdempotencyRemoved int64
	ActivityRemoved    int64
	UsageRemoved       int64
}

// GCStaleMetadata prunes expired idempotency records, aged SSE replay events, old agent activity steps, and old turn usage rows.
func (s *Service) GCStaleMetadata(ctx context.Context, eventsRetention, idempotencyRetention time.Duration) (MetadataGCResult, error) {
	var res MetadataGCResult
	if s.store == nil {
		return res, nil
	}
	now := time.Now().UTC()
	eventsCutoff := store.FormatTime(now.Add(-eventsRetention))
	idemCutoff := store.FormatTime(now.Add(-idempotencyRetention))
	activityCutoff := store.FormatTime(now.Add(-DefaultActivityRetentionAge))
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if eventsRetention > 0 {
			r, err := tx.ExecContext(ctx, `DELETE FROM events WHERE created_at < ?`, eventsCutoff)
			if err != nil {
				return err
			}
			res.EventsRemoved, _ = r.RowsAffected()
		}
		if idempotencyRetention > 0 {
			r, err := tx.ExecContext(ctx, `DELETE FROM idempotency_records WHERE created_at < ?`, idemCutoff)
			if err != nil {
				return err
			}
			res.IdempotencyRemoved, _ = r.RowsAffected()
		}
		if r, err := tx.ExecContext(ctx, `DELETE FROM agent_activity_steps WHERE updated_at < ?`, activityCutoff); err == nil {
			res.ActivityRemoved, _ = r.RowsAffected()
		}
		usageCutoff := store.FormatTime(now.Add(-DefaultUsageRetentionAge))
		if r, err := tx.ExecContext(ctx, `DELETE FROM agent_turn_usage WHERE ended_at < ?`, usageCutoff); err == nil {
			res.UsageRemoved, _ = r.RowsAffected()
		}
		return nil
	})
	return res, err
}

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
			metaRes, metaErr := s.GCStaleMetadata(ctx, DefaultEventsRetentionAge, DefaultIdempotencyRetentionAge)
			if metaErr != nil {
				if ctx.Err() == nil {
					logger.Warn("stale metadata GC failed", "error", metaErr.Error())
				}
				return
			}
			if metaRes.EventsRemoved > 0 || metaRes.IdempotencyRemoved > 0 {
				logger.Info("reclaimed stale metadata rows", "events_removed", metaRes.EventsRemoved, "idempotency_removed", metaRes.IdempotencyRemoved)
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
