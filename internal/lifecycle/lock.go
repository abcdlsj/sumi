package lifecycle

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
)

// ErrAlreadyLocked indicates another live process currently holds the exclusive daemon lock.
var ErrAlreadyLocked = errors.New("lock already held by another process")

// FileLock holds an exclusive advisory flock(2) on a lock file for the lifetime of a daemon.
// The lock file is intentionally never unlinked on release so concurrent acquirers always lock
// the same inode.
type FileLock struct {
	mu   sync.Mutex
	file *os.File
}

// AcquireFileLock opens path (0600) and acquires a non-blocking exclusive flock.
func AcquireFileLock(path string) (*FileLock, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create lock dir: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open lock file: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, ErrAlreadyLocked
		}
		return nil, fmt.Errorf("acquire lock: %w", err)
	}
	_ = f.Truncate(0)
	_, _ = f.Seek(0, 0)
	_, _ = f.WriteString(strconv.Itoa(os.Getpid()) + "\n")
	return &FileLock{file: f}, nil
}

// Release unlocks and closes the underlying file descriptor. Safe to call multiple times.
func (l *FileLock) Release() {
	if l == nil {
		return
	}
	l.mu.Lock()
	f := l.file
	l.file = nil
	l.mu.Unlock()
	if f != nil {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}
}
