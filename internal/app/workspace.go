package app

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/abcdlsj/sumi/internal/domain"
)

func (s *Service) resolveAgentWorkspaceTarget(ctx context.Context, actor domain.Member, agentID string) (string, error) {
	if actor.RetiredAt != nil || actor.Kind != domain.MemberKindHuman {
		return "", domain.NewError(domain.CodePermissionDenied, "only active human members can view agent workspaces")
	}
	if s.workspace == nil {
		return "", domain.NewError(domain.CodeUnavailable, "workspace viewer is unavailable")
	}
	var computerID sql.NullString
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT a.computer_id
		 FROM agents a JOIN members m ON m.id = a.member_id
		 WHERE a.member_id = ? AND m.space_id = ? AND m.retired_at IS NULL`,
		agentID, actor.SpaceID,
	).Scan(&computerID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", domain.NewError(domain.CodeNotFound, "agent not found")
	}
	if err != nil {
		return "", domain.WrapError(domain.CodeInternal, "query agent computer", err)
	}
	if !computerID.Valid || computerID.String == "" {
		return "", domain.NewError(domain.CodeUnavailable, "agent is not assigned to a computer")
	}
	return computerID.String, nil
}

func (s *Service) listAgentFiles(ctx context.Context, actor domain.Member, agentID string, scope domain.WorkspaceScope, relPath string, includeHidden bool) (*domain.WorkspaceListing, error) {
	computerID, err := s.resolveAgentWorkspaceTarget(ctx, actor, agentID)
	if err != nil {
		return nil, err
	}
	return s.workspace.ListWorkspace(ctx, computerID, agentID, scope, relPath, includeHidden)
}

func (s *Service) readAgentFile(ctx context.Context, actor domain.Member, agentID string, scope domain.WorkspaceScope, relPath string) (*domain.WorkspaceFileContent, error) {
	computerID, err := s.resolveAgentWorkspaceTarget(ctx, actor, agentID)
	if err != nil {
		return nil, err
	}
	return s.workspace.ReadWorkspaceFile(ctx, computerID, agentID, scope, relPath)
}

func (s *Service) ListAgentWorkspace(ctx context.Context, actor domain.Member, agentID, relPath string, includeHidden bool) (*domain.WorkspaceListing, error) {
	return s.listAgentFiles(ctx, actor, agentID, domain.ScopeWorkspace, relPath, includeHidden)
}

func (s *Service) ReadAgentWorkspaceFile(ctx context.Context, actor domain.Member, agentID, relPath string) (*domain.WorkspaceFileContent, error) {
	return s.readAgentFile(ctx, actor, agentID, domain.ScopeWorkspace, relPath)
}

func (s *Service) ListAgentMemory(ctx context.Context, actor domain.Member, agentID, relPath string, includeHidden bool) (*domain.WorkspaceListing, error) {
	return s.listAgentFiles(ctx, actor, agentID, domain.ScopeMemory, relPath, includeHidden)
}

func (s *Service) ReadAgentMemoryFile(ctx context.Context, actor domain.Member, agentID, relPath string) (*domain.WorkspaceFileContent, error) {
	return s.readAgentFile(ctx, actor, agentID, domain.ScopeMemory, relPath)
}

func (s *Service) ReadAgentLocalFile(ctx context.Context, actor domain.Member, agentID, localPath string) (*domain.WorkspaceFileContent, error) {
	if actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin {
		return nil, domain.NewError(domain.CodePermissionDenied, "only space owners or admins can preview local files")
	}
	return s.readAgentFile(ctx, actor, agentID, domain.ScopeLocal, localPath)
}

const (
	maxResolvePaths     = 64
	maxResolveLocalDirs = 8
	maxResolvePathLen   = 320
)

func (s *Service) ResolveAgentFiles(ctx context.Context, actor domain.Member, agentID string, paths, localDirs []string) ([]domain.ResolvedAgentFile, error) {
	computerID, err := s.resolveAgentWorkspaceTarget(ctx, actor, agentID)
	if err != nil {
		return nil, err
	}
	cleanPaths := make([]string, 0, min(len(paths), maxResolvePaths))
	seenPaths := make(map[string]struct{}, len(paths))
	for _, raw := range paths {
		p := strings.TrimSpace(raw)
		if p == "" || len(p) > maxResolvePathLen {
			continue
		}
		if _, dup := seenPaths[p]; dup {
			continue
		}
		seenPaths[p] = struct{}{}
		cleanPaths = append(cleanPaths, p)
		if len(cleanPaths) >= maxResolvePaths {
			break
		}
	}
	if len(cleanPaths) == 0 {
		return []domain.ResolvedAgentFile{}, nil
	}

	allowLocal := actor.AccessLevel == domain.AccessOwner || actor.AccessLevel == domain.AccessAdmin
	var cleanDirs []string
	if allowLocal && len(localDirs) > 0 {
		cleanDirs = make([]string, 0, min(len(localDirs), maxResolveLocalDirs))
		seenDirs := make(map[string]struct{}, len(localDirs))
		for _, raw := range localDirs {
			d := strings.TrimSpace(raw)
			if d == "" || len(d) > maxResolvePathLen {
				continue
			}
			if _, dup := seenDirs[d]; dup {
				continue
			}
			seenDirs[d] = struct{}{}
			cleanDirs = append(cleanDirs, d)
			if len(cleanDirs) >= maxResolveLocalDirs {
				break
			}
		}
	}

	return s.workspace.ResolveWorkspaceFiles(ctx, computerID, agentID, cleanPaths, cleanDirs, allowLocal)
}

// DiscoverComputerExtensions queries a connected Computer for its read-only host Skills and MCP catalog.
func (s *Service) DiscoverComputerExtensions(ctx context.Context, actor domain.Member, computerID string) (*domain.HostExtensionsCatalog, error) {
	if actor.RetiredAt != nil || actor.Kind != domain.MemberKindHuman {
		return nil, domain.NewError(domain.CodePermissionDenied, "only active human members can inspect computer extensions")
	}
	if s.workspace == nil {
		return nil, domain.NewError(domain.CodeUnavailable, "computer connection hub is unavailable")
	}
	comps, err := s.ListComputers(ctx, actor.SpaceID)
	if err != nil {
		return nil, err
	}
	found := false
	for _, c := range comps {
		if c.ID == computerID {
			found = true
			break
		}
	}
	if !found {
		return nil, domain.NewError(domain.CodeNotFound, "computer not found in space")
	}
	return s.workspace.DiscoverExtensions(ctx, computerID)
}
