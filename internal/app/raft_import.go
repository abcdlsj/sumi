package app

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"path"
	"regexp"
	"sort"
	"strings"

	"github.com/abcdlsj/sumi/internal/domain"
)

const raftExportJSONMaxBytes = 16 * 1024 * 1024

// RaftImportChannelCandidate describes a channel discovered in a Raft export archive.
type RaftImportChannelCandidate struct {
	SourceID      string `json:"source_id,omitempty"`
	SourceName    string `json:"source_name"`
	Slug          string `json:"slug"`
	Kind          string `json:"kind"`
	AlreadyExists bool   `json:"already_exists"`
}

// RaftImportAgentCandidate describes an agent discovered from a Raft export archive and/or local ~/.raft directory.
type RaftImportAgentCandidate struct {
	SourceID           string `json:"source_id,omitempty"`
	SourceDir          string `json:"source_dir,omitempty"`
	DisplayName        string `json:"display_name"`
	RoleText           string `json:"role_text,omitempty"`
	HasLocalFiles      bool   `json:"has_local_files"`
	HasMemoryMD        bool   `json:"has_memory_md"`
	MemoryBytes        int64  `json:"memory_bytes"`
	NotesCount         int    `json:"notes_count"`
	WorkspaceFileCount int    `json:"workspace_file_count"`
	AlreadyExists      bool   `json:"already_exists"`
}

type RaftImportPreviewInput struct {
	ComputerID string
	RaftHome   string
	ZipReader  io.ReaderAt
	ZipSize    int64
}

type RaftImportPreviewResult struct {
	RaftHome         string                       `json:"raft_home,omitempty"`
	LocalScanWarning string                       `json:"local_scan_warning,omitempty"`
	Channels         []RaftImportChannelCandidate `json:"channels"`
	Agents           []RaftImportAgentCandidate   `json:"agents"`
}

type RaftImportChannelSpec struct {
	Slug  string `json:"slug"`
	Kind  string `json:"kind,omitempty"`
	Topic string `json:"topic,omitempty"`
}

type RaftImportAgentSpec struct {
	SourceDir    string              `json:"source_dir,omitempty"`
	DisplayName  string              `json:"display_name"`
	RoleText     string              `json:"role_text,omitempty"`
	DriverKind   domain.DriverKind   `json:"driver_kind"`
	DriverConfig domain.DriverConfig `json:"driver_config"`
	MigrateFiles bool                `json:"migrate_files"`
}

type RaftImportExecuteInput struct {
	ComputerID string                  `json:"computer_id,omitempty"`
	RaftHome   string                  `json:"raft_home,omitempty"`
	Channels   []RaftImportChannelSpec `json:"channels"`
	Agents     []RaftImportAgentSpec   `json:"agents"`
}

type RaftImportItemOutcome struct {
	Kind                 string `json:"kind"` // "channel" | "agent"
	Name                 string `json:"name"`
	Status               string `json:"status"` // "created" | "skipped" | "failed"
	ID                   string `json:"id,omitempty"`
	MemoryCopied         bool   `json:"memory_copied,omitempty"`
	NotesCopied          int    `json:"notes_copied,omitempty"`
	WorkspaceFilesCopied int    `json:"workspace_files_copied,omitempty"`
	Error                string `json:"error,omitempty"`
}

type RaftImportExecuteResult struct {
	ChannelsCreated int                     `json:"channels_created"`
	ChannelsSkipped int                     `json:"channels_skipped"`
	ChannelsFailed  int                     `json:"channels_failed"`
	AgentsCreated   int                     `json:"agents_created"`
	AgentsSkipped   int                     `json:"agents_skipped"`
	AgentsFailed    int                     `json:"agents_failed"`
	Items           []RaftImportItemOutcome `json:"items"`
}

type raftExportChannelEntry struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Name string `json:"name"`
}

type raftExportUserEntry struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
	Name        string `json:"name"`
	Type        string `json:"type"`
}

type raftExportSummary struct {
	Channels []raftExportChannelEntry
	Agents   []raftExportUserEntry
}

var raftSlugUnsafeRe = regexp.MustCompile(`[^a-z0-9_-]+`)
var raftSlugDupDashRe = regexp.MustCompile(`-{2,}`)

// NormalizeRaftChannelSlug converts a Raft channel name into a valid Sumi channel slug.
func NormalizeRaftChannelSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "#")))
	s = strings.ReplaceAll(s, " ", "-")
	s = raftSlugUnsafeRe.ReplaceAllString(s, "-")
	s = raftSlugDupDashRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-_")
	if len(s) > 48 {
		s = strings.TrimRight(s[:48], "-_")
	}
	return s
}

func parseRaftExportZip(r io.ReaderAt, size int64) (*raftExportSummary, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInvalidArgument, "invalid Raft export zip", err)
	}
	out := &raftExportSummary{}
	seenChannels := map[string]bool{}
	seenAgents := map[string]bool{}

	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		base := path.Base(strings.TrimPrefix(path.Clean("/"+f.Name), "/"))
		if base != "channels.json" && base != "users.json" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, domain.WrapError(domain.CodeInvalidArgument, "read zip entry "+f.Name, err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(rc, raftExportJSONMaxBytes))
		_ = rc.Close()
		if readErr != nil {
			return nil, domain.WrapError(domain.CodeInvalidArgument, "read zip entry "+f.Name, readErr)
		}
		switch base {
		case "channels.json":
			var entries []raftExportChannelEntry
			if err := json.Unmarshal(raw, &entries); err != nil {
				return nil, domain.WrapError(domain.CodeInvalidArgument, "parse channels.json", err)
			}
			for _, ch := range entries {
				if strings.ToLower(strings.TrimSpace(ch.Type)) != "channel" {
					continue
				}
				slug := NormalizeRaftChannelSlug(ch.Name)
				if slug == "" || seenChannels[slug] {
					continue
				}
				seenChannels[slug] = true
				out.Channels = append(out.Channels, ch)
			}
		case "users.json":
			var entries []raftExportUserEntry
			if err := json.Unmarshal(raw, &entries); err != nil {
				return nil, domain.WrapError(domain.CodeInvalidArgument, "parse users.json", err)
			}
			for _, u := range entries {
				if strings.ToLower(strings.TrimSpace(u.Type)) != "agent" {
					continue
				}
				key := strings.TrimSpace(u.ID)
				if key == "" {
					key = strings.ToLower(strings.TrimSpace(firstNonEmpty(u.DisplayName, u.Name)))
				}
				if key == "" || seenAgents[key] {
					continue
				}
				seenAgents[key] = true
				out.Agents = append(out.Agents, u)
			}
		}
	}
	return out, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func (s *Service) requireRaftImportPermission(ctx context.Context, actor domain.Member) error {
	if actor.RetiredAt != nil || actor.Kind != domain.MemberKindHuman {
		return domain.NewError(domain.CodePermissionDenied, "only active human members can import from Raft")
	}
	canCh, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermChannelCreate)
	if err != nil {
		return err
	}
	canAg, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermAgentCreate)
	if err != nil {
		return err
	}
	if !canCh && !canAg {
		return domain.NewError(domain.CodePermissionDenied, "admin or owner permission is required to import from Raft")
	}
	return nil
}

func (s *Service) PreviewRaftImport(ctx context.Context, actor domain.Member, in RaftImportPreviewInput) (*RaftImportPreviewResult, error) {
	if err := s.requireRaftImportPermission(ctx, actor); err != nil {
		return nil, err
	}

	var exportData *raftExportSummary
	if in.ZipReader != nil && in.ZipSize > 0 {
		parsed, err := parseRaftExportZip(in.ZipReader, in.ZipSize)
		if err != nil {
			return nil, err
		}
		exportData = parsed
	}

	var localDisc *domain.RaftDiscoverResult
	var localWarn string
	computerID := strings.TrimSpace(in.ComputerID)
	if computerID != "" {
		if _, err := s.requireOwnedComputer(ctx, actor, computerID); err != nil {
			return nil, err
		}
		if s.workspace == nil {
			localWarn = "Computer workspace RPC is unavailable."
		} else {
			res, err := s.workspace.DiscoverRaft(ctx, computerID, strings.TrimSpace(in.RaftHome))
			if err != nil {
				localWarn = err.Error()
			} else {
				localDisc = res
			}
		}
	}

	existingSlugs, existingAgentNames, err := s.existingSpaceChannelAndAgentNames(ctx, actor.SpaceID)
	if err != nil {
		return nil, err
	}

	out := &RaftImportPreviewResult{
		LocalScanWarning: localWarn,
		Channels:         []RaftImportChannelCandidate{},
		Agents:           []RaftImportAgentCandidate{},
	}
	if localDisc != nil {
		out.RaftHome = localDisc.RaftHome
	}

	if exportData != nil {
		for _, ch := range exportData.Channels {
			slug := NormalizeRaftChannelSlug(ch.Name)
			if slug == "" {
				continue
			}
			out.Channels = append(out.Channels, RaftImportChannelCandidate{
				SourceID:      ch.ID,
				SourceName:    ch.Name,
				Slug:          slug,
				Kind:          string(domain.ConversationPublic),
				AlreadyExists: existingSlugs[slug],
			})
		}
		sort.Slice(out.Channels, func(i, j int) bool {
			return out.Channels[i].Slug < out.Channels[j].Slug
		})
	}

	// Merge export agents (exact displayName by UUID) with local ~/.raft/agents/<uuid> directories.
	byID := map[string]*RaftImportAgentCandidate{}
	order := []string{}
	addCandidate := func(key string, c *RaftImportAgentCandidate) {
		byID[key] = c
		order = append(order, key)
	}

	if exportData != nil {
		for _, u := range exportData.Agents {
			name := firstNonEmpty(u.DisplayName, u.Name)
			if name == "" {
				continue
			}
			key := strings.TrimSpace(u.ID)
			if key == "" {
				key = "export:" + strings.ToLower(name)
			}
			addCandidate(key, &RaftImportAgentCandidate{
				SourceID:      u.ID,
				DisplayName:   name,
				AlreadyExists: existingAgentNames[strings.ToLower(name)],
			})
		}
	}

	if localDisc != nil {
		for _, loc := range localDisc.Agents {
			if existing, ok := byID[loc.SourceDir]; ok {
				existing.SourceDir = loc.SourceDir
				existing.HasLocalFiles = true
				existing.HasMemoryMD = loc.HasMemoryMD
				existing.MemoryBytes = loc.MemoryBytes
				existing.NotesCount = loc.NotesCount
				existing.WorkspaceFileCount = loc.WorkspaceFileCount
				if existing.RoleText == "" {
					existing.RoleText = loc.InferredRole
				}
				continue
			}
			name := loc.InferredName
			if name == "" {
				short := loc.SourceDir
				if len(short) > 8 {
					short = short[:8]
				}
				name = "raft-" + short
			}
			addCandidate(loc.SourceDir, &RaftImportAgentCandidate{
				SourceID:           loc.SourceDir,
				SourceDir:          loc.SourceDir,
				DisplayName:        name,
				RoleText:           loc.InferredRole,
				HasLocalFiles:      true,
				HasMemoryMD:        loc.HasMemoryMD,
				MemoryBytes:        loc.MemoryBytes,
				NotesCount:         loc.NotesCount,
				WorkspaceFileCount: loc.WorkspaceFileCount,
				AlreadyExists:      existingAgentNames[strings.ToLower(name)],
			})
		}
	}

	for _, key := range order {
		out.Agents = append(out.Agents, *byID[key])
	}
	return out, nil
}

func (s *Service) ExecuteRaftImport(ctx context.Context, actor domain.Member, in RaftImportExecuteInput) (*RaftImportExecuteResult, error) {
	if err := s.requireRaftImportPermission(ctx, actor); err != nil {
		return nil, err
	}
	if len(in.Channels) == 0 && len(in.Agents) == 0 {
		return nil, domain.NewError(domain.CodeInvalidArgument, "select at least one channel or agent to import")
	}

	computerID := strings.TrimSpace(in.ComputerID)
	if len(in.Agents) > 0 {
		if computerID == "" {
			return nil, domain.NewError(domain.CodeInvalidArgument, "computer_id is required when importing agents")
		}
		if _, err := s.requireOwnedComputer(ctx, actor, computerID); err != nil {
			return nil, err
		}
	}

	res := &RaftImportExecuteResult{
		Items: make([]RaftImportItemOutcome, 0, len(in.Channels)+len(in.Agents)),
	}

	for _, ch := range in.Channels {
		slug := NormalizeRaftChannelSlug(ch.Slug)
		if slug == "" {
			res.ChannelsFailed++
			res.Items = append(res.Items, RaftImportItemOutcome{
				Kind:   "channel",
				Name:   ch.Slug,
				Status: "failed",
				Error:  "invalid channel slug",
			})
			continue
		}
		kind := domain.ConversationKind(strings.TrimSpace(ch.Kind))
		if kind == "" {
			kind = domain.ConversationPublic
		}
		created, err := s.CreateChannel(ctx, actor, CreateChannelInput{
			Slug:  slug,
			Kind:  kind,
			Topic: ch.Topic,
		})
		if err != nil {
			var de *domain.Error
			if errors.As(err, &de) && de.Code == domain.CodeConflict {
				res.ChannelsSkipped++
				res.Items = append(res.Items, RaftImportItemOutcome{
					Kind:   "channel",
					Name:   "#" + slug,
					Status: "skipped",
					Error:  "already exists",
				})
				continue
			}
			res.ChannelsFailed++
			res.Items = append(res.Items, RaftImportItemOutcome{
				Kind:   "channel",
				Name:   "#" + slug,
				Status: "failed",
				Error:  err.Error(),
			})
			continue
		}
		res.ChannelsCreated++
		res.Items = append(res.Items, RaftImportItemOutcome{
			Kind:   "channel",
			Name:   "#" + created.Slug,
			Status: "created",
			ID:     created.ID,
		})
	}

	for _, ag := range in.Agents {
		name := strings.TrimSpace(ag.DisplayName)
		if name == "" {
			res.AgentsFailed++
			res.Items = append(res.Items, RaftImportItemOutcome{
				Kind:   "agent",
				Name:   ag.SourceDir,
				Status: "failed",
				Error:  "display name is required",
			})
			continue
		}
		driverKind := ag.DriverKind
		if driverKind == "" {
			driverKind = domain.DriverACP
		}
		created, err := s.CreateAgent(ctx, actor, CreateAgentInput{
			DisplayName:  name,
			RoleText:     strings.TrimSpace(ag.RoleText),
			ComputerID:   computerID,
			DriverKind:   driverKind,
			DriverConfig: ag.DriverConfig,
		})
		if err != nil {
			var de *domain.Error
			if errors.As(err, &de) && de.Code == domain.CodeConflict {
				res.AgentsSkipped++
				res.Items = append(res.Items, RaftImportItemOutcome{
					Kind:   "agent",
					Name:   name,
					Status: "skipped",
					Error:  "already exists",
				})
				continue
			}
			res.AgentsFailed++
			res.Items = append(res.Items, RaftImportItemOutcome{
				Kind:   "agent",
				Name:   name,
				Status: "failed",
				Error:  err.Error(),
			})
			continue
		}
		outcome := RaftImportItemOutcome{
			Kind:   "agent",
			Name:   created.DisplayName,
			Status: "created",
			ID:     created.ID,
		}
		if ag.MigrateFiles && strings.TrimSpace(ag.SourceDir) != "" && s.workspace != nil {
			mig, migErr := s.workspace.MigrateRaftAgent(ctx, computerID, strings.TrimSpace(in.RaftHome), strings.TrimSpace(ag.SourceDir), created.ID)
			if migErr != nil {
				outcome.Error = "agent created, but local memory/workspace copy failed: " + migErr.Error()
			} else if mig != nil {
				outcome.MemoryCopied = mig.MemoryCopied
				outcome.NotesCopied = mig.NotesCopied
				outcome.WorkspaceFilesCopied = mig.WorkspaceFilesCopied
			}
		}
		res.AgentsCreated++
		res.Items = append(res.Items, outcome)
	}

	return res, nil
}

func (s *Service) requireOwnedComputer(ctx context.Context, actor domain.Member, computerID string) (string, error) {
	comps, err := s.ListComputers(ctx, actor.SpaceID)
	if err != nil {
		return "", err
	}
	for _, c := range comps {
		if c.ID == computerID {
			return computerID, nil
		}
	}
	return "", domain.NewError(domain.CodeNotFound, "computer not found in space")
}

func (s *Service) existingSpaceChannelAndAgentNames(ctx context.Context, spaceID string) (map[string]bool, map[string]bool, error) {
	slugs := map[string]bool{}
	chRows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT COALESCE(slug, '') FROM conversations WHERE space_id = ? AND kind IN ('public', 'private')`,
		spaceID,
	)
	if err != nil {
		return nil, nil, domain.WrapError(domain.CodeInternal, "list space channels", err)
	}
	defer chRows.Close()
	for chRows.Next() {
		var slug string
		if err := chRows.Scan(&slug); err != nil {
			return nil, nil, domain.WrapError(domain.CodeInternal, "scan channel slug", err)
		}
		if slug != "" {
			slugs[strings.ToLower(slug)] = true
		}
	}

	agentNames := map[string]bool{}
	mRows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT display_name FROM members WHERE space_id = ? AND kind = 'agent' AND retired_at IS NULL`,
		spaceID,
	)
	if err != nil {
		return nil, nil, domain.WrapError(domain.CodeInternal, "list space agents", err)
	}
	defer mRows.Close()
	for mRows.Next() {
		var name string
		if err := mRows.Scan(&name); err != nil {
			return nil, nil, domain.WrapError(domain.CodeInternal, "scan agent name", err)
		}
		agentNames[strings.ToLower(strings.TrimSpace(name))] = true
	}

	return slugs, agentNames, nil
}
