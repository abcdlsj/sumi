package lifecycle

import (
	"database/sql"
	"os"
	"path/filepath"
	"testing"
)

func TestBackupAndRestoreRoundTrip(t *testing.T) {
	srcRoot := t.TempDir()
	dbPath := filepath.Join(srcRoot, "sumi.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE probe (id TEXT PRIMARY KEY, val TEXT); INSERT INTO probe VALUES ('k1', 'hello');`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	objPath := filepath.Join(srcRoot, "objects", "ab", "abcdef")
	if err := os.MkdirAll(filepath.Dir(objPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(objPath, []byte("attachment-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	memPath := filepath.Join(srcRoot, "computer", "agents", "ag-1", "memory", "MEMORY.md")
	if err := os.MkdirAll(filepath.Dir(memPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(memPath, []byte("# Agent Memory"), 0o600); err != nil {
		t.Fatal(err)
	}

	archivePath := filepath.Join(t.TempDir(), "sumi-backup.tar.gz")
	summary, err := CreateBackupArchive(srcRoot, archivePath)
	if err != nil {
		t.Fatalf("CreateBackupArchive: %v", err)
	}
	if summary.Files != 3 || summary.Bytes == 0 {
		t.Fatalf("unexpected backup summary: %+v", summary)
	}

	dstRoot := t.TempDir()
	res, err := RestoreBackupArchive(dstRoot, archivePath, false)
	if err != nil {
		t.Fatalf("RestoreBackupArchive: %v", err)
	}
	if res.Files != 3 {
		t.Fatalf("expected 3 restored files, got %d", res.Files)
	}

	// Verify DB content, attachment object, and agent memory all restored intact.
	rdb, err := sql.Open("sqlite", filepath.Join(dstRoot, "sumi.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer rdb.Close()
	var val string
	if err := rdb.QueryRow(`SELECT val FROM probe WHERE id = 'k1'`).Scan(&val); err != nil || val != "hello" {
		t.Fatalf("expected restored db val 'hello', got %q err=%v", val, err)
	}
	gotObj, err := os.ReadFile(filepath.Join(dstRoot, "objects", "ab", "abcdef"))
	if err != nil || string(gotObj) != "attachment-bytes" {
		t.Fatalf("restored object mismatch: %q err=%v", string(gotObj), err)
	}
	gotMem, err := os.ReadFile(filepath.Join(dstRoot, "computer", "agents", "ag-1", "memory", "MEMORY.md"))
	if err != nil || string(gotMem) != "# Agent Memory" {
		t.Fatalf("restored memory mismatch: %q err=%v", string(gotMem), err)
	}

	// Refuses overwrite without --force; succeeds with --force and creates safety backup.
	if _, err := RestoreBackupArchive(dstRoot, archivePath, false); err == nil {
		t.Fatal("expected restore without --force to fail on existing db")
	}
	res2, err := RestoreBackupArchive(dstRoot, archivePath, true)
	if err != nil || res2.BackupDB == "" {
		t.Fatalf("expected restore --force to save pre-restore backup, got %+v err=%v", res2, err)
	}
}
