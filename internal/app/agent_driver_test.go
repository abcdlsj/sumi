package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
)

const testSecret = "sk-test-secret-value"

func storedDriverConfig(t *testing.T, svc *Service, agentID string) (string, domain.DriverConfig) {
	t.Helper()
	var kind, raw string
	if err := svc.store.ReadDB().QueryRow(`SELECT driver_kind, driver_config_json FROM agents WHERE member_id = ?`, agentID).Scan(&kind, &raw); err != nil {
		t.Fatalf("read agent: %v", err)
	}
	return kind, domain.ParseDriverConfig(raw)
}

func TestCreateAgentValidatesAndRedactsDriverConfig(t *testing.T) {
	svc, spy, space, owner, comp := setupTestService(t)
	ctx := context.Background()

	_, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Bad", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin,
		DriverConfig: domain.DriverConfig{BaseURL: "not a url", Model: "m"},
	})
	var de *domain.Error
	if !errors.As(err, &de) || de.Code != domain.CodeInvalidArgument || !strings.Contains(de.Message, "driver_config.base_url") {
		t.Fatalf("want invalid base_url error, got %v", err)
	}
	if _, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "BadACP", ComputerID: comp.ID, DriverKind: domain.DriverACP,
	}); !errors.As(err, &de) || !strings.Contains(de.Message, "driver_config.provider") {
		t.Fatalf("want missing provider error, got %v", err)
	}

	agent, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin,
		DriverConfig: domain.DriverConfig{BaseURL: "https://api.example.com/v1", Model: "gpt", APIKey: testSecret},
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	raw, _ := json.Marshal(agent)
	if strings.Contains(string(raw), testSecret) || !strings.Contains(string(raw), `"api_key_set":true`) {
		t.Fatalf("create response must redact api_key: %s", raw)
	}
	members, err := svc.ListMembers(ctx, space.ID)
	if err != nil {
		t.Fatalf("list members: %v", err)
	}
	raw, _ = json.Marshal(members)
	if strings.Contains(string(raw), testSecret) || !strings.Contains(string(raw), `"api_key_set":true`) {
		t.Fatalf("members must redact api_key: %s", raw)
	}

	// The provision spec for the hosting Computer keeps the full config.
	if len(spy.controls) != 1 || spy.controls[0].Spec == nil || spy.controls[0].Spec.DriverConfig.APIKey != testSecret {
		t.Fatalf("provision spec must carry api_key, got %+v", spy.controls)
	}
	specs, err := svc.SetComputerStatus(ctx, comp.ID, "online", &ComputerHello{DaemonVersion: "2.0.0"})
	if err != nil || len(specs) != 1 || specs[0].DriverConfig.APIKey != testSecret {
		t.Fatalf("hello_ack spec must carry api_key, got %+v err=%v", specs, err)
	}
}

func TestUpdateAgentDriverKeepsKeyAndReprovisions(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	agent, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin,
		DriverConfig: domain.DriverConfig{BaseURL: "https://a.example/v1", Model: "m1", APIKey: testSecret},
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	updated, err := svc.UpdateAgentDriver(ctx, owner, agent.ID, domain.DriverBuiltin,
		domain.DriverConfig{BaseURL: "https://b.example/v1", Model: "m2"})
	if err != nil {
		t.Fatalf("update driver: %v", err)
	}
	if v := updated.Agent.DriverConfig; v.BaseURL != "https://b.example/v1" || v.Model != "m2" || v.APIKeySet == nil || !*v.APIKeySet {
		t.Fatalf("unexpected view %+v", v)
	}
	raw, _ := json.Marshal(updated)
	if strings.Contains(string(raw), testSecret) {
		t.Fatalf("update response leaked api_key: %s", raw)
	}
	if _, cfg := storedDriverConfig(t, svc, agent.ID); cfg.APIKey != testSecret || cfg.Model != "m2" {
		t.Fatalf("omitted api_key must keep stored key, got %+v", cfg)
	}
	last := spy.controls[len(spy.controls)-1]
	if last.Action != "provision" || last.Spec == nil || last.Spec.DriverConfig.Model != "m2" || last.Spec.DriverConfig.APIKey != testSecret {
		t.Fatalf("expected re-provision with new full spec, got %+v", last)
	}

	// A new key replaces the old one.
	if _, err := svc.UpdateAgentDriver(ctx, owner, agent.ID, domain.DriverBuiltin,
		domain.DriverConfig{BaseURL: "https://b.example/v1", Model: "m2", APIKey: "sk-new"}); err != nil {
		t.Fatalf("update key: %v", err)
	}
	if _, cfg := storedDriverConfig(t, svc, agent.ID); cfg.APIKey != "sk-new" {
		t.Fatalf("expected new key stored")
	}

	// Switching kind drops builtin fields entirely.
	updated, err = svc.UpdateAgentDriver(ctx, owner, agent.ID, domain.DriverACP, domain.DriverConfig{Provider: "pi"})
	if err != nil {
		t.Fatalf("switch to acp: %v", err)
	}
	if kind, cfg := storedDriverConfig(t, svc, agent.ID); kind != "acp" || cfg.APIKey != "" || cfg.Provider != "pi" {
		t.Fatalf("switch kind stored %s %+v", kind, cfg)
	}
	if updated.Agent.DriverKind != domain.DriverACP || updated.Agent.DriverConfig.Provider != "pi" {
		t.Fatalf("unexpected acp view %+v", updated.Agent)
	}

	if _, err := svc.UpdateAgentDriver(ctx, owner, agent.ID, domain.DriverACP, domain.DriverConfig{Provider: "nope"}); err == nil {
		t.Fatalf("expected validation error")
	}

	// UpdateAgentExtensions updates only skills & MCP without touching provider/model settings.
	updated, err = svc.UpdateAgentExtensions(ctx, owner, agent.ID,
		[]domain.MCPServerConfig{{Name: "vireo", HostSource: "claude", Transport: "stdio"}},
		[]string{"/tmp/skills/refactor-go"},
	)
	if err != nil {
		t.Fatalf("update extensions: %v", err)
	}
	if len(updated.Agent.DriverConfig.MCPServers) != 1 || updated.Agent.DriverConfig.MCPServers[0].HostSource != "claude" {
		t.Fatalf("expected host_source MCP stored, got %+v", updated.Agent.DriverConfig.MCPServers)
	}
	if len(updated.Agent.DriverConfig.SkillDirs) != 1 || updated.Agent.DriverConfig.SkillDirs[0] != "/tmp/skills/refactor-go" {
		t.Fatalf("expected skill dir stored, got %+v", updated.Agent.DriverConfig.SkillDirs)
	}

	// Subsequent driver-only update (nil MCPServers/SkillDirs) preserves existing Skills & MCP.
	updated, err = svc.UpdateAgentDriver(ctx, owner, agent.ID, domain.DriverACP, domain.DriverConfig{Provider: "codex", CodexModel: "gpt-5"})
	if err != nil {
		t.Fatalf("update driver preserving extensions: %v", err)
	}
	if updated.Agent.DriverConfig.Provider != "codex" || updated.Agent.DriverConfig.CodexModel != "gpt-5" {
		t.Fatalf("expected updated driver, got %+v", updated.Agent.DriverConfig)
	}
	if len(updated.Agent.DriverConfig.MCPServers) != 1 || len(updated.Agent.DriverConfig.SkillDirs) != 1 {
		t.Fatalf("driver update must preserve existing extensions, got mcp=%+v skills=%+v", updated.Agent.DriverConfig.MCPServers, updated.Agent.DriverConfig.SkillDirs)
	}
}

func TestUpdateAgentDriverRequiresPermission(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	_, err = svc.UpdateAgentDriver(ctx, lin, lin.ID, domain.DriverACP, domain.DriverConfig{Provider: "pi"})
	var de *domain.Error
	if !errors.As(err, &de) || de.Code != domain.CodePermissionDenied {
		t.Fatalf("want permission_denied, got %v", err)
	}
}

func TestAgentRuntimePausedKeepsResumeAt(t *testing.T) {
	svc, _, space, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	resumeAt := time.Date(2026, 12, 21, 7, 52, 36, 0, time.UTC)
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimePaused, "", domain.AgentErrModelUnreachable, "Individual quota reached. Resets in 2h.", nil, "", resumeAt); err != nil {
		t.Fatalf("report paused: %v", err)
	}
	m, err := svc.GetMember(ctx, space.ID, lin.ID)
	if err != nil {
		t.Fatalf("get member: %v", err)
	}
	if m.Agent.RuntimeState != domain.RuntimePaused || m.Agent.ResumeAt == nil || !m.Agent.ResumeAt.Equal(resumeAt) {
		t.Fatalf("unexpected paused agent %+v", m.Agent)
	}
	if m.Agent.LastErrorDetail == "" {
		t.Fatalf("paused state should keep the provider message for the detail pane")
	}
	// Leaving the paused state clears the resume time.
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeIdle, "", "", "", nil, "", resumeAt); err != nil {
		t.Fatalf("report idle: %v", err)
	}
	m, _ = svc.GetMember(ctx, space.ID, lin.ID)
	if m.Agent.ResumeAt != nil || m.Agent.LastErrorDetail != "" {
		t.Fatalf("expected cleared pause, got %+v", m.Agent)
	}
}

func TestAgentRuntimeErrorDetailBoundedAndCleared(t *testing.T) {
	svc, _, space, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeError, "", domain.AgentErrModelAuthFailed, strings.Repeat("x", 1000), nil, "", time.Time{}); err != nil {
		t.Fatalf("report error: %v", err)
	}
	m, err := svc.GetMember(ctx, space.ID, lin.ID)
	if err != nil {
		t.Fatalf("get member: %v", err)
	}
	if m.Agent.LastErrorCode != domain.AgentErrModelAuthFailed || len([]rune(m.Agent.LastErrorDetail)) != domain.MaxAgentErrorDetail {
		t.Fatalf("unexpected error fields %q len=%d", m.Agent.LastErrorCode, len(m.Agent.LastErrorDetail))
	}
	// Non-error states clear code and detail even if a stale code is sent.
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeIdle, "", "stale", "stale", nil, "", time.Time{}); err != nil {
		t.Fatalf("report idle: %v", err)
	}
	m, _ = svc.GetMember(ctx, space.ID, lin.ID)
	if m.Agent.LastErrorCode != "" || m.Agent.LastErrorDetail != "" {
		t.Fatalf("expected cleared error, got %+v", m.Agent)
	}
}

func TestComputerHelloStoresACPProviders(t *testing.T) {
	svc, _, space, _, comp := setupTestService(t)
	ctx := context.Background()
	if _, err := svc.SetComputerStatus(ctx, comp.ID, "online", &ComputerHello{
		DaemonVersion: "2.1.0", ACPProviders: []string{"claude", "bogus", "pi"},
	}); err != nil {
		t.Fatalf("hello: %v", err)
	}
	// Heartbeats must not erase capabilities.
	if _, err := svc.SetComputerStatus(ctx, comp.ID, "online", nil); err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	comps, err := svc.ListComputers(ctx, space.ID)
	if err != nil || len(comps) != 1 {
		t.Fatalf("list computers: %v", err)
	}
	if got := strings.Join(comps[0].ACPProviders, ","); got != "pi,claude" || comps[0].DaemonVersion != "2.1.0" {
		t.Fatalf("acp_providers=%q version=%q", got, comps[0].DaemonVersion)
	}
}

func TestAgentActivityIsEphemeralAndOnlyWhileWorking(t *testing.T) {
	svc, _, space, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeWorking, "", "", "", &domain.AgentActivity{Tool: "execute", StalledSeconds: 700}, "gpt-5.6-sol", time.Time{}); err != nil {
		t.Fatal(err)
	}
	m, _ := svc.GetMember(ctx, space.ID, lin.ID)
	if a := m.Agent.Activity; a == nil || a.Tool != "execute" || a.StalledSeconds != 700 {
		t.Fatalf("working agent must expose activity: %+v", a)
	}
	if m.Agent.RuntimeModel != "gpt-5.6-sol" {
		t.Fatalf("expected runtime_model gpt-5.6-sol, got %q", m.Agent.RuntimeModel)
	}
	// Subsequent empty runtime_model must preserve the last observed runtime_model.
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeIdle, "", "", "", &domain.AgentActivity{Tool: "execute"}, "", time.Time{}); err != nil {
		t.Fatal(err)
	}
	m, _ = svc.GetMember(ctx, space.ID, lin.ID)
	if m.Agent.Activity != nil {
		t.Fatalf("idle agent must not expose activity: %+v", m.Agent.Activity)
	}
	if m.Agent.RuntimeModel != "gpt-5.6-sol" {
		t.Fatalf("expected runtime_model preserved across idle transition, got %q", m.Agent.RuntimeModel)
	}
}

func TestControlAgentAcceptsStopTurnAndEnforcesAccess(t *testing.T) {
	svc, spy, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"stop_turn", "restart", "reset_session"} {
		if err := svc.ControlAgent(ctx, owner, lin.ID, action); err != nil {
			t.Fatalf("ControlAgent(%q): %v", action, err)
		}
		last := spy.controls[len(spy.controls)-1]
		if last.AgentMemberID != lin.ID || last.Action != action {
			t.Fatalf("unexpected control frame: %+v", last)
		}
	}
	var de *domain.Error
	if err := svc.ControlAgent(ctx, owner, lin.ID, "unknown"); !errors.As(err, &de) || de.Code != domain.CodeInvalidArgument {
		t.Fatalf("want invalid_argument, got %v", err)
	}
	if err := svc.ControlAgent(ctx, lin, lin.ID, "stop_turn"); !errors.As(err, &de) || de.Code != domain.CodePermissionDenied {
		t.Fatalf("want permission_denied, got %v", err)
	}
}

func TestAgentActivityPersistsFinalizesAndClears(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()
	lin, err := svc.CreateAgent(ctx, owner, CreateAgentInput{
		DisplayName: "Lin", ComputerID: comp.ID, DriverKind: domain.DriverBuiltin, DriverConfig: testBuiltinConfig,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Step 1 starts running, then finishes while step 2 starts running.
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeWorking, "conv-1", "", "", &domain.AgentActivity{
		Tool: "read_file",
		Steps: []domain.AgentActivityStep{
			{ID: "s1", Tool: "read_file", Input: "main.go", Status: "running", StartedAt: "2026-12-14T10:00:00Z"},
		},
	}, "", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeWorking, "conv-1", "", "", &domain.AgentActivity{
		Tool: "run_command",
		Steps: []domain.AgentActivityStep{
			{ID: "s1", Tool: "read_file", Input: "main.go", Output: "ok", Status: "done", StartedAt: "2026-12-14T10:00:00Z", DurationMs: 42},
			{ID: "s2", Tool: "run_command", Input: "go test ./...", Status: "running", StartedAt: "2026-12-14T10:00:05Z"},
		},
	}, "", time.Time{}); err != nil {
		t.Fatal(err)
	}
	// Transition to idle must finalize leftover running steps to done.
	if err := svc.UpdateAgentRuntimeState(ctx, comp.ID, lin.ID, domain.RuntimeIdle, "", "", "", nil, "", time.Time{}); err != nil {
		t.Fatal(err)
	}

	hist, err := svc.ListAgentActivity(ctx, owner, lin.ID, 50)
	if err != nil {
		t.Fatalf("ListAgentActivity: %v", err)
	}
	if len(hist.Steps) != 2 {
		t.Fatalf("expected 2 persisted steps, got %d: %+v", len(hist.Steps), hist.Steps)
	}
	if hist.Steps[0].ID != "s1" || hist.Steps[0].Output != "ok" || hist.Steps[0].DurationMs != 42 {
		t.Fatalf("expected s1 first and updated in place, got %+v", hist.Steps[0])
	}
	if hist.Steps[1].ID != "s2" || hist.Steps[1].Status != "done" {
		t.Fatalf("expected newest step s2 finalized to done, got %+v", hist.Steps[1])
	}
	if hist.FocusConversationID != "conv-1" {
		t.Fatalf("expected focus_conversation_id conv-1, got %q", hist.FocusConversationID)
	}

	// Clear deletes all persisted history for the agent.
	if err := svc.ClearAgentActivity(ctx, owner, lin.ID); err != nil {
		t.Fatalf("ClearAgentActivity: %v", err)
	}
	hist, err = svc.ListAgentActivity(ctx, owner, lin.ID, 50)
	if err != nil {
		t.Fatalf("ListAgentActivity after clear: %v", err)
	}
	if len(hist.Steps) != 0 {
		t.Fatalf("expected 0 steps after clear, got %d", len(hist.Steps))
	}
}
