package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
)

func TestTaskLowFrictionAndBatchCommands(t *testing.T) {
	var mu sync.Mutex
	var calls []string
	var bodies []string

	startUnixTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		rawBody, _ := io.ReadAll(r.Body)
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.RequestURI())
		bodies = append(bodies, strings.TrimSpace(string(rawBody)))
		mu.Unlock()

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/conversations":
			_, _ = w.Write([]byte(`{"conversations":[{"id":"c-eng","kind":"public","slug":"eng"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/space/members":
			_, _ = w.Write([]byte(`{"members":[{"id":"m-kitt","display_name":"Kitt"},{"id":"m-ink","display_name":"Ink"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/tasks" && r.URL.Query().Get("status") == "all":
			_, _ = w.Write([]byte(`{"tasks":[{"id":"t-1","number":1,"conversation_id":"c-t1"},{"id":"t-2","number":2,"conversation_id":"c-t2"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/tasks":
			_, _ = w.Write([]byte(`{"tasks":[{"id":"t-1","number":1}]}`))
		case r.Method == http.MethodGet && (r.URL.Path == "/tasks/t-1" || r.URL.Path == "/tasks/t-2"):
			_, _ = w.Write([]byte(`{"task":{"id":"` + strings.TrimPrefix(r.URL.Path, "/tasks/") + `"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/tasks":
			_, _ = w.Write([]byte(`{"task":{"id":"t-9","number":9,"status":"in_progress"}}`))
		case r.Method == http.MethodPost && (r.URL.Path == "/tasks/t-1/assign" || r.URL.Path == "/tasks/t-2/assign"):
			_, _ = w.Write([]byte(`{"task":{"id":"t-1","assignee_member_id":"m-kitt"}}`))
		case r.Method == http.MethodPut && r.URL.Path == "/tasks/t-1/status":
			_, _ = w.Write([]byte(`{"task":{"id":"t-1","number":1,"conversation_id":"c-t1","status":"in_review"}}`))
		case r.Method == http.MethodPut && r.URL.Path == "/tasks/t-2/status":
			_, _ = w.Write([]byte(`{"task":{"id":"t-2","number":2,"conversation_id":"c-t2","status":"done"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/conversations/c-t1/messages":
			_, _ = w.Write([]byte(`{"message":{"id":"msg-1","seq":5}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// 1. task create --assignee @me passes @me directly without /space/members lookup
	var out bytes.Buffer
	if code := Run([]string{"task", "create", "--channel", "#eng", "--title", "Ship it", "--assignee", "@me"}, &out); code != 0 {
		t.Fatalf("task create @me failed: code=%d out=%s", code, out.String())
	}
	mu.Lock()
	lastBody := bodies[len(bodies)-1]
	mu.Unlock()
	if !strings.Contains(lastBody, `"assignee_member_id":"@me"`) {
		t.Fatalf("expected @me in create payload, got %s", lastBody)
	}

	// 2. task create --assignee @Kitt resolves to m-kitt
	out.Reset()
	if code := Run([]string{"task", "create", "--channel", "#eng", "--title", "Delegate", "--assignee", "@Kitt", "--status", "todo"}, &out); code != 0 {
		t.Fatalf("task create @Kitt failed: code=%d out=%s", code, out.String())
	}
	mu.Lock()
	lastBody = bodies[len(bodies)-1]
	mu.Unlock()
	if !strings.Contains(lastBody, `"assignee_member_id":"m-kitt"`) || !strings.Contains(lastBody, `"status":"todo"`) {
		t.Fatalf("expected resolved m-kitt and todo status, got %s", lastBody)
	}

	// 3. task list --mine sends assignee=mine
	out.Reset()
	if code := Run([]string{"task", "list", "--mine"}, &out); code != 0 {
		t.Fatalf("task list --mine failed: code=%d out=%s", code, out.String())
	}
	mu.Lock()
	lastCall := calls[len(calls)-1]
	mu.Unlock()
	if lastCall != "GET /tasks?status=active&assignee=mine" {
		t.Fatalf("unexpected task list --mine call: %s", lastCall)
	}

	// 4. task show #1 #2 runs in batch
	out.Reset()
	if code := Run([]string{"task", "show", "#1", "#2"}, &out); code != 0 {
		t.Fatalf("task show batch failed: code=%d out=%s", code, out.String())
	}
	var batchEnv struct {
		OK   bool `json:"ok"`
		Data struct {
			Succeeded int `json:"succeeded"`
		} `json:"data"`
	}
	if err := json.Unmarshal(out.Bytes(), &batchEnv); err != nil || !batchEnv.OK || batchEnv.Data.Succeeded != 2 {
		t.Fatalf("unexpected batch show output: %s", out.String())
	}

	// 5. task status #1 in_review --comment posts update to task conversation in one call
	out.Reset()
	if code := Run([]string{"task", "status", "#1", "in_review", "--comment", "Ready for review"}, &out); code != 0 {
		t.Fatalf("task status --comment failed: code=%d out=%s", code, out.String())
	}
	mu.Lock()
	lastCall = calls[len(calls)-1]
	lastBody = bodies[len(bodies)-1]
	mu.Unlock()
	if lastCall != "POST /conversations/c-t1/messages" || !strings.Contains(lastBody, `"body_markdown":"Ready for review"`) {
		t.Fatalf("expected comment post after status change, got call=%s body=%s", lastCall, lastBody)
	}

	// 6. task status #1 #2 done runs in batch
	out.Reset()
	if code := Run([]string{"task", "status", "#1", "#2", "done"}, &out); code != 0 {
		t.Fatalf("task status batch failed: code=%d out=%s", code, out.String())
	}
	if err := json.Unmarshal(out.Bytes(), &batchEnv); err != nil || !batchEnv.OK || batchEnv.Data.Succeeded != 2 {
		t.Fatalf("unexpected batch status output: %s", out.String())
	}

	// 7. task assign #1 #2 --to @Kitt --reason "split" runs in batch
	out.Reset()
	if code := Run([]string{"task", "assign", "#1", "#2", "--to", "@Kitt", "--reason", "split"}, &out); code != 0 {
		t.Fatalf("task assign batch failed: code=%d out=%s", code, out.String())
	}
	if err := json.Unmarshal(out.Bytes(), &batchEnv); err != nil || !batchEnv.OK || batchEnv.Data.Succeeded != 2 {
		t.Fatalf("unexpected batch assign output: %s", out.String())
	}
}
