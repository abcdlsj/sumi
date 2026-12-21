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

func (s *Service) CreateSpace(ctx context.Context, user domain.User, slug, name string) (domain.Space, domain.Member, error) {
	if err := domain.ValidateSlug(slug); err != nil {
		return domain.Space{}, domain.Member{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return domain.Space{}, domain.Member{}, domain.NewError(domain.CodeInvalidArgument, "space name is required")
	}
	now := time.Now().UTC()
	spaceID := uuid.NewString()
	ownerMemberID := uuid.NewString()
	generalID := uuid.NewString()

	space := domain.Space{
		ID:            spaceID,
		Slug:          slug,
		Name:          name,
		Accent:        domain.DefaultSpaceAccent,
		OwnerMemberID: ownerMemberID,
		CreatedAt:     now,
	}
	member := domain.Member{
		ID:          ownerMemberID,
		SpaceID:     spaceID,
		Kind:        domain.MemberKindHuman,
		DisplayName: user.DisplayName,
		AccessLevel: domain.AccessOwner,
		CreatedAt:   now,
	}

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO spaces (id, slug, name, accent, owner_member_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			space.ID, space.Slug, space.Name, space.Accent, space.OwnerMemberID, store.FormatTime(now),
		); err != nil {
			if store.IsUniqueViolation(err) {
				return domain.NewError(domain.CodeConflict, "space slug already exists")
			}
			return domain.WrapError(domain.CodeInternal, "insert space", err)
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO members (id, space_id, user_id, kind, display_name, access_level, created_at) VALUES (?, ?, ?, 'human', ?, 'owner', ?)`,
			member.ID, space.ID, user.ID, member.DisplayName, store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert owner member", err)
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO conversations (id, space_id, kind, slug, topic, created_at) VALUES (?, ?, 'public', 'general', 'Space-wide discussion', ?)`,
			generalID, space.ID, store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert general channel", err)
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
			generalID, space.ID, member.ID, store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "join general channel", err)
		}
		return nil
	})
	if err != nil {
		return domain.Space{}, domain.Member{}, err
	}
	return space, member, nil
}

func (s *Service) ListUserSpaces(ctx context.Context, userID string) ([]domain.Space, error) {
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT s.id, s.slug, s.name, s.accent, s.owner_member_id, s.event_seq, s.created_at, m.id
		 FROM spaces s JOIN members m ON m.space_id = s.id
		 WHERE m.user_id = ? AND m.retired_at IS NULL
		 ORDER BY s.created_at ASC`,
		userID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list spaces", err)
	}
	defer rows.Close()
	type spaceRow struct {
		space    domain.Space
		memberID string
	}
	list := make([]spaceRow, 0)
	for rows.Next() {
		var sp domain.Space
		var createdAt, memberID string
		if err := rows.Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Accent, &sp.OwnerMemberID, &sp.EventSeq, &createdAt, &memberID); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan space", err)
		}
		sp.CreatedAt = store.ParseTime(createdAt)
		list = append(list, spaceRow{space: sp, memberID: memberID})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]domain.Space, 0, len(list))
	for _, row := range list {
		sp := row.space
		inbox, err := s.ListInbox(ctx, domain.Member{ID: row.memberID, SpaceID: sp.ID, Kind: domain.MemberKindHuman}, "unread")
		if err == nil {
			for _, item := range inbox {
				if item.Kind == domain.ConversationTask && item.TaskStatus.IsTerminal() && !item.NeedsAttention {
					continue
				}
				sp.HasUnread = true
				if item.NeedsAttention {
					sp.NeedsAttention = true
					break
				}
			}
		}
		out = append(out, sp)
	}
	return out, nil
}

func (s *Service) ResolveHumanMemberInSpace(ctx context.Context, userID, spaceSlug string) (domain.Space, domain.Member, error) {
	var sp domain.Space
	var spCreated string
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT id, slug, name, accent, owner_member_id, event_seq, created_at FROM spaces WHERE slug = ?`,
		spaceSlug,
	).Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Accent, &sp.OwnerMemberID, &sp.EventSeq, &spCreated)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Space{}, domain.Member{}, domain.NewError(domain.CodeNotFound, "space not found")
	}
	if err != nil {
		return domain.Space{}, domain.Member{}, domain.WrapError(domain.CodeInternal, "query space", err)
	}
	sp.CreatedAt = store.ParseTime(spCreated)

	var memberID string
	err = s.store.ReadDB().QueryRowContext(ctx,
		`SELECT id FROM members WHERE space_id = ? AND user_id = ? AND retired_at IS NULL`,
		sp.ID, userID,
	).Scan(&memberID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Space{}, domain.Member{}, domain.NewError(domain.CodePermissionDenied, "not a member of this space")
	}
	if err != nil {
		return domain.Space{}, domain.Member{}, domain.WrapError(domain.CodeInternal, "query space member", err)
	}
	m, err := loadMember(ctx, s.store.ReadDB(), memberID)
	if err != nil {
		return domain.Space{}, domain.Member{}, err
	}
	return sp, m, nil
}

func (s *Service) ListMembers(ctx context.Context, spaceID string) ([]domain.Member, error) {
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT m.id, m.space_id, m.kind, m.display_name, m.access_level, m.created_at, m.retired_at,
		        a.computer_id, a.role_text, a.avatar_seed, a.driver_kind, a.driver_config_json, a.runtime_state,
		        a.focus_conversation_id, a.last_error_code, a.last_error_detail, a.resume_at, a.runtime_state_updated_at, a.runtime_model
		 FROM members m
		 LEFT JOIN agents a ON a.member_id = m.id
		 WHERE m.space_id = ? AND m.retired_at IS NULL
		 ORDER BY m.kind ASC, lower(m.display_name) ASC`,
		spaceID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list members", err)
	}
	defer rows.Close()

	members := make([]domain.Member, 0)
	byID := make(map[string]int)
	for rows.Next() {
		var m domain.Member
		var kind, access, createdAt string
		var retiredAt, compID, roleText, avatarSeed, driverKind, driverCfg, rtState, focusConv, errCode, errDetail, resumeAt, rtUpdated, rtModel sql.NullString
		if err := rows.Scan(
			&m.ID, &m.SpaceID, &kind, &m.DisplayName, &access, &createdAt, &retiredAt,
			&compID, &roleText, &avatarSeed, &driverKind, &driverCfg, &rtState, &focusConv, &errCode, &errDetail, &resumeAt, &rtUpdated, &rtModel,
		); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan member", err)
		}
		m.Kind = domain.MemberKind(kind)
		m.AccessLevel = domain.AccessLevel(access)
		m.CreatedAt = store.ParseTime(createdAt)
		if m.Kind == domain.MemberKindAgent {
			info := &domain.AgentInfo{
				ComputerID:          compID.String,
				RoleText:            roleText.String,
				AvatarSeed:          avatarSeed.String,
				DriverKind:          domain.DriverKind(driverKind.String),
				DriverConfig:        domain.ParseDriverConfig(driverCfg.String).Redact(domain.DriverKind(driverKind.String)),
				RuntimeState:        domain.RuntimeState(rtState.String),
				RuntimeModel:        rtModel.String,
				FocusConversationID: focusConv.String,
				LastErrorCode:       errCode.String,
				LastErrorDetail:     errDetail.String,
			}
			if info.RuntimeState == domain.RuntimePaused && resumeAt.String != "" {
				t := store.ParseTime(resumeAt.String)
				info.ResumeAt = &t
			}
			if rtUpdated.Valid {
				t := store.ParseTime(rtUpdated.String)
				info.RuntimeStateUpdatedAt = &t
			}
			if info.RuntimeState == domain.RuntimeWorking {
				s.activityMu.Lock()
				if a, ok := s.activity[m.ID]; ok {
					info.Activity = &a
				}
				s.activityMu.Unlock()
			}
			m.Agent = info
		}
		byID[m.ID] = len(members)
		members = append(members, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	permRows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT member_id, action_code FROM member_permissions WHERE space_id = ?`, spaceID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list permissions", err)
	}
	defer permRows.Close()
	for permRows.Next() {
		var mid, code string
		if err := permRows.Scan(&mid, &code); err != nil {
			return nil, err
		}
		if idx, ok := byID[mid]; ok {
			members[idx].Permissions = append(members[idx].Permissions, domain.Permission(code))
		}
	}
	return members, permRows.Err()
}

// ListRetiredMembers returns lightweight identity snapshots for retired Space members
// so historical messages and references retain each member's original avatar and retired status.
func (s *Service) ListRetiredMembers(ctx context.Context, spaceID string) ([]domain.RetiredMember, error) {
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT m.id, m.kind, m.display_name, m.retired_at, a.role_text, a.avatar_seed
		 FROM members m
		 LEFT JOIN agents a ON a.member_id = m.id
		 WHERE m.space_id = ? AND m.retired_at IS NOT NULL
		 ORDER BY m.retired_at DESC, m.id ASC`,
		spaceID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list retired members", err)
	}
	defer rows.Close()

	retired := make([]domain.RetiredMember, 0)
	for rows.Next() {
		var rm domain.RetiredMember
		var kind, retiredAt string
		var roleText, avatarSeed sql.NullString
		if err := rows.Scan(&rm.ID, &kind, &rm.DisplayName, &retiredAt, &roleText, &avatarSeed); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan retired member", err)
		}
		rm.Kind = domain.MemberKind(kind)
		rm.RetiredAt = store.ParseTime(retiredAt)
		if rm.Kind == domain.MemberKindAgent {
			rm.RoleText = roleText.String
			rm.AvatarSeed = avatarSeed.String
		}
		retired = append(retired, rm)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return retired, nil
}

func (s *Service) SetMemberPermission(ctx context.Context, actor domain.Member, targetMemberID string, perm domain.Permission, grant bool) error {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.NewError(domain.CodePermissionDenied, "only human owner or admin can manage permissions")
	}
	if err := domain.ValidatePermission(perm); err != nil {
		return err
	}
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		target, err := loadMember(ctx, tx, targetMemberID)
		if err != nil {
			return err
		}
		if target.SpaceID != actor.SpaceID {
			return domain.NewError(domain.CodeNotFound, "member not found")
		}
		if grant {
			if _, err := tx.ExecContext(ctx,
				`INSERT OR IGNORE INTO member_permissions (member_id, space_id, action_code, granted_by_member_id, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
				target.ID, actor.SpaceID, string(perm), actor.ID, store.FormatTime(time.Now().UTC()),
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "grant permission", err)
			}
		} else {
			if _, err := tx.ExecContext(ctx,
				`DELETE FROM member_permissions WHERE member_id = ? AND action_code = ?`,
				target.ID, string(perm),
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "revoke permission", err)
			}
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "member.permissions_changed", map[string]any{
			"member_id": target.ID,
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
	s.dispatchPostCommit(events, nil)
	return nil
}

// PairComputerDirect registers a Computer owned by the user's account and returns its token once.

func (s *Service) GetMember(ctx context.Context, spaceID, memberID string) (domain.Member, error) {
	members, err := s.ListMembers(ctx, spaceID)
	if err != nil {
		return domain.Member{}, err
	}
	for _, m := range members {
		if m.ID == memberID {
			return m, nil
		}
	}
	return domain.Member{}, domain.NewError(domain.CodeNotFound, "member not found")
}

func (s *Service) UpdateSpace(ctx context.Context, actor domain.Member, name, accent string) (domain.Space, error) {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.Space{}, domain.NewError(domain.CodePermissionDenied, "only owners and admins can change space settings")
	}
	name = strings.TrimSpace(name)
	if accent != "" {
		if err := domain.ValidateSpaceAccent(accent); err != nil {
			return domain.Space{}, err
		}
	}
	var sp domain.Space
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var created string
		if err := tx.QueryRowContext(ctx,
			`UPDATE spaces SET name = COALESCE(NULLIF(?, ''), name), accent = COALESCE(NULLIF(?, ''), accent)
			 WHERE id = ? RETURNING id, slug, name, accent, owner_member_id, event_seq, created_at`,
			name, accent, actor.SpaceID,
		).Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Accent, &sp.OwnerMemberID, &sp.EventSeq, &created); err != nil {
			return domain.WrapError(domain.CodeInternal, "update space", err)
		}
		sp.CreatedAt = store.ParseTime(created)
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "space.updated", map[string]any{"space_id": sp.ID})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Space{}, err
	}
	s.dispatchPostCommit(events, nil)
	return sp, nil
}

// DeleteSpace permanently removes a Space and all of its conversations, messages, tasks,
// attachments metadata, and members, then instructs online Computers to retire its Agents.
func (s *Service) DeleteSpace(ctx context.Context, actor domain.Member) error {
	if actor.Kind != domain.MemberKindHuman || actor.AccessLevel != domain.AccessOwner {
		return domain.NewError(domain.CodePermissionDenied, "only the space owner can delete a space")
	}

	type hostedRef struct {
		agentID    string
		computerID string
		online     bool
	}
	var hosted []hostedRef
	var unreferencedSHAs []string
	var spaceSlug string

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var avatarSHA string
		if err := tx.QueryRowContext(ctx,
			`SELECT slug, COALESCE(avatar_sha256, '') FROM spaces WHERE id = ?`, actor.SpaceID,
		).Scan(&spaceSlug, &avatarSHA); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return domain.NewError(domain.CodeNotFound, "space not found")
			}
			return domain.WrapError(domain.CodeInternal, "query space", err)
		}

		agentRows, err := tx.QueryContext(ctx,
			`SELECT a.member_id, COALESCE(a.computer_id, ''), COALESCE(c.connection_status, '')
			 FROM agents a
			 LEFT JOIN computers c ON c.id = a.computer_id
			 WHERE a.space_id = ?`,
			actor.SpaceID,
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "list space agents", err)
		}
		for agentRows.Next() {
			var aid, cid, status string
			if err := agentRows.Scan(&aid, &cid, &status); err != nil {
				_ = agentRows.Close()
				return domain.WrapError(domain.CodeInternal, "scan space agent", err)
			}
			hosted = append(hosted, hostedRef{agentID: aid, computerID: cid, online: status == "online"})
		}
		if err := agentRows.Err(); err != nil {
			_ = agentRows.Close()
			return domain.WrapError(domain.CodeInternal, "list space agents", err)
		}
		_ = agentRows.Close()

		candidates := make(map[string]struct{})
		if avatarSHA != "" {
			candidates[avatarSHA] = struct{}{}
		}
		shaRows, err := tx.QueryContext(ctx, `SELECT DISTINCT sha256 FROM attachments WHERE space_id = ?`, actor.SpaceID)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "list space attachments", err)
		}
		for shaRows.Next() {
			var sha string
			if err := shaRows.Scan(&sha); err == nil && sha != "" {
				candidates[sha] = struct{}{}
			}
		}
		_ = shaRows.Close()

		stmts := []string{
			`DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE space_id = ?)`,
			`DELETE FROM attachments WHERE space_id = ?`,
			`DELETE FROM tasks WHERE space_id = ?`,
			`DELETE FROM artifacts WHERE space_id = ?`,
			`DELETE FROM messages WHERE space_id = ?`,
			`DELETE FROM conversations WHERE space_id = ? AND parent_conversation_id IS NOT NULL`,
			`DELETE FROM conversations WHERE space_id = ?`,
			`DELETE FROM member_permissions WHERE space_id = ?`,
			`DELETE FROM agents WHERE space_id = ?`,
			`DELETE FROM channel_groups WHERE space_id = ?`,
			`DELETE FROM members WHERE space_id = ?`,
			`DELETE FROM events WHERE space_id = ?`,
			`DELETE FROM spaces WHERE id = ?`,
		}
		for _, q := range stmts {
			if _, err := tx.ExecContext(ctx, q, actor.SpaceID); err != nil {
				return domain.WrapError(domain.CodeInternal, "delete space data", err)
			}
		}

		for sha := range candidates {
			if !objectReferencedTx(ctx, tx, sha) {
				unreferencedSHAs = append(unreferencedSHAs, sha)
			}
		}
		return nil
	})
	if err != nil {
		return err
	}

	for _, sha := range unreferencedSHAs {
		_ = s.store.Objects().Remove(sha)
	}
	s.activityMu.Lock()
	for _, h := range hosted {
		delete(s.activity, h.agentID)
	}
	s.activityMu.Unlock()

	payload, _ := json.Marshal(map[string]any{"space_id": actor.SpaceID, "slug": spaceSlug})
	s.hub.Publish(domain.SpaceEvent{
		SpaceID:     actor.SpaceID,
		Kind:        "space.deleted",
		PayloadJSON: string(payload),
		CreatedAt:   s.now(),
	})

	for _, h := range hosted {
		if h.computerID != "" && h.online {
			s.notifier.SendControl(h.computerID, protocol.AgentControlFrame{
				AgentMemberID: h.agentID,
				Action:        "retire",
			})
		}
	}
	return nil
}

func objectReferencedTx(ctx context.Context, tx *sql.Tx, sha string) bool {
	var cnt int
	if err := tx.QueryRowContext(ctx,
		`SELECT (SELECT COUNT(*) FROM attachments WHERE sha256 = ?) + (SELECT COUNT(*) FROM spaces WHERE avatar_sha256 = ?)`,
		sha, sha,
	).Scan(&cnt); err != nil {
		return true
	}
	return cnt > 0
}

// placeableComputerStatusTx enforces who may place an Agent on a Computer: a Human only on a
// Computer their own account owns; an Agent only on the Computer that hosts it.
