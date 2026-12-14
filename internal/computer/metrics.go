package computer

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
)

// collectHostMetrics gathers lightweight host CPU load, memory, and disk headroom
// using standard syscalls / OS tools (zero CGO).
func collectHostMetrics(dataDir string) *domain.ComputerMetrics {
	m := &domain.ComputerMetrics{
		CPUCount:  runtime.NumCPU(),
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
	}

	diskPath := strings.TrimSpace(dataDir)
	if diskPath == "" {
		diskPath = "/"
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(diskPath, &st); err != nil && diskPath != "/" {
		_ = syscall.Statfs("/", &st)
	}
	if st.Blocks > 0 && st.Bsize > 0 {
		bsize := uint64(st.Bsize)
		m.DiskTotalGB = (uint64(st.Blocks) * bsize) / (1 << 30)
		m.DiskFreeGB = (uint64(st.Bavail) * bsize) / (1 << 30)
	}

	switch runtime.GOOS {
	case "darwin":
		if out, err := exec.Command("sysctl", "-n", "vm.loadavg").Output(); err == nil {
			fields := strings.Fields(strings.Trim(strings.TrimSpace(string(out)), "{}"))
			if len(fields) > 0 {
				if v, err := strconv.ParseFloat(fields[0], 64); err == nil {
					m.Load1 = float64(int(v*100)) / 100
				}
			}
		}
		if out, err := exec.Command("sysctl", "-n", "hw.memsize").Output(); err == nil {
			if totalBytes, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64); err == nil {
				m.MemTotalMB = totalBytes / (1 << 20)
			}
		}
	case "linux":
		if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
			fields := strings.Fields(string(raw))
			if len(fields) > 0 {
				if v, err := strconv.ParseFloat(fields[0], 64); err == nil {
					m.Load1 = float64(int(v*100)) / 100
				}
			}
		}
		if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
			var totalKB, availKB uint64
			for _, line := range strings.Split(string(raw), "\n") {
				if strings.HasPrefix(line, "MemTotal:") {
					f := strings.Fields(line)
					if len(f) >= 2 {
						totalKB, _ = strconv.ParseUint(f[1], 10, 64)
					}
				} else if strings.HasPrefix(line, "MemAvailable:") {
					f := strings.Fields(line)
					if len(f) >= 2 {
						availKB, _ = strconv.ParseUint(f[1], 10, 64)
					}
				}
			}
			if totalKB > 0 {
				m.MemTotalMB = totalKB / 1024
				if availKB > 0 && availKB <= totalKB {
					m.MemUsedMB = (totalKB - availKB) / 1024
				}
			}
		}
	}
	return m
}

// runRemoteUpgrade downloads the latest Sumi release via the official install script and invokes
// `sumi upgrade` so the running Computer hot-upgrades in place without dropping active agents.
func (d *Daemon) runRemoteUpgrade() {
	d.mu.Lock()
	if d.remoteUpgrading {
		d.mu.Unlock()
		return
	}
	d.remoteUpgrading = true
	dataDir := d.cfg.DataDir
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.remoteUpgrading = false
		d.mu.Unlock()
	}()

	d.logger.Info("Remote computer upgrade requested; downloading latest release")
	script := `set -euo pipefail
curl -fsSL https://raw.githubusercontent.com/abcdlsj/sumi/main/scripts/install.sh | sh
BIN="$(command -v sumi || echo "$HOME/.local/bin/sumi")"
if [ -n "${SUMI_DATA_DIR:-}" ]; then
  "$BIN" upgrade --binary "$BIN" --data-root "$(dirname "$SUMI_DATA_DIR")"
else
  "$BIN" upgrade --binary "$BIN"
fi`
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.Env = append(os.Environ(), "SUMI_DATA_DIR="+dataDir)
	out, err := cmd.CombinedOutput()
	if err != nil {
		d.logger.Warn("Remote computer upgrade failed", "error", err.Error(), "output", strings.TrimSpace(string(out)))
		return
	}
	d.logger.Info("Remote computer upgrade completed", "output", strings.TrimSpace(string(out)))
}
