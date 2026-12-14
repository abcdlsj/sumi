package server

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/store"
	"github.com/abcdlsj/sumi/internal/version"
)

func doJSON(t *testing.T, client *http.Client, method, url string, body any, bearer string) (*http.Response, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("do %s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp, out
}

func TestEndToEndHTTPComputerWSAndSSE(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	svc := app.NewService(st, app.NewEventHub(), nil)
	srv := New(svc, Config{}, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	jar, _ := cookiejar.New(nil)
	human := &http.Client{Jar: jar}

	// 1. Register + Create Space + Pair Computer
	resp, _ := doJSON(t, human, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"email":        "lisi@sumi.dev",
		"password":     "password123",
		"display_name": "Lisi",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("register status=%d", resp.StatusCode)
	}

	resp, _ = doJSON(t, human, http.MethodPost, ts.URL+"/api/v1/spaces", map[string]any{
		"slug": "studio",
		"name": "Sumi Studio",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create space status=%d", resp.StatusCode)
	}

	resp, pairOut := doJSON(t, human, http.MethodPost, ts.URL+"/api/v1/computers/pair", map[string]any{
		"name":     "mac-studio",
		"hostname": "mac.local",
		"os":       "macos",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("pair computer status=%d", resp.StatusCode)
	}
	compToken := pairOut["token"].(string)
	compID := pairOut["computer"].(map[string]any)["id"].(string)

	// 2. Connect Computer WebSocket and complete Hello handshake
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/computer"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + compToken}},
	})
	if err != nil {
		t.Fatalf("dial computer ws: %v", err)
	}
	defer wsConn.CloseNow()

	helloRaw, _ := json.Marshal(protocol.Envelope{
		Type: protocol.TypeHello,
		Hello: &protocol.HelloFrame{
			ProtocolVersion: protocol.Version,
			DaemonSessionID: "sess-1",
			DaemonVersion:   "2.0.0",
			Hostname:        "mac.local",
			OS:              "macos",
		},
	})
	if err := wsConn.Write(ctx, websocket.MessageText, helloRaw); err != nil {
		t.Fatalf("write hello: %v", err)
	}
	_, ackBytes, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read hello_ack: %v", err)
	}
	var ack protocol.Envelope
	if err := json.Unmarshal(ackBytes, &ack); err != nil || ack.Type != protocol.TypeHelloAck {
		t.Fatalf("unexpected ack: %s", string(ackBytes))
	}
	if !protocol.Has(ack.HelloAck.Capabilities, protocol.CapAgentActivity) {
		t.Fatalf("hello_ack must advertise server capabilities: %v", ack.HelloAck.Capabilities)
	}

	// 3. Create Agent Lin -> Computer receives provision control frame
	resp, agentOut := doJSON(t, human, http.MethodPost, ts.URL+"/api/v1/spaces/studio/agents", map[string]any{
		"display_name":  "Lin",
		"role_text":     "Engineer",
		"computer_id":   compID,
		"driver_kind":   domain.DriverBuiltin,
		"driver_config": map[string]any{"base_url": "http://127.0.0.1:1/v1", "model": "m"},
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create agent status=%d", resp.StatusCode)
	}
	agentID := agentOut["agent"].(map[string]any)["id"].(string)

	_, ctrlBytes, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read provision frame: %v", err)
	}
	var ctrl protocol.Envelope
	if err := json.Unmarshal(ctrlBytes, &ctrl); err != nil || ctrl.Type != protocol.TypeAgentControl || ctrl.AgentControl.Action != "provision" {
		t.Fatalf("expected provision control frame, got %s", string(ctrlBytes))
	}

	// 4. Open SSE stream and verify live message.created delivery + Computer Wake frame
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/spaces/studio/events", nil)
	sseResp, err := human.Do(sseReq)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseResp.Body.Close()

	_, bootOut := doJSON(t, human, http.MethodGet, ts.URL+"/api/v1/spaces/studio/bootstrap", nil, "")
	convs := bootOut["conversations"].([]any)
	generalID := convs[0].(map[string]any)["id"].(string)

	resp, _ = doJSON(t, human, http.MethodPost, ts.URL+"/api/v1/spaces/studio/conversations/"+generalID+"/messages", map[string]any{
		"body_markdown": "@Lin check this out",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("send message status=%d", resp.StatusCode)
	}

	// Computer should receive Wake frame for Lin
	_, wakeBytes, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read wake frame: %v", err)
	}
	var wake protocol.Envelope
	if err := json.Unmarshal(wakeBytes, &wake); err != nil || wake.Type != protocol.TypeWake || wake.Wake.AgentMemberID != agentID {
		t.Fatalf("expected wake for Lin, got %s", string(wakeBytes))
	}

	// Browser SSE should receive message.created
	scanner := bufio.NewScanner(sseResp.Body)
	foundMsgEvent := false
	for scanner.Scan() {
		if strings.HasPrefix(scanner.Text(), "event: message.created") {
			foundMsgEvent = true
			break
		}
	}
	if !foundMsgEvent {
		t.Fatalf("did not receive message.created on SSE")
	}

	// 5. Agent attempts to send before reading -> HTTP 409 Held with unread messages
	compClient := &http.Client{}
	resp, heldOut := doJSON(t, compClient, http.MethodPost, ts.URL+"/api/v1/computer/agents/"+agentID+"/conversations/"+generalID+"/messages", map[string]any{
		"body_markdown": "Blind reply",
	}, compToken)
	if resp.StatusCode != http.StatusConflict || heldOut["held"] != true {
		t.Fatalf("expected 409 held, got status=%d body=%+v", resp.StatusCode, heldOut)
	}

	// Resending after hold succeeds
	resp, _ = doJSON(t, compClient, http.MethodPost, ts.URL+"/api/v1/computer/agents/"+agentID+"/conversations/"+generalID+"/messages", map[string]any{
		"body_markdown": "Read and acknowledged",
	}, compToken)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 after hold, got %d", resp.StatusCode)
	}

	// 6. Agent read without --unread / --after-seq returns latest N messages (not oldest N).
	for _, body := range []string{"msg-3", "msg-4", "msg-5"} {
		resp, _ = doJSON(t, human, http.MethodPost, ts.URL+"/api/v1/spaces/studio/conversations/"+generalID+"/messages", map[string]any{
			"body_markdown": body,
		}, "")
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("send %s status=%d", body, resp.StatusCode)
		}
	}
	resp, tailOut := doJSON(t, compClient, http.MethodGet, ts.URL+"/api/v1/computer/agents/"+agentID+"/conversations/"+generalID+"/messages?limit=2", nil, compToken)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("agent read tail status=%d", resp.StatusCode)
	}
	tailMsgs := tailOut["messages"].([]any)
	if len(tailMsgs) != 2 || tailMsgs[0].(map[string]any)["body_markdown"] != "msg-4" || tailMsgs[1].(map[string]any)["body_markdown"] != "msg-5" {
		t.Fatalf("expected latest 2 messages (msg-4, msg-5), got %+v", tailMsgs)
	}

	// Agent read with after_seq=1 returns ascending messages starting at seq 2.
	resp, ascOut := doJSON(t, compClient, http.MethodGet, ts.URL+"/api/v1/computer/agents/"+agentID+"/conversations/"+generalID+"/messages?after_seq=1&limit=2", nil, compToken)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("agent read after_seq status=%d", resp.StatusCode)
	}
	ascMsgs := ascOut["messages"].([]any)
	if len(ascMsgs) != 2 || ascMsgs[0].(map[string]any)["body_markdown"] != "Read and acknowledged" || ascMsgs[1].(map[string]any)["body_markdown"] != "msg-3" {
		t.Fatalf("expected ascending messages after seq 1, got %+v", ascMsgs)
	}
}

func TestSSEFiltersPrivateChannelsAndPersonalGroups(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	svc := app.NewService(st, app.NewEventHub(), nil)
	srv := New(svc, Config{}, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ownerJar, _ := cookiejar.New(nil)
	ownerClient := &http.Client{Jar: ownerJar}
	resp, _ := doJSON(t, ownerClient, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"email": "owner@sumi.dev", "password": "password123", "display_name": "Owner",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("register owner status=%d", resp.StatusCode)
	}
	resp, spaceOut := doJSON(t, ownerClient, http.MethodPost, ts.URL+"/api/v1/spaces", map[string]any{
		"slug": "studio", "name": "Studio",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create space status=%d", resp.StatusCode)
	}
	spaceID := spaceOut["space"].(map[string]any)["id"].(string)

	// Register a second human member and add them to the space.
	otherJar, _ := cookiejar.New(nil)
	otherClient := &http.Client{Jar: otherJar}
	resp, otherUserOut := doJSON(t, otherClient, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"email": "other@sumi.dev", "password": "password123", "display_name": "Other",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("register other status=%d", resp.StatusCode)
	}
	otherUserID := otherUserOut["user"].(map[string]any)["id"].(string)
	if err := st.WithWriteTx(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec(
			`INSERT INTO members (id, space_id, user_id, kind, display_name, access_level, created_at) VALUES ('m-other', ?, ?, 'human', 'Other', 'member', ?)`,
			spaceID, otherUserID, store.FormatTime(time.Now().UTC()),
		)
		return err
	}); err != nil {
		t.Fatalf("insert other member: %v", err)
	}

	// Owner creates a private channel without Other, plus a personal channel group.
	resp, privOut := doJSON(t, ownerClient, http.MethodPost, ts.URL+"/api/v1/spaces/studio/channels", map[string]any{
		"slug": "secret-room", "kind": "private",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create private channel status=%d", resp.StatusCode)
	}
	privID := privOut["conversation"].(map[string]any)["id"].(string)

	_, bootOut := doJSON(t, ownerClient, http.MethodGet, ts.URL+"/api/v1/spaces/studio/bootstrap", nil, "")
	var generalID string
	for _, raw := range bootOut["conversations"].([]any) {
		c := raw.(map[string]any)
		if c["slug"] == "general" {
			generalID = c["id"].(string)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/spaces/studio/events", nil)
	sseResp, err := otherClient.Do(sseReq)
	if err != nil {
		t.Fatalf("open other SSE: %v", err)
	}
	defer sseResp.Body.Close()

	// Owner posts to private channel, creates personal group, then posts to #general.
	doJSON(t, ownerClient, http.MethodPost, ts.URL+"/api/v1/spaces/studio/conversations/"+privID+"/messages", map[string]any{
		"body_markdown": "private note",
	}, "")
	doJSON(t, ownerClient, http.MethodPost, ts.URL+"/api/v1/spaces/studio/channel-groups", map[string]any{
		"name": "Owner Private Group",
	}, "")
	doJSON(t, ownerClient, http.MethodPost, ts.URL+"/api/v1/spaces/studio/conversations/"+generalID+"/messages", map[string]any{
		"body_markdown": "public hello",
	}, "")

	scanner := bufio.NewScanner(sseResp.Body)
	var curEvent string
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "event: ") {
			curEvent = strings.TrimPrefix(line, "event: ")
			continue
		}
		if strings.HasPrefix(line, "data: ") {
			data := strings.TrimPrefix(line, "data: ")
			if strings.Contains(data, privID) {
				t.Fatalf("leaked private channel event to non-member: %s %s", curEvent, data)
			}
			if curEvent == "channel_groups.changed" {
				t.Fatalf("leaked personal channel_groups.changed to another member: %s", data)
			}
			if curEvent == "message.created" && strings.Contains(data, generalID) {
				return
			}
		}
	}
	t.Fatalf("never received expected public channel SSE event")
}

func TestHealthReportsProtocolAndAppVersion(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	svc := app.NewService(st, app.NewEventHub(), nil)

	cases := []struct {
		name       string
		appVersion string
		want       string
	}{
		{name: "stamped release", appVersion: "6.0.4", want: "6.0.4"},
		{name: "unstamped build falls back", appVersion: "", want: version.Dev},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := New(svc, Config{AppVersion: tc.appVersion}, nil)
			ts := httptest.NewServer(srv.Handler())
			defer ts.Close()

			resp, body := doJSON(t, http.DefaultClient, http.MethodGet, ts.URL+"/api/v1/health", nil, "")
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("health status=%d", resp.StatusCode)
			}
			if got := body["app_version"]; got != tc.want {
				t.Fatalf("app_version=%v, want %s", got, tc.want)
			}
			if got, ok := body["version"].(float64); !ok || int(got) != protocol.Version {
				t.Fatalf("version=%v, want protocol %d", body["version"], protocol.Version)
			}
		})
	}
}

func TestAgentMemoryHTTPAndCapabilityNegotiation(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	svc := app.NewService(st, app.NewEventHub(), nil)
	srv := New(svc, Config{}, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ownerJar, _ := cookiejar.New(nil)
	owner := &http.Client{Jar: ownerJar}
	resp, _ := doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"email": "owner@sumi.dev", "password": "password123", "display_name": "Owner",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("register owner status=%d", resp.StatusCode)
	}
	resp, _ = doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/spaces", map[string]any{
		"slug": "studio", "name": "Studio",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create space status=%d", resp.StatusCode)
	}
	resp, pairOut := doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/computers/pair", map[string]any{
		"name": "mac", "hostname": "mac.local", "os": "macos",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("pair computer status=%d", resp.StatusCode)
	}
	compToken := pairOut["token"].(string)
	compID := pairOut["computer"].(map[string]any)["id"].(string)

	// Outsider from another space must not read this agent's memory.
	outsiderJar, _ := cookiejar.New(nil)
	outsider := &http.Client{Jar: outsiderJar}
	resp, _ = doJSON(t, outsider, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"email": "outsider@sumi.dev", "password": "password123", "display_name": "Outsider",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("register outsider status=%d", resp.StatusCode)
	}

	// Connect Computer with full capabilities (including CapAgentMemory).
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/computer"

	dialComp := func(sessionID string, caps []string) *websocket.Conn {
		t.Helper()
		c, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{"Authorization": []string{"Bearer " + compToken}},
		})
		if err != nil {
			t.Fatalf("dial ws: %v", err)
		}
		helloRaw, _ := json.Marshal(protocol.Envelope{
			Type: protocol.TypeHello,
			Hello: &protocol.HelloFrame{
				ProtocolVersion: protocol.Version,
				DaemonSessionID: sessionID,
				DaemonVersion:   "2.0.0",
				Hostname:        "mac.local",
				OS:              "macos",
				Capabilities:    caps,
			},
		})
		if err := c.Write(ctx, websocket.MessageText, helloRaw); err != nil {
			t.Fatalf("write hello: %v", err)
		}
		_, ackRaw, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("read hello_ack: %v", err)
		}
		var ack protocol.Envelope
		if err := json.Unmarshal(ackRaw, &ack); err != nil || ack.HelloAck == nil {
			t.Fatalf("unexpected hello_ack")
		}
		return c
	}

	wsConn := dialComp("sess-mem-1", protocol.Supported)
	defer wsConn.CloseNow()

	resp, agentOut := doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/spaces/studio/agents", map[string]any{
		"display_name": "Lin",
		"role_text":    "Engineer",
		"computer_id":  compID,
		"driver_kind":  "builtin",
		"driver_config": map[string]any{
			"base_url": "http://127.0.0.1:4000/v1",
			"model":    "gpt-5-mini",
		},
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create agent status=%d", resp.StatusCode)
	}
	agentID := agentOut["agent"].(map[string]any)["id"].(string)

	// Fake computer loop answering memory list & read frames.
	seenScopes := make(chan domain.WorkspaceScope, 4)
	go func() {
		for {
			_, raw, err := wsConn.Read(ctx)
			if err != nil {
				return
			}
			var env protocol.Envelope
			if err := json.Unmarshal(raw, &env); err != nil {
				continue
			}
			switch env.Type {
			case protocol.TypeWorkspaceList:
				seenScopes <- env.WorkspaceList.Scope
				out, _ := json.Marshal(protocol.Envelope{
					Type: protocol.TypeWorkspaceListResult,
					WorkspaceListResult: &protocol.WorkspaceListResultFrame{
						RequestID: env.WorkspaceList.RequestID,
						Listing: &domain.WorkspaceListing{
							RootPath: "/tmp/agents/lin/memory",
							Path:     env.WorkspaceList.Path,
							Entries:  []domain.WorkspaceFileNode{{Name: "MEMORY.md", Path: "MEMORY.md", Size: 10}},
						},
					},
				})
				_ = wsConn.Write(ctx, websocket.MessageText, out)
			case protocol.TypeWorkspaceRead:
				seenScopes <- env.WorkspaceRead.Scope
				out, _ := json.Marshal(protocol.Envelope{
					Type: protocol.TypeWorkspaceReadResult,
					WorkspaceReadResult: &protocol.WorkspaceReadResultFrame{
						RequestID: env.WorkspaceRead.RequestID,
						File: &domain.WorkspaceFileContent{
							Path:     env.WorkspaceRead.Path,
							Encoding: "utf8",
							Content:  "# Memory\n",
							Size:     9,
						},
					},
				})
				_ = wsConn.Write(ctx, websocket.MessageText, out)
			}
		}
	}()

	// Outsider is rejected by space membership check.
	resp, _ = doJSON(t, outsider, http.MethodGet, ts.URL+"/api/v1/spaces/studio/agents/"+agentID+"/memory", nil, "")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider memory list status=%d, want 403", resp.StatusCode)
	}

	// Owner can list and read memory; server sends scope="memory".
	resp, listBody := doJSON(t, owner, http.MethodGet, ts.URL+"/api/v1/spaces/studio/agents/"+agentID+"/memory", nil, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner memory list status=%d", resp.StatusCode)
	}
	if entries, ok := listBody["entries"].([]any); !ok || len(entries) != 1 {
		t.Fatalf("unexpected memory listing payload")
	}
	if sc := <-seenScopes; sc != domain.ScopeMemory {
		t.Fatalf("list frame scope=%q, want %q", sc, domain.ScopeMemory)
	}

	resp, fileBody := doJSON(t, owner, http.MethodGet, ts.URL+"/api/v1/spaces/studio/agents/"+agentID+"/memory/file?path=MEMORY.md", nil, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner memory read status=%d", resp.StatusCode)
	}
	if fileBody["path"] != "MEMORY.md" {
		t.Fatalf("unexpected memory file path=%v", fileBody["path"])
	}
	if sc := <-seenScopes; sc != domain.ScopeMemory {
		t.Fatalf("read frame scope=%q, want %q", sc, domain.ScopeMemory)
	}

	// Older computer daemon advertising only CapAgentWorkspace cannot serve memory scope.
	wsConnOld := dialComp("sess-mem-old", []string{protocol.CapAgentWorkspace})
	defer wsConnOld.CloseNow()
	resp, _ = doJSON(t, owner, http.MethodGet, ts.URL+"/api/v1/spaces/studio/agents/"+agentID+"/memory", nil, "")
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("memory list against legacy daemon status=%d, want 503", resp.StatusCode)
	}
}

func TestDeleteComputerHTTP(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	svc := app.NewService(st, app.NewEventHub(), nil)
	srv := New(svc, Config{}, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	jar, _ := cookiejar.New(nil)
	owner := &http.Client{Jar: jar}

	resp, _ := doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"email": "owner@sumi.dev", "password": "password123", "display_name": "Lisi",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("register status=%d", resp.StatusCode)
	}
	resp, _ = doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/spaces", map[string]any{
		"slug": "studio", "name": "Studio",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create space status=%d", resp.StatusCode)
	}
	resp, pairOut := doJSON(t, owner, http.MethodPost, ts.URL+"/api/v1/computers/pair", map[string]any{
		"name": "Oops Mac", "hostname": "oops.local", "os": "macos",
	}, "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("pair status=%d", resp.StatusCode)
	}
	compID := pairOut["computer"].(map[string]any)["id"].(string)

	// Delete empty computer succeeds.
	resp, _ = doJSON(t, owner, http.MethodDelete, ts.URL+"/api/v1/spaces/studio/computers/"+compID, nil, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete computer status=%d, want 200", resp.StatusCode)
	}

	// Deleted computer no longer appears in list and repeat delete returns 404.
	resp, listOut := doJSON(t, owner, http.MethodGet, ts.URL+"/api/v1/spaces/studio/computers", nil, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list computers status=%d", resp.StatusCode)
	}
	if comps, _ := listOut["computers"].([]any); len(comps) != 0 {
		t.Fatalf("expected 0 computers after delete, got %d", len(comps))
	}
	resp, _ = doJSON(t, owner, http.MethodDelete, ts.URL+"/api/v1/spaces/studio/computers/"+compID, nil, "")
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("repeat delete status=%d, want 404", resp.StatusCode)
	}
}
