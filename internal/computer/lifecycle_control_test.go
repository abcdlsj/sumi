package computer

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/driver"
	"github.com/abcdlsj/sumi/internal/protocol"
)

type lifecycleStubDriver struct {
	resetCnt atomic.Int32
	closeCnt atomic.Int32
}

func (d *lifecycleStubDriver) RunTurn(ctx context.Context, _ driver.TurnInput) (driver.TurnResult, error) {
	return driver.TurnResult{}, nil
}

func (d *lifecycleStubDriver) ResetSession() error {
	d.resetCnt.Add(1)
	return nil
}

func (d *lifecycleStubDriver) Close() error {
	d.closeCnt.Add(1)
	return nil
}

func TestDaemonRetireAndResetMemoryControl(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	drv := &lifecycleStubDriver{}
	d := NewDaemon(Config{
		ServerURL:     "http://127.0.0.1:0",
		ComputerToken: "tok",
		DataDir:       dataDir,
		DriverFactory: func(protocol.AssignedAgentSpec, string) (driver.SessionDriver, error) {
			return drv, nil
		},
	}, nil)

	spec := protocol.AssignedAgentSpec{
		MemberID:    "agent-life-1",
		SpaceID:     "space-1",
		DisplayName: "F",
		RoleText:    "Coordinator",
		DriverKind:  domain.DriverBuiltin,
	}
	ag := d.provisionAgent(spec)

	// Populate memory, notes, and workspace to verify reset_memory clears memory while preserving workspace.
	notesDir := filepath.Join(ag.memoryDir, "notes")
	if err := os.MkdirAll(notesDir, 0o700); err != nil {
		t.Fatalf("mkdir notes: %v", err)
	}
	noteFile := filepath.Join(notesDir, "old.md")
	if err := os.WriteFile(noteFile, []byte("stale note"), 0o600); err != nil {
		t.Fatalf("write note: %v", err)
	}
	memFile := filepath.Join(ag.memoryDir, "MEMORY.md")
	if err := os.WriteFile(memFile, []byte("custom accumulated memory"), 0o600); err != nil {
		t.Fatalf("write memory: %v", err)
	}
	wsFile := filepath.Join(ag.workDir, "keep.txt")
	if err := os.WriteFile(wsFile, []byte("workspace artifact"), 0o600); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}

	d.handleControl(ctx, protocol.AgentControlFrame{
		AgentMemberID: spec.MemberID,
		Action:        "reset_memory",
	})

	if drv.resetCnt.Load() != 1 {
		t.Fatalf("expected ResetSession to be called once, got %d", drv.resetCnt.Load())
	}
	if _, err := os.Stat(noteFile); !os.IsNotExist(err) {
		t.Fatalf("expected notes/old.md to be removed, err=%v", err)
	}
	rawMem, err := os.ReadFile(memFile)
	if err != nil {
		t.Fatalf("read reset MEMORY.md: %v", err)
	}
	if string(rawMem) != memoryTemplate {
		t.Fatalf("expected MEMORY.md to match blank template, got %q", string(rawMem))
	}
	if rawWS, err := os.ReadFile(wsFile); err != nil || string(rawWS) != "workspace artifact" {
		t.Fatalf("expected workspace/keep.txt preserved, got %q err=%v", string(rawWS), err)
	}

	// Retire closes the driver and removes the agent & token from daemon maps.
	d.handleControl(ctx, protocol.AgentControlFrame{
		AgentMemberID: spec.MemberID,
		Action:        "retire",
	})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && drv.closeCnt.Load() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if drv.closeCnt.Load() != 1 {
		t.Fatalf("expected Close() to be called once on retire, got %d", drv.closeCnt.Load())
	}
	d.mu.RLock()
	_, exists := d.agents[spec.MemberID]
	_, tokExists := d.tokenToAgent[ag.driverToken]
	d.mu.RUnlock()
	if exists || tokExists {
		t.Fatalf("expected retired agent and driver token unregistered, exists=%v tokExists=%v", exists, tokExists)
	}
}
