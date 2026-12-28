// Package schedulecheck registers Agent-authored checks on their own Computer.
package schedulecheck

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/protocol"
)

const (
	dir     = "schedule-checks"
	maxSize = 1 << 20
)

// Never resolve a path provided by the Server. IDs only select a local snapshot.
func validID(id string) bool {
	u, err := uuid.Parse(id)
	return err == nil && u.Version() == 4 && u.String() == id
}

func regularFile(root *os.Root, name string) (*os.File, error) {
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxSize || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		f.Close()
		return nil, errors.New("expected a regular file with one link, at most 1 MiB")
	}
	return f, nil
}

func Register(home, path string) (string, error) {
	if home == "" || !filepath.IsLocal(path) || strings.Contains(path, "\\") {
		return "", errors.New("--check requires a script relative to the agent workspace")
	}
	path = filepath.Clean(path)
	if strings.EqualFold(strings.Split(path, string(filepath.Separator))[0], "attachments") {
		return "", errors.New("cannot register attachments as checks")
	}
	baseDir, err := filepath.EvalSymlinks(filepath.Join(home, "workspace"))
	if err != nil {
		return "", err
	}
	workspace, err := os.OpenRoot(baseDir)
	if err != nil {
		return "", err
	}
	defer workspace.Close()
	if real, err := filepath.EvalSymlinks(filepath.Join(workspace.Name(), path)); err != nil || real != filepath.Join(workspace.Name(), path) {
		return "", errors.New("check script must exist and cannot be a symlink")
	}
	f, err := regularFile(workspace, path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	src, err := io.ReadAll(io.LimitReader(f, maxSize+1))
	if err != nil || len(src) > maxSize || !bytes.HasPrefix(src, []byte("#!")) || bytes.IndexByte(src, 0) >= 0 {
		return "", errors.New("expected a self-contained script starting with #! (max 1 MiB)")
	}
	base := filepath.Join(home, dir)
	if err := os.Mkdir(base, 0700); err != nil && !os.IsExist(err) {
		return "", err
	}
	if err := validateDir(base); err != nil {
		return "", err
	}
	id := uuid.NewString()
	file, err := os.OpenFile(filepath.Join(base, id), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0700)
	if err != nil {
		return "", err
	}
	_, err = file.Write(src)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		Remove(home, id)
		return "", err
	}
	return id, nil
}

func validateDir(base string) error {
	info, err := os.Lstat(base)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return errors.New("missing or unsafe local check directory")
	}
	return nil
}

func Remove(home, id string) {
	if home != "" && validID(id) && validateDir(filepath.Join(home, dir)) == nil {
		_ = os.Remove(filepath.Join(home, dir, id))
	}
}

func Run(ctx context.Context, home, workDir, id string) string {
	base := filepath.Join(home, dir)
	if !validID(id) || home == "" || workDir == "" || validateDir(base) != nil {
		return protocol.CheckFailed
	}
	root, err := os.OpenRoot(base)
	if err != nil {
		return protocol.CheckFailed
	}
	defer root.Close()
	f, err := regularFile(root, id)
	if err != nil {
		return protocol.CheckFailed
	}
	defer f.Close()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(base, id))
	cmd.Dir = workDir
	cmd.Env = []string{"HOME=" + workDir, "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Kill children too, including background commands left by a finished script.
	kill := func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.Cancel = kill
	err = cmd.Run()
	if cmd.Process != nil {
		_ = kill()
	}
	if ctx.Err() != nil {
		return protocol.CheckTimeout
	}
	if err == nil {
		return protocol.CheckUnchanged
	}
	if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 10 {
		return protocol.CheckChanged
	}
	return protocol.CheckFailed
}
