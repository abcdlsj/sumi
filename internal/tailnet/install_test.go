package tailnet

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallScript(t *testing.T) {
	// A reset can leave a valid-looking version on stdout or a partial binary on disk.
	const stubs = `
uname() { if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi; }
curl() {
case "$*" in
  *latest.json*)
    echo manifest >> "$HOME/calls"
    case "$MODE" in
      invalid) echo '{"version":"../bad"}' ;;
      empty) echo '{}' ;;
      *) echo '{"version":"1.2.3"}' ;;
    esac
    case "$MODE" in reset|fallback) return 56 ;; esac ;;
  *releases/latest*)
    echo api >> "$HOME/calls"
    [ "$MODE" = fallback ] || return 28
    echo '{"tag_name":"v1.2.3"}' ;;
  *)
    echo download >> "$HOME/calls"
    case "$*" in *"/download/v1.2.3/sumi-1.2.3-x86_64-unknown-linux-gnu "*) ;; *) return 22 ;; esac
    while [ "$1" != -o ]; do shift; done
    [ "$MODE" != blank ] || return 0
    echo content > "$2"
    [ "$MODE" != partial ] || return 56 ;;
esac
return 0
}
`
	for _, tc := range []struct{ mode, calls, failure string }{
		{"ok", "manifest download", ""},
		{"fallback", "manifest api download", ""},
		{"reset", "manifest api", "latest Sumi version"},
		{"empty", "manifest api", "latest Sumi version"},
		{"invalid", "manifest api", "latest Sumi version"},
		{"partial", "manifest download", "download Sumi 1.2.3"},
		{"blank", "manifest download", "download Sumi 1.2.3"},
		{"installed", "", ""},
		{"disabled", "", "not installed"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			home := t.TempDir()
			if tc.mode == "installed" {
				if err := os.WriteFile(filepath.Join(home, "sumi"), []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
					t.Fatal(err)
				}
			}
			args := []string{"-c", stubs + installScript + "\ntest -x \"$BIN\"", "sh"}
			if tc.mode == "disabled" {
				args = append(args, "", "", "0")
			}
			cmd := exec.CommandContext(t.Context(), "/bin/sh", args...)
			cmd.Env = []string{"HOME=" + home, "PATH=" + home + ":/usr/bin:/bin", "MODE=" + tc.mode}
			out, err := cmd.CombinedOutput()
			if (err == nil) != (tc.failure == "") || !strings.Contains(string(out), tc.failure) {
				t.Fatalf("exit=%v, expected failure containing %q", err, tc.failure)
			}
			log, _ := os.ReadFile(filepath.Join(home, "calls"))
			if got := strings.Join(strings.Fields(string(log)), " "); got != tc.calls {
				t.Fatalf("calls = %q, want %q", got, tc.calls)
			}
			if tc.failure != "" {
				files, _ := filepath.Glob(filepath.Join(home, ".sumi/releases/*/*"))
				if len(files) != 0 {
					t.Fatal("failed install left a binary behind")
				}
			}
		})
	}
}
