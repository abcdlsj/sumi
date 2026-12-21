package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
	"github.com/abcdlsj/sumi/internal/store"
)

var defaultAgentPermissions = []domain.Permission{
	domain.PermChannelCreate,
	domain.PermChannelManageMembers,
}

type CreateAgentInput struct {
	DisplayName          string // Empty means auto-assign from the Agent name pool.
	RoleText             string
	AvatarSeed           string // Optional curated preset or custom seed; empty falls back to member.id on clients.
	ComputerID           string
	DriverKind           domain.DriverKind
	DriverConfig         domain.DriverConfig
	SourceConversationID string // Optional: emits an agent_created Action Message in this conversation.
	ActionCardMessageID  string // Optional: atomically marks this pending agent.create Action Card as executed.
}

func (s *Service) CreateAgent(ctx context.Context, actor domain.Member, in CreateAgentInput) (domain.Member, error) {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermAgentCreate)
	if err != nil {
		return domain.Member{}, err
	}
	if !ok {
		return domain.Member{}, domain.NewError(domain.CodePermissionDenied, "missing agent.create permission")
	}
	// An empty display name is auto-assigned inside the write transaction so the
	// pick sees every member of the Space.
	if in.DisplayName != "" {
		if err := domain.ValidateDisplayName(in.DisplayName); err != nil {
			return domain.Member{}, err
		}
	}
	in.AvatarSeed = strings.TrimSpace(in.AvatarSeed)
	if err := domain.ValidateAvatarSeed(in.AvatarSeed); err != nil {
		return domain.Member{}, err
	}
	cfg, err := domain.NormalizeDriverConfig(in.DriverKind, in.DriverConfig)
	if err != nil {
		return domain.Member{}, err
	}
	cfgJSON, err := json.Marshal(cfg)
	if err != nil {
		return domain.Member{}, domain.WrapError(domain.CodeInternal, "encode driver config", err)
	}

	now := time.Now().UTC()
	memberID := uuid.NewString()
	var created domain.Member
	var events []domain.SpaceEvent
	var compOnline bool

	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if in.DisplayName == "" {
			name, err := pickAgentDisplayNameTx(ctx, tx, actor.SpaceID)
			if err != nil {
				return err
			}
			in.DisplayName = name
		}
		compStatus, err := placeableComputerStatusTx(ctx, tx, actor, in.ComputerID)
		if err != nil {
			return err
		}
		compOnline = compStatus == "online"
		rtState := domain.RuntimeOffline
		if compOnline {
			rtState = domain.RuntimeIdle
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO members (id, space_id, user_id, kind, display_name, access_level, created_at)
			 VALUES (?, ?, NULL, 'agent', ?, 'member', ?)`,
			memberID, actor.SpaceID, in.DisplayName, store.FormatTime(now),
		); err != nil {
			if store.IsUniqueViolation(err) {
				return domain.NewError(domain.CodeConflict, "display_name already taken in this space")
			}
			return domain.WrapError(domain.CodeInternal, "insert agent member", err)
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO agents (member_id, space_id, computer_id, role_text, avatar_seed, driver_kind, driver_config_json, runtime_state, runtime_state_updated_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			memberID, actor.SpaceID, in.ComputerID, in.RoleText, in.AvatarSeed, string(in.DriverKind), string(cfgJSON), string(rtState), store.FormatTime(now), store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert agent", err)
		}
		for _, perm := range defaultAgentPermissions {
			if _, err := tx.ExecContext(ctx,
				`INSERT OR IGNORE INTO member_permissions (member_id, space_id, action_code, granted_by_member_id, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
				memberID, actor.SpaceID, string(perm), actor.ID, store.FormatTime(now),
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "grant default agent permission", err)
			}
		}

		// Auto-join #general if present and active so the agent is reachable in the default space channel.
		var generalID string
		if err := tx.QueryRowContext(ctx,
			`SELECT id FROM conversations WHERE space_id = ? AND kind = 'public' AND slug = 'general' AND archived_at IS NULL`,
			actor.SpaceID,
		).Scan(&generalID); err == nil {
			_, _ = tx.ExecContext(ctx,
				`INSERT OR IGNORE INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
				generalID, actor.SpaceID, memberID, store.FormatTime(now),
			)
		}

		if in.ActionCardMessageID != "" {
			cardConvID, cardEv, err := markActionCardExecutedTx(
				ctx,
				tx,
				actor,
				in.ActionCardMessageID,
				domain.ActionCardAgentCreate,
				domain.AgentCreateCardResult{AgentID: memberID, DisplayName: in.DisplayName},
				now,
			)
			if err != nil {
				return err
			}
			events = append(events, cardEv)
			// Auto-join the newly created agent to the channel hosting the proposal card.
			if cardMeta, err := canAccessConversation(ctx, tx, actor, cardConvID); err == nil {
				if boundary, err := resolveVisibilityBoundary(ctx, tx, cardMeta); err == nil &&
					(boundary.Kind == domain.ConversationPublic || boundary.Kind == domain.ConversationPrivate) {
					_, _ = tx.ExecContext(ctx,
						`INSERT OR IGNORE INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
						boundary.ID, actor.SpaceID, memberID, store.FormatTime(now),
					)
				}
			}
		} else if in.SourceConversationID != "" {
			srcMeta, err := canAccessConversation(ctx, tx, actor, in.SourceConversationID)
			if err != nil {
				return err
			}
			if err := checkNotArchived(ctx, tx, srcMeta); err != nil {
				return err
			}
			// Add the newly created agent to the source channel so the creator can immediately collaborate with it there.
			if boundary, err := resolveVisibilityBoundary(ctx, tx, srcMeta); err == nil &&
				(boundary.Kind == domain.ConversationPublic || boundary.Kind == domain.ConversationPrivate) {
				_, _ = tx.ExecContext(ctx,
					`INSERT OR IGNORE INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
					boundary.ID, actor.SpaceID, memberID, store.FormatTime(now),
				)
			}
			_, ev, err := insertActionMessageTx(ctx, tx, actor, in.SourceConversationID, domain.ActionAgentCreated, map[string]any{
				"agent_member_id": memberID,
				"display_name":    in.DisplayName,
			})
			if err != nil {
				return err
			}
			events = append(events, ev)
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "agent.created", map[string]any{
			"member_id":   memberID,
			"computer_id": in.ComputerID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		created = domain.Member{
			ID:          memberID,
			SpaceID:     actor.SpaceID,
			Kind:        domain.MemberKindAgent,
			DisplayName: in.DisplayName,
			AccessLevel: domain.AccessMember,
			Permissions: append([]domain.Permission(nil), defaultAgentPermissions...),
			CreatedAt:   now,
			Agent: &domain.AgentInfo{
				ComputerID:   in.ComputerID,
				RoleText:     in.RoleText,
				AvatarSeed:   in.AvatarSeed,
				DriverKind:   in.DriverKind,
				DriverConfig: cfg.Redact(in.DriverKind),
				RuntimeState: rtState,
			},
		}
		return nil
	})
	if err != nil {
		return domain.Member{}, err
	}

	s.dispatchPostCommit(events, nil)
	if compOnline {
		s.notifier.SendControl(in.ComputerID, protocol.AgentControlFrame{
			AgentMemberID: memberID,
			Action:        "provision",
			Spec: &protocol.AssignedAgentSpec{
				MemberID:     memberID,
				SpaceID:      actor.SpaceID,
				DisplayName:  in.DisplayName,
				RoleText:     in.RoleText,
				DriverKind:   in.DriverKind,
				DriverConfig: cfg,
			},
		})
	}
	return created, nil
}

// UpdateAgentDriver replaces an Agent's driver config; an empty api_key keeps the stored one.
// The hosting Computer receives a fresh provision so it rebuilds the driver.
func (s *Service) UpdateAgentDriver(ctx context.Context, actor domain.Member, agentMemberID string, kind domain.DriverKind, in domain.DriverConfig) (domain.Member, error) {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermAgentCreate)
	if err != nil {
		return domain.Member{}, err
	}
	if !ok {
		return domain.Member{}, domain.NewError(domain.CodePermissionDenied, "missing agent.create permission")
	}
	var spec protocol.AssignedAgentSpec
	var computerID, compStatus string
	var events []domain.SpaceEvent
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var compID, status sql.NullString
		row := tx.QueryRowContext(ctx,
			`SELECT `+agentSpecColumns+`, a.computer_id, c.connection_status
			 FROM agents a JOIN members m ON m.id = a.member_id
			 LEFT JOIN computers c ON c.id = a.computer_id
			 WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
			agentMemberID, actor.SpaceID,
		)
		var dk, cfgJSON string
		if err := row.Scan(&spec.MemberID, &spec.SpaceID, &spec.DisplayName, &spec.RoleText, &dk, &cfgJSON, &compID, &status); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return domain.NewError(domain.CodeNotFound, "agent not found")
			}
			return domain.WrapError(domain.CodeInternal, "query agent", err)
		}
		computerID, compStatus = compID.String, status.String
		stored := domain.ParseDriverConfig(cfgJSON)
		if strings.TrimSpace(in.APIKey) == "" && domain.DriverKind(dk) == kind {
			in.APIKey = stored.APIKey
		}
		if kind == domain.DriverACP && strings.TrimSpace(in.Provider) != "" {
			if in.MCPServers == nil {
				in.MCPServers = stored.MCPServers
			}
			if in.SkillDirs == nil {
				in.SkillDirs = stored.SkillDirs
			}
		}
		cfg, err := domain.NormalizeDriverConfig(kind, in)
		if err != nil {
			return err
		}
		raw, err := json.Marshal(cfg)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "encode driver config", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE agents SET driver_kind = ?, driver_config_json = ?, last_error_code = '', last_error_detail = '', resume_at = '', runtime_model = '' WHERE member_id = ?`,
			string(kind), string(raw), agentMemberID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update agent driver", err)
		}
		spec.DriverKind = kind
		spec.DriverConfig = cfg
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "agent.updated", map[string]any{
			"member_id": agentMemberID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Member{}, err
	}
	s.dispatchPostCommit(events, nil)
	if computerID != "" && compStatus == "online" {
		s.notifier.SendControl(computerID, protocol.AgentControlFrame{
			AgentMemberID: agentMemberID,
			Action:        "provision",
			Spec:          &spec,
		})
	}
	return s.GetMember(ctx, actor.SpaceID, agentMemberID)
}

// UpdateAgentExtensions updates only an ACP agent's MCP servers and skill directories
// without altering its driver provider, model, or runtime settings.
func (s *Service) UpdateAgentExtensions(ctx context.Context, actor domain.Member, agentMemberID string, mcpServers []domain.MCPServerConfig, skillDirs []string) (domain.Member, error) {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermAgentCreate)
	if err != nil {
		return domain.Member{}, err
	}
	if !ok {
		return domain.Member{}, domain.NewError(domain.CodePermissionDenied, "missing agent.create permission")
	}
	var spec protocol.AssignedAgentSpec
	var computerID, compStatus string
	var events []domain.SpaceEvent
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var compID, status sql.NullString
		row := tx.QueryRowContext(ctx,
			`SELECT `+agentSpecColumns+`, a.computer_id, c.connection_status
			 FROM agents a JOIN members m ON m.id = a.member_id
			 LEFT JOIN computers c ON c.id = a.computer_id
			 WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
			agentMemberID, actor.SpaceID,
		)
		var dk, cfgJSON string
		if err := row.Scan(&spec.MemberID, &spec.SpaceID, &spec.DisplayName, &spec.RoleText, &dk, &cfgJSON, &compID, &status); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return domain.NewError(domain.CodeNotFound, "agent not found")
			}
			return domain.WrapError(domain.CodeInternal, "query agent", err)
		}
		computerID, compStatus = compID.String, status.String
		kind := domain.DriverKind(dk)
		if kind != domain.DriverACP {
			return domain.NewError(domain.CodeInvalidArgument, "skills and MCP servers are only supported for ACP agents")
		}
		stored := domain.ParseDriverConfig(cfgJSON)
		normMCP, normSkills, err := domain.NormalizeAgentExtensions(stored.Provider, mcpServers, skillDirs)
		if err != nil {
			return err
		}
		stored.MCPServers = normMCP
		stored.SkillDirs = normSkills
		cfg, err := domain.NormalizeDriverConfig(kind, stored)
		if err != nil {
			return err
		}
		raw, err := json.Marshal(cfg)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "encode driver config", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE agents SET driver_config_json = ? WHERE member_id = ?`,
			string(raw), agentMemberID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update agent extensions", err)
		}
		spec.DriverKind = kind
		spec.DriverConfig = cfg
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "agent.updated", map[string]any{
			"member_id": agentMemberID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Member{}, err
	}
	s.dispatchPostCommit(events, nil)
	if computerID != "" && compStatus == "online" {
		s.notifier.SendControl(computerID, protocol.AgentControlFrame{
			AgentMemberID: agentMemberID,
			Action:        "provision",
			Spec:          &spec,
		})
	}
	return s.GetMember(ctx, actor.SpaceID, agentMemberID)
}

// UpdateAgentProfile updates an Agent's display_name, role_text, and/or avatar_seed.
// It re-provisions the hosting Computer when display_name or role_text changes.
func (s *Service) UpdateAgentProfile(ctx context.Context, actor domain.Member, agentMemberID string, displayName, roleText, avatarSeed *string) (domain.Member, error) {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermAgentCreate)
	if err != nil {
		return domain.Member{}, err
	}
	if !ok {
		return domain.Member{}, domain.NewError(domain.CodePermissionDenied, "missing agent.create permission")
	}
	if displayName == nil && roleText == nil && avatarSeed == nil {
		return domain.Member{}, domain.NewError(domain.CodeInvalidArgument, "display_name, role_text, or avatar_seed is required")
	}
	var newName string
	if displayName != nil {
		newName = strings.TrimSpace(*displayName)
		if err := domain.ValidateDisplayName(newName); err != nil {
			return domain.Member{}, err
		}
	}
	var newAvatarSeed string
	if avatarSeed != nil {
		newAvatarSeed = strings.TrimSpace(*avatarSeed)
		if err := domain.ValidateAvatarSeed(newAvatarSeed); err != nil {
			return domain.Member{}, err
		}
	}

	var spec protocol.AssignedAgentSpec
	var computerID, compStatus string
	var events []domain.SpaceEvent
	reprovision := false
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var compID, status sql.NullString
		var dk, cfgJSON string
		row := tx.QueryRowContext(ctx,
			`SELECT `+agentSpecColumns+`, a.computer_id, c.connection_status
			 FROM agents a JOIN members m ON m.id = a.member_id
			 LEFT JOIN computers c ON c.id = a.computer_id
			 WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
			agentMemberID, actor.SpaceID,
		)
		if err := row.Scan(&spec.MemberID, &spec.SpaceID, &spec.DisplayName, &spec.RoleText, &dk, &cfgJSON, &compID, &status); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return domain.NewError(domain.CodeNotFound, "agent not found")
			}
			return domain.WrapError(domain.CodeInternal, "query agent", err)
		}
		computerID, compStatus = compID.String, status.String
		spec.DriverKind = domain.DriverKind(dk)
		spec.DriverConfig = domain.ParseDriverConfig(cfgJSON)

		if displayName != nil && newName != spec.DisplayName {
			if _, err := tx.ExecContext(ctx,
				`UPDATE members SET display_name = ? WHERE id = ?`, newName, agentMemberID,
			); err != nil {
				if store.IsUniqueViolation(err) {
					return domain.NewError(domain.CodeConflict, "display_name already taken in this space")
				}
				return domain.WrapError(domain.CodeInternal, "update agent name", err)
			}
			spec.DisplayName = newName
			reprovision = true
		}
		if roleText != nil {
			trimmed := strings.TrimSpace(*roleText)
			if _, err := tx.ExecContext(ctx,
				`UPDATE agents SET role_text = ? WHERE member_id = ?`, trimmed, agentMemberID,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "update agent role", err)
			}
			spec.RoleText = trimmed
			reprovision = true
		}
		if avatarSeed != nil {
			if _, err := tx.ExecContext(ctx,
				`UPDATE agents SET avatar_seed = ? WHERE member_id = ?`, newAvatarSeed, agentMemberID,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "update agent avatar_seed", err)
			}
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "agent.updated", map[string]any{
			"member_id": agentMemberID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Member{}, err
	}
	s.dispatchPostCommit(events, nil)
	if reprovision && computerID != "" && compStatus == "online" {
		s.notifier.SendControl(computerID, protocol.AgentControlFrame{
			AgentMemberID: agentMemberID,
			Action:        "provision",
			Spec:          &spec,
		})
	}
	return s.GetMember(ctx, actor.SpaceID, agentMemberID)
}

// RetireAgent soft-retires an Agent, removing its channel memberships and permissions,
// freeing its display name for reuse, and instructing its hosting Computer to stop its sidecar.
func (s *Service) RetireAgent(ctx context.Context, actor domain.Member, agentMemberID string) error {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.NewError(domain.CodePermissionDenied, "only owner or admin can retire an agent")
	}
	now := s.now()
	var compID, compStatus string
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var cid, status sql.NullString
		err := tx.QueryRowContext(ctx,
			`SELECT a.computer_id, c.connection_status
			 FROM agents a
			 JOIN members m ON m.id = a.member_id
			 LEFT JOIN computers c ON c.id = a.computer_id
			 WHERE a.member_id = ? AND a.space_id = ? AND m.kind = 'agent' AND m.retired_at IS NULL`,
			agentMemberID, actor.SpaceID,
		).Scan(&cid, &status)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NewError(domain.CodeNotFound, "agent not found")
		}
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "query agent", err)
		}
		compID, compStatus = cid.String, status.String

		if _, err := tx.ExecContext(ctx,
			`UPDATE members SET retired_at = ? WHERE id = ?`,
			store.FormatTime(now), agentMemberID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "retire member", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE agents SET runtime_state = 'offline', focus_conversation_id = NULL, last_error_code = '', last_error_detail = '', resume_at = '', runtime_state_updated_at = ? WHERE member_id = ?`,
			store.FormatTime(now), agentMemberID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update retired agent", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM conversation_members WHERE member_id = ?`, agentMemberID); err != nil {
			return domain.WrapError(domain.CodeInternal, "remove retired agent from channels", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM member_permissions WHERE member_id = ?`, agentMemberID); err != nil {
			return domain.WrapError(domain.CodeInternal, "revoke retired agent permissions", err)
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "agent.retired", map[string]any{
			"member_id": agentMemberID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return err
	}
	s.activityMu.Lock()
	delete(s.activity, agentMemberID)
	s.activityMu.Unlock()
	s.dispatchPostCommit(events, nil)
	if compID != "" && compStatus == "online" {
		s.notifier.SendControl(compID, protocol.AgentControlFrame{
			AgentMemberID: agentMemberID,
			Action:        "retire",
		})
	}
	return nil
}

// GetMember returns one non-retired member with its Browser-safe agent projection.

func (s *Service) UpdateAgentRuntimeState(ctx context.Context, computerID, agentMemberID string, state domain.RuntimeState, focusConvID, errorCode, errorDetail string, activity *domain.AgentActivity, runtimeModel string, resumeAt time.Time) error {
	activity = domain.SanitizeActivity(activity)
	if state != domain.RuntimeWorking {
		activity = nil
	}
	if state == domain.RuntimeError || state == domain.RuntimePaused {
		if errorCode == "" {
			errorCode = domain.AgentErrTurnFailed
		}
		errorDetail = domain.BoundErrorDetail(errorDetail)
	} else {
		errorCode, errorDetail = "", ""
	}
	resumeAtStr := ""
	if state == domain.RuntimePaused && !resumeAt.IsZero() {
		resumeAtStr = store.FormatTime(resumeAt.UTC())
	}
	runtimeModel = strings.TrimSpace(runtimeModel)
	if len(runtimeModel) > 128 {
		runtimeModel = runtimeModel[:128]
	}
	now := time.Now().UTC()
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var spaceID string
		if err := tx.QueryRowContext(ctx,
			`SELECT space_id FROM agents WHERE member_id = ? AND computer_id = ?`,
			agentMemberID, computerID,
		).Scan(&spaceID); err != nil {
			return domain.NewError(domain.CodeNotFound, "agent not assigned to computer")
		}
		var focus any
		if focusConvID != "" {
			focus = focusConvID
		}
		if runtimeModel != "" {
			if _, err := tx.ExecContext(ctx,
				`UPDATE agents SET runtime_state = ?, focus_conversation_id = ?, last_error_code = ?, last_error_detail = ?, resume_at = ?, runtime_state_updated_at = ?, runtime_model = ? WHERE member_id = ?`,
				string(state), focus, errorCode, errorDetail, resumeAtStr, store.FormatTime(now), runtimeModel, agentMemberID,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "update agent runtime state", err)
			}
		} else {
			if _, err := tx.ExecContext(ctx,
				`UPDATE agents SET runtime_state = ?, focus_conversation_id = ?, last_error_code = ?, last_error_detail = ?, resume_at = ?, runtime_state_updated_at = ? WHERE member_id = ?`,
				string(state), focus, errorCode, errorDetail, resumeAtStr, store.FormatTime(now), agentMemberID,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "update agent runtime state", err)
			}
		}
		if err := persistAgentActivityStepsTx(ctx, tx, spaceID, agentMemberID, state, focusConvID, activity, now); err != nil {
			return err
		}
		payload := map[string]any{
			"member_id":             agentMemberID,
			"runtime_state":         state,
			"focus_conversation_id": focusConvID,
			"error_code":            errorCode,
			"error_detail":          errorDetail,
			"activity":              activity,
		}
		if resumeAtStr != "" {
			payload["resume_at"] = resumeAtStr
		}
		if runtimeModel != "" {
			payload["runtime_model"] = runtimeModel
		}
		ev, err := store.AppendEvent(ctx, tx, spaceID, "agent.state_changed", payload)
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return err
	}
	s.activityMu.Lock()
	if activity != nil {
		s.activity[agentMemberID] = *activity
	} else {
		delete(s.activity, agentMemberID)
	}
	s.activityMu.Unlock()
	s.dispatchPostCommit(events, nil)
	return nil
}

func (s *Service) ControlAgent(ctx context.Context, actor domain.Member, agentMemberID, action string) error {
	if actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin {
		return domain.NewError(domain.CodePermissionDenied, "only owner or admin can control agent runtime")
	}
	if action != "restart" && action != "reset_session" && action != "reset_memory" && action != "stop_turn" {
		return domain.NewError(domain.CodeInvalidArgument, "action must be restart, reset_session, reset_memory, or stop_turn")
	}
	var compID string
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT a.computer_id FROM agents a JOIN members m ON m.id = a.member_id WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
		agentMemberID, actor.SpaceID,
	).Scan(&compID)
	if errors.Is(err, sql.ErrNoRows) || compID == "" {
		return domain.NewError(domain.CodeNotFound, "agent not found")
	}
	if err != nil {
		return domain.WrapError(domain.CodeInternal, "query agent computer", err)
	}
	s.notifier.SendControl(compID, protocol.AgentControlFrame{
		AgentMemberID: agentMemberID,
		Action:        action,
	})
	return nil
}

const maxPersistedActivityStepsPerAgent = 120

// AgentActivityHistory is the server-persisted recent tool activity timeline for an agent.
type AgentActivityHistory struct {
	Steps               []domain.AgentActivityStep `json:"steps"`
	FocusConversationID string                     `json:"focus_conversation_id,omitempty"`
	UpdatedAt           string                     `json:"updated_at,omitempty"`
}

func persistAgentActivityStepsTx(
	ctx context.Context,
	tx *sql.Tx,
	spaceID, memberID string,
	state domain.RuntimeState,
	focusConvID string,
	activity *domain.AgentActivity,
	now time.Time,
) error {
	nowStr := store.FormatTime(now)
	if activity != nil && len(activity.Steps) > 0 {
		for _, step := range activity.Steps {
			stepID := strings.TrimSpace(step.ID)
			if stepID == "" {
				stepID = step.StartedAt + ":" + step.Tool
			}
			startedAt := step.StartedAt
			if startedAt == "" {
				startedAt = nowStr
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO agent_activity_steps (
					space_id, member_id, step_id, tool, input, output, error, status,
					started_at, duration_ms, focus_conversation_id, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(space_id, member_id, step_id) DO UPDATE SET
					tool = excluded.tool,
					input = CASE WHEN excluded.input != '' THEN excluded.input ELSE agent_activity_steps.input END,
					output = CASE WHEN excluded.output != '' THEN excluded.output ELSE agent_activity_steps.output END,
					error = CASE WHEN excluded.error != '' THEN excluded.error ELSE agent_activity_steps.error END,
					status = excluded.status,
					started_at = CASE WHEN agent_activity_steps.started_at != '' THEN agent_activity_steps.started_at ELSE excluded.started_at END,
					duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE agent_activity_steps.duration_ms END,
					focus_conversation_id = CASE WHEN excluded.focus_conversation_id != '' THEN excluded.focus_conversation_id ELSE agent_activity_steps.focus_conversation_id END,
					updated_at = excluded.updated_at
			`, spaceID, memberID, stepID, step.Tool, step.Input, step.Output, step.Error, step.Status,
				startedAt, step.DurationMs, focusConvID, nowStr); err != nil {
				return domain.WrapError(domain.CodeInternal, "persist agent activity step", err)
			}
		}
		// Keep per-agent history bounded to the newest maxPersistedActivityStepsPerAgent rows.
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM agent_activity_steps
			WHERE space_id = ? AND member_id = ?
			  AND step_id NOT IN (
				SELECT step_id FROM agent_activity_steps
				WHERE space_id = ? AND member_id = ?
				ORDER BY started_at DESC, updated_at DESC
				LIMIT ?
			  )
		`, spaceID, memberID, spaceID, memberID, maxPersistedActivityStepsPerAgent); err != nil {
			return domain.WrapError(domain.CodeInternal, "trim agent activity history", err)
		}
	}

	if state != domain.RuntimeWorking {
		finalStatus := "done"
		if state == domain.RuntimeError {
			finalStatus = "error"
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE agent_activity_steps
			SET status = ?, updated_at = ?
			WHERE space_id = ? AND member_id = ? AND status = 'running'
		`, finalStatus, nowStr, spaceID, memberID); err != nil {
			return domain.WrapError(domain.CodeInternal, "finalize agent activity steps", err)
		}
	}
	return nil
}

// ListAgentActivity returns server-persisted recent tool activity steps for an agent (newest first).
func (s *Service) ListAgentActivity(ctx context.Context, actor domain.Member, agentMemberID string, limit int) (AgentActivityHistory, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > maxPersistedActivityStepsPerAgent {
		limit = maxPersistedActivityStepsPerAgent
	}
	var exists int
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT 1 FROM agents a JOIN members m ON m.id = a.member_id WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
		agentMemberID, actor.SpaceID,
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return AgentActivityHistory{}, domain.NewError(domain.CodeNotFound, "agent not found")
	}
	if err != nil {
		return AgentActivityHistory{}, domain.WrapError(domain.CodeInternal, "check agent", err)
	}

	rows, err := s.store.ReadDB().QueryContext(ctx, `
		SELECT step_id, tool, input, output, error, status, started_at, duration_ms, focus_conversation_id, updated_at
		FROM agent_activity_steps
		WHERE space_id = ? AND member_id = ?
		ORDER BY started_at DESC, updated_at DESC
		LIMIT ?
	`, actor.SpaceID, agentMemberID, limit)
	if err != nil {
		return AgentActivityHistory{}, domain.WrapError(domain.CodeInternal, "list agent activity", err)
	}
	defer rows.Close()

	out := AgentActivityHistory{Steps: []domain.AgentActivityStep{}}
	for rows.Next() {
		var step domain.AgentActivityStep
		var focusConvID, updatedAt string
		if err := rows.Scan(
			&step.ID, &step.Tool, &step.Input, &step.Output, &step.Error,
			&step.Status, &step.StartedAt, &step.DurationMs, &focusConvID, &updatedAt,
		); err != nil {
			return AgentActivityHistory{}, domain.WrapError(domain.CodeInternal, "scan agent activity", err)
		}
		if out.UpdatedAt == "" || updatedAt > out.UpdatedAt {
			out.UpdatedAt = updatedAt
		}
		if out.FocusConversationID == "" && focusConvID != "" {
			out.FocusConversationID = focusConvID
		}
		out.Steps = append(out.Steps, step)
	}
	if err := rows.Err(); err != nil {
		return AgentActivityHistory{}, domain.WrapError(domain.CodeInternal, "iterate agent activity", err)
	}
	// Reverse into chronological order (oldest -> newest) to match live activity.steps.
	for i, j := 0, len(out.Steps)-1; i < j; i, j = i+1, j-1 {
		out.Steps[i], out.Steps[j] = out.Steps[j], out.Steps[i]
	}
	return out, nil
}

// ClearAgentActivity deletes persisted activity history for an agent in the actor's space.
func (s *Service) ClearAgentActivity(ctx context.Context, actor domain.Member, agentMemberID string) error {
	var exists int
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT 1 FROM agents a JOIN members m ON m.id = a.member_id WHERE a.member_id = ? AND a.space_id = ? AND m.retired_at IS NULL`,
		agentMemberID, actor.SpaceID,
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.NewError(domain.CodeNotFound, "agent not found")
	}
	if err != nil {
		return domain.WrapError(domain.CodeInternal, "check agent", err)
	}
	return s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx,
			`DELETE FROM agent_activity_steps WHERE space_id = ? AND member_id = ?`,
			actor.SpaceID, agentMemberID,
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "clear agent activity", err)
		}
		return nil
	})
}

// UpdateSpace renames a Space and/or changes its accent; empty fields keep their value.

func placeableComputerStatusTx(ctx context.Context, tx *sql.Tx, actor domain.Member, computerID string) (string, error) {
	var status, ownerUserID string
	err := tx.QueryRowContext(ctx,
		`SELECT connection_status, owner_user_id FROM computers WHERE id = ? AND deleted_at IS NULL`, computerID,
	).Scan(&status, &ownerUserID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", domain.NewError(domain.CodeNotFound, "computer not found")
	}
	if err != nil {
		return "", domain.WrapError(domain.CodeInternal, "query computer", err)
	}
	var allowed bool
	switch actor.Kind {
	case domain.MemberKindHuman:
		var userID string
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(user_id, '') FROM members WHERE id = ?`, actor.ID).Scan(&userID); err != nil {
			return "", domain.WrapError(domain.CodeInternal, "query actor account", err)
		}
		allowed = userID != "" && userID == ownerUserID
	case domain.MemberKindAgent:
		var hostID string
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(computer_id, '') FROM agents WHERE member_id = ?`, actor.ID).Scan(&hostID); err != nil {
			return "", domain.WrapError(domain.CodeInternal, "query actor computer", err)
		}
		allowed = hostID != "" && hostID == computerID
	}
	if !allowed {
		return "", domain.NewError(domain.CodePermissionDenied, "only the computer's owner can place agents on it")
	}
	return status, nil
}
