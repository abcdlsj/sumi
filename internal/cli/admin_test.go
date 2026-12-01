package cli_test

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/cli"
	"github.com/abcdlsj/sumi/internal/server"
	"github.com/abcdlsj/sumi/internal/store"
)

type cliResp struct {
	OK    bool            `json:"ok"`
	Data  json.RawMessage `json:"data"`
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func runAdmin(t *testing.T, cfgPath, serverURL string, args ...string) (int, cliResp) {
	t.Helper()
	full := append([]string{"admin", "--config", cfgPath, "--server", serverURL}, args...)
	var out bytes.Buffer
	code := cli.Run(full, &out)
	var resp cliResp
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("decode cli output for %v: %v (raw=%q)", args, err, out.String())
	}
	return code, resp
}

func TestAdminCLISandboxGuardAndFullLifecycle(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	svc := app.NewService(st, app.NewEventHub(), nil)
	srv := server.New(svc, server.Config{}, nil)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	cfgPath := filepath.Join(t.TempDir(), "admin.json")

	// Guardrail: agent sandbox must be blocked from using `sumi admin`.
	t.Setenv("SUMI_DRIVER_TOKEN", "agent-token-should-block")
	code, resp := runAdmin(t, cfgPath, ts.URL, "space", "list")
	if code == 0 || resp.OK || resp.Error == nil || resp.Error.Code != "permission_denied" {
		t.Fatalf("expected permission_denied inside agent sandbox, got code=%d resp=%+v", code, resp)
	}
	t.Setenv("SUMI_DRIVER_TOKEN", "")

	// Register human operator & verify config permissions are 0600.
	code, resp = runAdmin(t, cfgPath, ts.URL, "register", "--email", "admin@sumi.dev", "--name", "Owner", "--password", "secret1234")
	if code != 0 || !resp.OK {
		t.Fatalf("register failed: code=%d err=%+v", code, resp.Error)
	}
	fi, err := os.Stat(cfgPath)
	if err != nil {
		t.Fatalf("stat admin config: %v", err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("expected admin.json mode 0600, got %o", fi.Mode().Perm())
	}

	// Create space and set as default.
	code, resp = runAdmin(t, cfgPath, ts.URL, "space", "create", "--slug", "dev", "--name", "Dev", "--use")
	if code != 0 || !resp.OK {
		t.Fatalf("space create failed: code=%d err=%+v", code, resp.Error)
	}

	// Pair computer.
	code, resp = runAdmin(t, cfgPath, ts.URL, "computer", "pair", "--name", "mbp")
	if code != 0 || !resp.OK {
		t.Fatalf("computer pair failed: code=%d err=%+v", code, resp.Error)
	}

	// Create pi and agy agents directly (no action card).
	code, resp = runAdmin(t, cfgPath, ts.URL,
		"agent", "create",
		"--name", "F",
		"--role", "Coordinator",
		"--computer", "mbp",
		"--driver", "acp",
		"--provider", "pi",
		"--command", "ak commandcode-pi",
		"--pi-provider", "commandcode",
		"--pi-model", "deepseek/deepseek-v4.1-flash",
		"--pi-package", "npm:pi-commandcode-provider",
	)
	if code != 0 || !resp.OK {
		t.Fatalf("agent create F failed: code=%d err=%+v", code, resp.Error)
	}

	code, resp = runAdmin(t, cfgPath, ts.URL,
		"agent", "create",
		"--name", "SumiDev",
		"--role", "Core developer",
		"--provider", "agy",
		"--agy-model", "gemini-4-neon",
		"--agy-effort", "medium",
	)
	if code != 0 || !resp.OK {
		t.Fatalf("agent create SumiDev failed: code=%d err=%+v", code, resp.Error)
	}

	// Update profile, driver, permissions, and trigger reset_memory.
	code, resp = runAdmin(t, cfgPath, ts.URL, "agent", "update", "@F", "--role", "Warren orchestrator")
	if code != 0 || !resp.OK {
		t.Fatalf("agent update failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL,
		"agent", "driver", "@F",
		"--provider", "pi",
		"--command", "ak opendesign-pi",
		"--pi-provider", "ak-opendesign-pi",
		"--pi-model", "deepseek-v4.1-flash",
	)
	if code != 0 || !resp.OK {
		t.Fatalf("agent driver update failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "perm", "grant", "@F", "agent.create")
	if code != 0 || !resp.OK {
		t.Fatalf("perm grant failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "agent", "control", "@SumiDev", "reset_memory")
	if code != 0 || !resp.OK {
		t.Fatalf("agent control reset_memory failed: code=%d err=%+v", code, resp.Error)
	}

	// Channel with underscore slug, messaging, tasks, archive/unarchive, delete.
	code, resp = runAdmin(t, cfgPath, ts.URL, "channel", "create", "--slug", "sumi_dev", "--kind", "private", "--member", "@F,@SumiDev")
	if code != 0 || !resp.OK {
		t.Fatalf("channel create sumi_dev failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "send", "#sumi_dev", "--body", "kickoff")
	if code != 0 || !resp.OK {
		t.Fatalf("send failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "read", "#sumi_dev", "--limit", "10")
	if code != 0 || !resp.OK {
		t.Fatalf("read failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "task", "create", "--channel", "#sumi_dev", "--title", "Ship admin CLI", "--assignee", "@SumiDev")
	if code != 0 || !resp.OK {
		t.Fatalf("task create failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "task", "status", "#1", "done")
	if code != 0 || !resp.OK {
		t.Fatalf("task status failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "channel", "archive", "#sumi_dev")
	if code != 0 || !resp.OK {
		t.Fatalf("channel archive failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "channel", "unarchive", "#sumi_dev")
	if code != 0 || !resp.OK {
		t.Fatalf("channel unarchive failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "channel", "delete", "#sumi_dev")
	if code == 0 || resp.OK {
		t.Fatalf("expected channel delete without --yes to fail")
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "channel", "delete", "#sumi_dev", "--yes")
	if code != 0 || !resp.OK {
		t.Fatalf("channel delete failed: code=%d err=%+v", code, resp.Error)
	}

	// Retire @F and verify name reuse.
	code, resp = runAdmin(t, cfgPath, ts.URL, "agent", "retire", "@F")
	if code == 0 || resp.OK {
		t.Fatalf("expected agent retire without --yes to fail")
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "agent", "retire", "@F", "--yes")
	if code != 0 || !resp.OK {
		t.Fatalf("agent retire failed: code=%d err=%+v", code, resp.Error)
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "agent", "create", "--name", "F", "--provider", "pi")
	if code != 0 || !resp.OK {
		t.Fatalf("expected recreating retired agent @F to succeed: code=%d err=%+v", code, resp.Error)
	}

	// Delete space requires --yes and succeeds with it.
	code, resp = runAdmin(t, cfgPath, ts.URL, "space", "delete", "dev")
	if code == 0 || resp.OK {
		t.Fatalf("expected space delete without --yes to fail")
	}
	code, resp = runAdmin(t, cfgPath, ts.URL, "space", "delete", "dev", "--yes")
	if code != 0 || !resp.OK {
		t.Fatalf("space delete failed: code=%d err=%+v", code, resp.Error)
	}
}
