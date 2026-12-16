package computer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiscoverAndMigrateRaftAgentLocal(t *testing.T) {
	tmp := t.TempDir()
	raftHome := filepath.Join(tmp, "raft-home")
	agentUUID := "11111111-2222-3333-4444-555555555555"
	agentDir := filepath.Join(raftHome, "agents", agentUUID)
	if err := os.MkdirAll(filepath.Join(agentDir, "notes"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(agentDir, "scripts"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(agentDir, ".raft"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(raftHome, "agents", ".agent-state", agentUUID), 0o700); err != nil {
		t.Fatal(err)
	}

	memContent := "# MEMORY\n- **Display name**: Scout (@Scout)\n- **Role**: Research and triage engineer\nUse `raft send` to post updates.\n"
	if err := os.WriteFile(filepath.Join(agentDir, "MEMORY.md"), []byte(memContent), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "notes", "topic.md"), []byte("topic notes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "scripts", "check.sh"), []byte("#!/bin/sh\necho ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, ".raft", "standing-prompt.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}

	disc, err := discoverRaftLocal(raftHome)
	if err != nil {
		t.Fatalf("discoverRaftLocal: %v", err)
	}
	if len(disc.Agents) != 1 {
		t.Fatalf("expected 1 agent, got %d (%+v)", len(disc.Agents), disc.Agents)
	}
	ag := disc.Agents[0]
	if ag.SourceDir != agentUUID {
		t.Fatalf("expected source_dir %s, got %s", agentUUID, ag.SourceDir)
	}
	if ag.InferredName != "Scout" {
		t.Fatalf("expected inferred name Scout, got %q", ag.InferredName)
	}
	if ag.InferredRole != "Research and triage engineer" {
		t.Fatalf("expected inferred role, got %q", ag.InferredRole)
	}
	if !ag.HasMemoryMD || ag.NotesCount != 1 || ag.WorkspaceFileCount != 1 {
		t.Fatalf("unexpected counts: %+v", ag)
	}

	sumiData := filepath.Join(tmp, "sumi-data")
	targetID := "sumi-agent-1"
	mig, err := migrateRaftAgentLocal(sumiData, raftHome, agentUUID, targetID)
	if err != nil {
		t.Fatalf("migrateRaftAgentLocal: %v", err)
	}
	if !mig.MemoryCopied || mig.NotesCopied != 1 || mig.WorkspaceFilesCopied != 1 {
		t.Fatalf("unexpected migrate result: %+v", mig)
	}

	gotMem, err := os.ReadFile(filepath.Join(sumiData, "agents", targetID, "memory", "MEMORY.md"))
	if err != nil {
		t.Fatalf("read migrated MEMORY.md: %v", err)
	}
	if !strings.Contains(string(gotMem), "Migrated from Raft on ") || !strings.Contains(string(gotMem), "Use `raft send`") {
		t.Fatalf("unexpected migrated MEMORY.md content: %q", string(gotMem))
	}
	if _, err := os.Stat(filepath.Join(sumiData, "agents", targetID, "memory", "notes", "topic.md")); err != nil {
		t.Fatalf("expected migrated note: %v", err)
	}
	if _, err := os.Stat(filepath.Join(sumiData, "agents", targetID, "workspace", "scripts", "check.sh")); err != nil {
		t.Fatalf("expected migrated workspace script: %v", err)
	}
	if _, err := os.Stat(filepath.Join(sumiData, "agents", targetID, "workspace", ".raft")); !os.IsNotExist(err) {
		t.Fatalf("daemon internal .raft dir must not be copied")
	}
}
