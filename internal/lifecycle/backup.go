package lifecycle

import (
	"archive/tar"
	"compress/gzip"
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type BackupSummary struct {
	ArchivePath string `json:"archive_path"`
	DataRoot    string `json:"data_root"`
	Files       int    `json:"files"`
	Bytes       int64  `json:"bytes"`
}

type RestoreSummary struct {
	ArchivePath string `json:"archive_path"`
	DataRoot    string `json:"data_root"`
	Files       int    `json:"files"`
	BackupDB    string `json:"backup_db,omitempty"`
}

func RunBackup(args []string) int {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	dataRootFlag := fs.String("data-root", "", "Sumi data root directory (default ~/.sumi)")
	outFlag := fs.String("out", "", "Output .tar.gz path (default <data-root>/backups/sumi-archive-<ts>.tar.gz)")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	root, err := resolveDataRoot(*dataRootFlag)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	outPath := strings.TrimSpace(*outFlag)
	if outPath == "" {
		ts := time.Now().UTC().Format("20060102-150405")
		outPath = filepath.Join(root, "backups", fmt.Sprintf("sumi-archive-%s.tar.gz", ts))
	}
	res, err := CreateBackupArchive(root, outPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if *asJSON {
		_ = json.NewEncoder(os.Stdout).Encode(res)
		return 0
	}
	fmt.Printf("backup created: %s (%d files, %d bytes)\n", res.ArchivePath, res.Files, res.Bytes)
	return 0
}

func RunRestore(args []string) int {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	dataRootFlag := fs.String("data-root", "", "Sumi data root directory (default ~/.sumi)")
	inFlag := fs.String("in", "", "Input .tar.gz archive path")
	force := fs.Bool("force", false, "Overwrite existing sumi.db (saves a safety backup first)")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	inPath := strings.TrimSpace(*inFlag)
	if inPath == "" {
		fmt.Fprintln(os.Stderr, "restore requires --in <archive.tar.gz>")
		return 2
	}
	root, err := resolveDataRoot(*dataRootFlag)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	res, err := RestoreBackupArchive(root, inPath, *force)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if *asJSON {
		_ = json.NewEncoder(os.Stdout).Encode(res)
		return 0
	}
	fmt.Printf("restored %d files into %s\n", res.Files, res.DataRoot)
	if res.BackupDB != "" {
		fmt.Printf("previous db saved to: %s\n", res.BackupDB)
	}
	return 0
}

// CreateBackupArchive produces a consistent tar.gz snapshot of sumi.db (via SQLite VACUUM INTO),
// attachment objects/, and agent memory directories under computer/agents/*/memory/.
func CreateBackupArchive(dataRoot, outPath string) (BackupSummary, error) {
	dbPath := filepath.Join(dataRoot, "sumi.db")
	if _, err := os.Stat(dbPath); err != nil {
		return BackupSummary{}, fmt.Errorf("sumi.db not found at %s: %w", dbPath, err)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return BackupSummary{}, err
	}

	tmpDir, err := os.MkdirTemp("", "sumi-backup-*")
	if err != nil {
		return BackupSummary{}, err
	}
	defer os.RemoveAll(tmpDir)

	snapDB := filepath.Join(tmpDir, "sumi.db")
	if err := snapshotSQLiteDB(dbPath, snapDB); err != nil {
		return BackupSummary{}, err
	}

	tmpArchive := outPath + ".tmp"
	f, err := os.OpenFile(tmpArchive, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return BackupSummary{}, err
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)

	fileCount := 0
	addFile := func(srcPath, tarName string) error {
		info, err := os.Stat(srcPath)
		if err != nil || info.IsDir() {
			return err
		}
		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		hdr.Name = filepath.ToSlash(tarName)
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		in, err := os.Open(srcPath)
		if err != nil {
			return err
		}
		defer in.Close()
		if _, err := io.Copy(tw, in); err != nil {
			return err
		}
		fileCount++
		return nil
	}

	if err := addFile(snapDB, "sumi.db"); err != nil {
		_ = tw.Close()
		_ = gz.Close()
		_ = f.Close()
		_ = os.Remove(tmpArchive)
		return BackupSummary{}, err
	}

	// Include attachment objects/ if present.
	objectsDir := filepath.Join(dataRoot, "objects")
	if info, err := os.Stat(objectsDir); err == nil && info.IsDir() {
		err = filepath.Walk(objectsDir, func(path string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil || fi.IsDir() {
				return walkErr
			}
			rel, err := filepath.Rel(dataRoot, path)
			if err != nil {
				return err
			}
			return addFile(path, rel)
		})
		if err != nil {
			_ = tw.Close()
			_ = gz.Close()
			_ = f.Close()
			_ = os.Remove(tmpArchive)
			return BackupSummary{}, err
		}
	}

	// Include agent memory directories under computer/agents/*/memory/ if present.
	agentsDir := filepath.Join(dataRoot, "computer", "agents")
	if entries, err := os.ReadDir(agentsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			memDir := filepath.Join(agentsDir, e.Name(), "memory")
			if info, err := os.Stat(memDir); err != nil || !info.IsDir() {
				continue
			}
			err = filepath.Walk(memDir, func(path string, fi os.FileInfo, walkErr error) error {
				if walkErr != nil || fi.IsDir() {
					return walkErr
				}
				rel, err := filepath.Rel(dataRoot, path)
				if err != nil {
					return err
				}
				return addFile(path, rel)
			})
			if err != nil {
				_ = tw.Close()
				_ = gz.Close()
				_ = f.Close()
				_ = os.Remove(tmpArchive)
				return BackupSummary{}, err
			}
		}
	}

	if err := tw.Close(); err != nil {
		_ = gz.Close()
		_ = f.Close()
		_ = os.Remove(tmpArchive)
		return BackupSummary{}, err
	}
	if err := gz.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpArchive)
		return BackupSummary{}, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpArchive)
		return BackupSummary{}, err
	}
	if err := os.Rename(tmpArchive, outPath); err != nil {
		_ = os.Remove(tmpArchive)
		return BackupSummary{}, err
	}
	st, err := os.Stat(outPath)
	if err != nil {
		return BackupSummary{}, err
	}
	return BackupSummary{
		ArchivePath: outPath,
		DataRoot:    dataRoot,
		Files:       fileCount,
		Bytes:       st.Size(),
	}, nil
}

func snapshotSQLiteDB(srcDB, dstDB string) error {
	db, err := sql.Open("sqlite", srcDB)
	if err != nil {
		return fmt.Errorf("open sqlite for backup: %w", err)
	}
	defer db.Close()
	escaped := strings.ReplaceAll(dstDB, "'", "''")
	if _, err := db.Exec(`VACUUM INTO '` + escaped + `'`); err != nil {
		return fmt.Errorf("sqlite VACUUM INTO: %w", err)
	}
	return nil
}

// RestoreBackupArchive extracts a Sumi backup archive into dataRoot safely.
func RestoreBackupArchive(dataRoot, archivePath string, force bool) (RestoreSummary, error) {
	if err := os.MkdirAll(dataRoot, 0o755); err != nil {
		return RestoreSummary{}, err
	}
	dbPath := filepath.Join(dataRoot, "sumi.db")
	var safetyCopy string
	if _, err := os.Stat(dbPath); err == nil {
		if !force {
			return RestoreSummary{}, fmt.Errorf("sumi.db already exists at %s (pass --force to overwrite)", dbPath)
		}
		ts := time.Now().UTC().Format("20060102-150405")
		safetyCopy = filepath.Join(dataRoot, "backups", fmt.Sprintf("pre-restore-%s.db", ts))
		if err := os.MkdirAll(filepath.Dir(safetyCopy), 0o755); err != nil {
			return RestoreSummary{}, err
		}
		if err := snapshotSQLiteDB(dbPath, safetyCopy); err != nil {
			return RestoreSummary{}, fmt.Errorf("save pre-restore backup: %w", err)
		}
		_ = os.Remove(dbPath + "-wal")
		_ = os.Remove(dbPath + "-shm")
	}

	f, err := os.Open(archivePath)
	if err != nil {
		return RestoreSummary{}, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return RestoreSummary{}, err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)

	cleanRoot := filepath.Clean(dataRoot)
	restored := 0
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return RestoreSummary{}, err
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		cleanRel := filepath.Clean(filepath.FromSlash(hdr.Name))
		if filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
			return RestoreSummary{}, fmt.Errorf("unsafe path in archive: %q", hdr.Name)
		}
		target := filepath.Join(cleanRoot, cleanRel)
		if !strings.HasPrefix(target, cleanRoot+string(filepath.Separator)) {
			return RestoreSummary{}, fmt.Errorf("archive entry escapes data root: %q", hdr.Name)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return RestoreSummary{}, err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return RestoreSummary{}, err
		}
		if _, err := io.Copy(out, tr); err != nil {
			_ = out.Close()
			return RestoreSummary{}, err
		}
		if err := out.Close(); err != nil {
			return RestoreSummary{}, err
		}
		restored++
	}
	return RestoreSummary{
		ArchivePath: archivePath,
		DataRoot:    dataRoot,
		Files:       restored,
		BackupDB:    safetyCopy,
	}, nil
}
