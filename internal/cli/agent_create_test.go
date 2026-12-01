package cli

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func TestCLIAgentCreateForwardsAgyFlags(t *testing.T) {
	dir, err := os.MkdirTemp("", "sumi-cli")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	var gotBody map[string]any
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/agents" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"agent":{"id":"a1","display_name":"Nova"}}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	t.Setenv("SUMI_SOCKET", sock)
	t.Setenv("SUMI_DRIVER_TOKEN", "tok-test")

	var out bytes.Buffer
	code := Run([]string{
		"agent", "create",
		"--name", "Nova",
		"--role", "Fast reviewer",
		"--driver", "acp",
		"--provider", "agy",
		"--agy-model", "gemini-4-hydrogen",
		"--agy-effort", "low",
		"--context-window", "200000",
	}, &out)
	if code != 0 {
		t.Fatalf("agent create exit=%d out=%s", code, out.String())
	}
	if gotBody["driver_kind"] != "acp" {
		t.Fatalf("driver_kind = %v", gotBody["driver_kind"])
	}
	cfg, _ := gotBody["driver_config"].(map[string]any)
	if cfg["provider"] != "agy" || cfg["agy_model"] != "gemini-4-hydrogen" || cfg["agy_effort"] != "low" || cfg["context_window"] != float64(200_000) {
		t.Fatalf("unexpected driver_config: %#v", cfg)
	}
}
