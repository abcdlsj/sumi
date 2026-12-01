package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func startUnixTestServer(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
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
	t.Cleanup(func() { _ = ln.Close() })
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	t.Setenv("SUMI_SOCKET", sock)
	t.Setenv("SUMI_DRIVER_TOKEN", "tok-test")
	return sock
}

func TestBatchTaskClaimCachesLookupAndReportsPartialFailure(t *testing.T) {
	var listCalls atomic.Int32
	startUnixTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/tasks":
			listCalls.Add(1)
			_, _ = w.Write([]byte(`{"tasks":[{"id":"t-1","number":1},{"id":"t-2","number":2},{"id":"t-3","number":3}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/tasks/t-1/claim":
			_, _ = w.Write([]byte(`{"task":{"id":"t-1","status":"in_progress"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/tasks/t-2/claim":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"conflict","message":"already claimed"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/tasks/t-3/claim":
			_, _ = w.Write([]byte(`{"task":{"id":"t-3","status":"in_progress"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	var out bytes.Buffer
	code := Run([]string{"task", "claim", "#1", "#2", "#3"}, &out)
	if code != 1 {
		t.Fatalf("expected exit 1 on partial failure, got %d out=%s", code, out.String())
	}
	if got := listCalls.Load(); got != 1 {
		t.Fatalf("expected /tasks lookup to be cached across batch (1 call), got %d", got)
	}

	var env struct {
		OK    bool `json:"ok"`
		Error *struct {
			Code string `json:"code"`
		} `json:"error"`
		Data struct {
			Succeeded int               `json:"succeeded"`
			Failed    int               `json:"failed"`
			Results   []batchItemResult `json:"results"`
		} `json:"data"`
	}
	if err := json.Unmarshal(out.Bytes(), &env); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if env.OK || env.Error == nil || env.Error.Code != codeBatchFailed {
		t.Fatalf("unexpected top-level error: %+v", env)
	}
	if env.Data.Succeeded != 2 || env.Data.Failed != 1 || len(env.Data.Results) != 3 {
		t.Fatalf("unexpected counts: %+v", env.Data)
	}
	if env.Data.Results[0].Target != "#1" || !env.Data.Results[0].OK ||
		env.Data.Results[1].Target != "#2" || env.Data.Results[1].OK || env.Data.Results[1].Error == nil || env.Data.Results[1].Error.Code != "conflict" ||
		env.Data.Results[2].Target != "#3" || !env.Data.Results[2].OK {
		t.Fatalf("unexpected row order/status: %+v", env.Data.Results)
	}
}

func TestBatchReactAndFollowAndChannelInvite(t *testing.T) {
	var convCalls atomic.Int32
	var mu sync.Mutex
	seen := map[string]bool{}
	startUnixTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && r.URL.Path == "/conversations" {
			convCalls.Add(1)
			_, _ = w.Write([]byte(`{"conversations":[{"id":"c-eng","kind":"public","slug":"eng"},{"id":"c-ops","kind":"public","slug":"ops"}]}`))
			return
		}
		mu.Lock()
		seen[r.Method+" "+r.URL.Path] = true
		mu.Unlock()
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// Multi-emoji react validates all before firing requests.
	var out bytes.Buffer
	if code := Run([]string{"react", "m-1", "eyes", "bogus"}, &out); code == 0 {
		t.Fatalf("expected invalid emoji in batch to fail")
	}
	if len(seen) != 0 {
		t.Fatalf("expected zero HTTP requests on invalid batch emoji, got %v", seen)
	}

	out.Reset()
	if code := Run([]string{"react", "m-1", "eyes", "rocket"}, &out); code != 0 {
		t.Fatalf("batch react failed: %s", out.String())
	}
	if !seen["PUT /messages/m-1/reactions/eyes"] || !seen["PUT /messages/m-1/reactions/rocket"] {
		t.Fatalf("missing react requests: %v", seen)
	}

	// Batch follow resolves #eng and #ops with one /conversations fetch.
	out.Reset()
	if code := Run([]string{"follow", "#eng", "#ops"}, &out); code != 0 {
		t.Fatalf("batch follow failed: %s", out.String())
	}
	if got := convCalls.Load(); got != 1 {
		t.Fatalf("expected 1 /conversations fetch across batch follow, got %d", got)
	}
	if !seen["PUT /conversations/c-eng/follow"] || !seen["PUT /conversations/c-ops/follow"] {
		t.Fatalf("missing follow requests: %v", seen)
	}

	// Batch channel invite adds multiple members.
	out.Reset()
	if code := Run([]string{"channel", "invite", "#eng", "u1", "u2"}, &out); code != 0 {
		t.Fatalf("batch invite failed: %s", out.String())
	}
	if !seen["POST /conversations/c-eng/members"] {
		t.Fatalf("missing invite request: %v", seen)
	}
}

func TestParallelUploadPreservesOrderAndBatchAttachmentDownload(t *testing.T) {
	var inFlight, maxInFlight atomic.Int32
	var gotAttachmentIDs []string
	startUnixTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/attachments":
			cur := inFlight.Add(1)
			for {
				prev := maxInFlight.Load()
				if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)
			mr, err := r.MultipartReader()
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			p, err := mr.NextPart()
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			name := p.FileName()
			_, _ = io.ReadAll(p)
			// Slow down first file to prove output preserves input order, not completion order.
			if strings.HasPrefix(name, "a-") {
				time.Sleep(60 * time.Millisecond)
			} else {
				time.Sleep(20 * time.Millisecond)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"attachment":{"id":"att-` + name + `"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/conversations/c-1/messages":
			var body struct {
				AttachmentIDs []string `json:"attachment_ids"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotAttachmentIDs = body.AttachmentIDs
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"message":{"id":"msg-1"}}`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/attachments/"):
			id := strings.TrimPrefix(r.URL.Path, "/attachments/")
			_, _ = w.Write([]byte("payload-" + id))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	dir := t.TempDir()
	t.Setenv("SUMI_DRAFT_DIR", t.TempDir())
	f1 := filepath.Join(dir, "a-first.txt")
	f2 := filepath.Join(dir, "b-second.txt")
	f3 := filepath.Join(dir, "c-third.txt")
	for _, f := range []string{f1, f2, f3} {
		if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	var out bytes.Buffer
	code := Run([]string{"send", "c-1", "--body", "hi", "--attach", f1, "--attach", f2, "--attach", f3}, &out)
	if code != 0 {
		t.Fatalf("send with multiple attachments failed: %s", out.String())
	}
	if maxInFlight.Load() < 2 {
		t.Fatalf("expected concurrent uploads, max in-flight was %d", maxInFlight.Load())
	}
	want := []string{"att-a-first.txt", "att-b-second.txt", "att-c-third.txt"}
	if len(gotAttachmentIDs) != 3 || gotAttachmentIDs[0] != want[0] || gotAttachmentIDs[1] != want[1] || gotAttachmentIDs[2] != want[2] {
		t.Fatalf("attachment order not preserved: got=%v want=%v", gotAttachmentIDs, want)
	}

	// Batch attachment download
	attDir := t.TempDir()
	t.Setenv("SUMI_ATTACHMENT_DIR", attDir)
	out.Reset()
	if code := Run([]string{"attachment", "att-1", "att-2"}, &out); code != 0 {
		t.Fatalf("batch attachment download failed: %s", out.String())
	}
	for _, id := range []string{"att-1", "att-2"} {
		raw, err := os.ReadFile(filepath.Join(attDir, id))
		if err != nil || string(raw) != "payload-"+id {
			t.Fatalf("downloaded %s mismatch: raw=%q err=%v", id, string(raw), err)
		}
	}
}
