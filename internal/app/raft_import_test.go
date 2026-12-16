package app

import (
	"archive/zip"
	"bytes"
	"context"
	"testing"

	"github.com/abcdlsj/sumi/internal/domain"
)

type stubRaftWorkspaceClient struct {
	discoverRes *domain.RaftDiscoverResult
	migrated    []struct {
		computerID, raftHome, sourceDir, targetAgentID string
	}
}

func (s *stubRaftWorkspaceClient) ListWorkspace(context.Context, string, string, domain.WorkspaceScope, string, bool) (*domain.WorkspaceListing, error) {
	return nil, nil
}
func (s *stubRaftWorkspaceClient) ReadWorkspaceFile(context.Context, string, string, domain.WorkspaceScope, string) (*domain.WorkspaceFileContent, error) {
	return nil, nil
}
func (s *stubRaftWorkspaceClient) ResolveWorkspaceFiles(context.Context, string, string, []string, []string, bool) ([]domain.ResolvedAgentFile, error) {
	return nil, nil
}
func (s *stubRaftWorkspaceClient) DiscoverExtensions(context.Context, string) (*domain.HostExtensionsCatalog, error) {
	return nil, nil
}
func (s *stubRaftWorkspaceClient) DiscoverRaft(context.Context, string, string) (*domain.RaftDiscoverResult, error) {
	return s.discoverRes, nil
}
func (s *stubRaftWorkspaceClient) MigrateRaftAgent(_ context.Context, computerID, raftHome, sourceDir, targetAgentID string) (*domain.RaftMigrateAgentResult, error) {
	s.migrated = append(s.migrated, struct {
		computerID, raftHome, sourceDir, targetAgentID string
	}{computerID, raftHome, sourceDir, targetAgentID})
	return &domain.RaftMigrateAgentResult{MemoryCopied: true, NotesCopied: 2, WorkspaceFilesCopied: 3}, nil
}

func buildTestRaftZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestRaftImportPreviewAndExecute(t *testing.T) {
	svc, _, _, owner, comp := setupTestService(t)
	ctx := context.Background()

	ws := &stubRaftWorkspaceClient{
		discoverRes: &domain.RaftDiscoverResult{
			RaftHome: "/Users/test/.raft",
			Agents: []domain.RaftDiscoveredAgent{
				{
					SourceDir:          "agent-uuid-1",
					InferredName:       "FallbackName",
					InferredRole:       "Builds things",
					HasMemoryMD:        true,
					MemoryBytes:        1024,
					NotesCount:         2,
					WorkspaceFileCount: 3,
				},
				{
					SourceDir:    "agent-uuid-local-only",
					InferredName: "LocalBot",
					HasMemoryMD:  true,
					MemoryBytes:  512,
				},
			},
		},
	}
	svc.SetWorkspaceClient(ws)

	zipBytes := buildTestRaftZip(t, map[string]string{
		"channels.json": `[
			{"id":"c1","type":"channel","name":"general"},
			{"id":"c2","type":"channel","name":"Engineering Ops"},
			{"id":"c3","type":"thread","name":"thread"}
		]`,
		"users.json": `[
			{"id":"u1","displayName":"Alice","type":"person"},
			{"id":"agent-uuid-1","displayName":"Craft","type":"agent"}
		]`,
	})

	prev, err := svc.PreviewRaftImport(ctx, owner, RaftImportPreviewInput{
		ComputerID: comp.ID,
		ZipReader:  bytes.NewReader(zipBytes),
		ZipSize:    int64(len(zipBytes)),
	})
	if err != nil {
		t.Fatalf("PreviewRaftImport: %v", err)
	}
	if len(prev.Channels) != 2 {
		t.Fatalf("expected 2 channels (excluding thread), got %+v", prev.Channels)
	}
	if prev.Channels[0].Slug != "engineering-ops" || prev.Channels[0].AlreadyExists {
		t.Fatalf("expected engineering-ops new, got %+v", prev.Channels[0])
	}
	if prev.Channels[1].Slug != "general" || !prev.Channels[1].AlreadyExists {
		t.Fatalf("expected general already exists, got %+v", prev.Channels[1])
	}
	if len(prev.Agents) != 2 {
		t.Fatalf("expected 2 merged agents, got %+v", prev.Agents)
	}
	if prev.Agents[0].DisplayName != "Craft" || !prev.Agents[0].HasLocalFiles || prev.Agents[0].SourceDir != "agent-uuid-1" {
		t.Fatalf("expected export name merged with local files: %+v", prev.Agents[0])
	}
	if prev.Agents[1].DisplayName != "LocalBot" || !prev.Agents[1].HasLocalFiles {
		t.Fatalf("expected local-only agent: %+v", prev.Agents[1])
	}

	execRes, err := svc.ExecuteRaftImport(ctx, owner, RaftImportExecuteInput{
		ComputerID: comp.ID,
		RaftHome:   "/Users/test/.raft",
		Channels: []RaftImportChannelSpec{
			{Slug: "engineering-ops"},
			{Slug: "general"},
		},
		Agents: []RaftImportAgentSpec{
			{
				SourceDir:    "agent-uuid-1",
				DisplayName:  "Craft",
				RoleText:     "Builds things",
				DriverKind:   domain.DriverACP,
				DriverConfig: domain.DriverConfig{Provider: "claude"},
				MigrateFiles: true,
			},
		},
	})
	if err != nil {
		t.Fatalf("ExecuteRaftImport: %v", err)
	}
	if execRes.ChannelsCreated != 1 || execRes.ChannelsSkipped != 1 || execRes.AgentsCreated != 1 {
		t.Fatalf("unexpected execute counts: %+v", execRes)
	}
	if len(ws.migrated) != 1 || ws.migrated[0].sourceDir != "agent-uuid-1" {
		t.Fatalf("expected 1 migrated agent call, got %+v", ws.migrated)
	}
}
