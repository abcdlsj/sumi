package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestGCOrphanObjects(t *testing.T) {
	svc, _, _, owner, _ := setupTestService(t)
	ctx := context.Background()

	// Upload a live attachment (referenced in SQLite).
	liveAtt, err := svc.UploadAttachment(ctx, owner, "keep.txt", "text/plain", strings.NewReader("keep me"))
	if err != nil {
		t.Fatalf("upload live attachment: %v", err)
	}
	var liveSHA string
	if err := svc.Store().ReadDB().QueryRowContext(ctx, `SELECT sha256 FROM attachments WHERE id = ?`, liveAtt.ID).Scan(&liveSHA); err != nil {
		t.Fatalf("query live sha: %v", err)
	}

	// Put two orphan objects directly into the object store: one old, one fresh.
	oldOrphanSHA, _, err := svc.Store().Objects().Put(strings.NewReader("old orphan bytes"), 1024)
	if err != nil {
		t.Fatalf("put old orphan: %v", err)
	}
	freshOrphanSHA, _, err := svc.Store().Objects().Put(strings.NewReader("fresh orphan bytes"), 1024)
	if err != nil {
		t.Fatalf("put fresh orphan: %v", err)
	}

	oldPath := filepath.Join(svc.Store().Objects().Root(), oldOrphanSHA[:2], oldOrphanSHA)
	oldTime := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(oldPath, oldTime, oldTime); err != nil {
		t.Fatalf("chtimes old orphan: %v", err)
	}

	// Also plant a stale temp upload file older than 24h.
	staleTmp := filepath.Join(svc.Store().Objects().Root(), ".upload-stale")
	if err := os.WriteFile(staleTmp, []byte("partial"), 0o600); err != nil {
		t.Fatalf("write stale tmp: %v", err)
	}
	if err := os.Chtimes(staleTmp, oldTime, oldTime); err != nil {
		t.Fatalf("chtimes stale tmp: %v", err)
	}

	res, err := svc.GCOrphanObjects(ctx, 24*time.Hour)
	if err != nil {
		t.Fatalf("GCOrphanObjects: %v", err)
	}
	if res.Removed != 2 {
		t.Fatalf("expected 2 removed (old orphan + stale tmp), got %d", res.Removed)
	}

	// Live attachment and fresh orphan must still exist.
	livePath := filepath.Join(svc.Store().Objects().Root(), liveSHA[:2], liveSHA)
	if _, err := os.Stat(livePath); err != nil {
		t.Fatalf("live attachment should remain: %v", err)
	}
	freshPath := filepath.Join(svc.Store().Objects().Root(), freshOrphanSHA[:2], freshOrphanSHA)
	if _, err := os.Stat(freshPath); err != nil {
		t.Fatalf("fresh orphan within grace period should remain: %v", err)
	}
	if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
		t.Fatalf("old orphan should have been removed")
	}
	if _, err := os.Stat(staleTmp); !os.IsNotExist(err) {
		t.Fatalf("stale temp upload should have been removed")
	}
}
