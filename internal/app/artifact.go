package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

type CreateArtifactInput struct {
	Slug         string
	Title        string
	Summary      string
	BodyMarkdown string
	ChannelID    string // Optional; NULL means Space-wide.
	Pinned       bool
}

type UpdateArtifactInput struct {
	ArtifactID      string
	Title           *string
	Summary         *string
	BodyMarkdown    *string
	Edits           []domain.ArtifactEdit
	ChannelID       *string // Optional; "" clears channel association (Space-wide).
	Pinned          *bool
	ChangeNote      string
	ExpectedVersion int64 // Optional optimistic concurrency guard.
}

type CreateArtifactAnnotationInput struct {
	Quote        string
	Prefix       string
	Suffix       string
	BodyMarkdown string
}

type ListArtifactAnnotationsResult struct {
	ArtifactID     string                      `json:"artifact_id"`
	Slug           string                      `json:"slug"`
	CurrentVersion int64                       `json:"current_version"`
	OpenCount      int                         `json:"open_count"`
	ResolvedCount  int                         `json:"resolved_count"`
	Annotations    []domain.ArtifactAnnotation `json:"annotations"`
}

type ListArtifactsFilter struct {
	PinnedOnly  bool
	DeletedOnly bool
	ChannelID   string
	Query       string
}

func deriveArtifactSlug(title string) string {
	var b strings.Builder
	prevSep := true
	for _, r := range strings.ToLower(strings.TrimSpace(title)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevSep = false
		} else if !prevSep && b.Len() > 0 {
			b.WriteByte('-')
			prevSep = true
		}
		if b.Len() >= 48 {
			break
		}
	}
	slug := strings.Trim(b.String(), "-_")
	if slug == "" {
		slug = "artifact-" + uuid.NewString()[:8]
	}
	return slug
}

func deriveArtifactSummary(body string) string {
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "---") {
			continue
		}
		trimmed = strings.TrimLeft(trimmed, "-*> ")
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" {
			continue
		}
		runes := []rune(trimmed)
		if len(runes) > 180 {
			return string(runes[:180]) + "…"
		}
		return trimmed
	}
	return ""
}

func canAccessArtifactTx(ctx context.Context, q queryer, viewer domain.Member, art domain.Artifact) error {
	if art.SpaceID != viewer.SpaceID {
		return domain.NewError(domain.CodePermissionDenied, "artifact belongs to another space")
	}
	if art.ChannelID == "" {
		return nil
	}
	_, err := canAccessConversation(ctx, q, viewer, art.ChannelID)
	return err
}

func loadArtifactTx(ctx context.Context, q queryer, spaceID, idOrSlug string, includeBody bool) (domain.Artifact, error) {
	return loadArtifactWithDeletedTx(ctx, q, spaceID, idOrSlug, includeBody, false)
}

func loadArtifactWithDeletedTx(ctx context.Context, q queryer, spaceID, idOrSlug string, includeBody, includeDeleted bool) (domain.Artifact, error) {
	bodyCol := "''"
	if includeBody {
		bodyCol = "a.body_markdown"
	}
	deletedClause := " AND a.deleted_at IS NULL"
	if includeDeleted {
		deletedClause = ""
	}
	var a domain.Artifact
	var pinnedInt int
	var cKind, uKind, dKind, createdAt, updatedAt, deletedAt string
	err := q.QueryRowContext(ctx,
		`SELECT a.id, a.space_id, a.slug, a.title, a.summary, COALESCE(a.channel_id, ''), COALESCE(c.slug, ''),
		        COALESCE(a.conversation_id, ''), a.pinned, a.current_version, `+bodyCol+`,
		        a.creator_member_id, COALESCE(cm.display_name, ''), COALESCE(cm.kind, ''),
		        a.updated_by_member_id, COALESCE(um.display_name, ''), COALESCE(um.kind, ''),
		        COALESCE(a.deleted_at, ''), COALESCE(a.deleted_by_member_id, ''), COALESCE(dm.display_name, ''), COALESCE(dm.kind, ''),
		        COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = a.conversation_id AND m.deleted_at IS NULL), 0),
		        a.created_at, a.updated_at
		 FROM artifacts a
		 LEFT JOIN conversations c ON c.id = a.channel_id
		 LEFT JOIN members cm ON cm.id = a.creator_member_id
		 LEFT JOIN members um ON um.id = a.updated_by_member_id
		 LEFT JOIN members dm ON dm.id = a.deleted_by_member_id
		 WHERE a.space_id = ? AND (a.id = ? OR lower(a.slug) = lower(?))`+deletedClause+`
		 ORDER BY (a.deleted_at IS NOT NULL) ASC, a.deleted_at DESC
		 LIMIT 1`,
		spaceID, idOrSlug, idOrSlug,
	).Scan(
		&a.ID, &a.SpaceID, &a.Slug, &a.Title, &a.Summary, &a.ChannelID, &a.ChannelSlug,
		&a.ConversationID, &pinnedInt, &a.CurrentVersion, &a.BodyMarkdown,
		&a.CreatorMemberID, &a.CreatorName, &cKind,
		&a.UpdatedByMemberID, &a.UpdatedByName, &uKind,
		&deletedAt, &a.DeletedByMemberID, &a.DeletedByName, &dKind,
		&a.MessageCount, &createdAt, &updatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Artifact{}, domain.NewError(domain.CodeNotFound, "artifact not found")
	}
	if err != nil {
		return domain.Artifact{}, domain.WrapError(domain.CodeInternal, "query artifact", err)
	}
	a.Pinned = pinnedInt == 1
	a.CreatorKind = domain.MemberKind(cKind)
	a.UpdatedByKind = domain.MemberKind(uKind)
	if deletedAt != "" {
		t := store.ParseTime(deletedAt)
		a.DeletedAt = &t
		a.DeletedByKind = domain.MemberKind(dKind)
	}
	a.CreatedAt = store.ParseTime(createdAt)
	a.UpdatedAt = store.ParseTime(updatedAt)
	return a, nil
}

func (s *Service) CreateArtifact(ctx context.Context, actor domain.Member, in CreateArtifactInput) (domain.Artifact, error) {
	var art domain.Artifact
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var err error
		art, events, err = s.createArtifactTx(ctx, tx, actor, in)
		return err
	})
	if err != nil {
		return domain.Artifact{}, err
	}
	s.dispatchPostCommit(events, nil)
	return art, nil
}

// createArtifactTx validates and inserts an artifact with its first revision inside the caller's transaction.
func (s *Service) createArtifactTx(ctx context.Context, tx *sql.Tx, actor domain.Member, in CreateArtifactInput) (domain.Artifact, []domain.SpaceEvent, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return domain.Artifact{}, nil, domain.NewError(domain.CodeInvalidArgument, "artifact title is required")
	}
	if len([]rune(title)) > 200 {
		return domain.Artifact{}, nil, domain.NewError(domain.CodeInvalidArgument, "artifact title must be at most 200 characters")
	}
	body := in.BodyMarkdown
	summary := strings.TrimSpace(in.Summary)
	if summary == "" {
		summary = deriveArtifactSummary(body)
	}
	slug := strings.TrimSpace(strings.ToLower(in.Slug))
	explicitSlug := slug != ""
	if explicitSlug {
		if err := domain.ValidateArtifactSlug(slug); err != nil {
			return domain.Artifact{}, nil, err
		}
	} else {
		slug = deriveArtifactSlug(title)
	}

	var art domain.Artifact
	var events []domain.SpaceEvent
	var channelArg any
	var channelSlug string
	if in.ChannelID != "" {
		chMeta, err := canAccessConversation(ctx, tx, actor, in.ChannelID)
		if err != nil {
			return domain.Artifact{}, nil, err
		}
		if chMeta.Kind != domain.ConversationPublic && chMeta.Kind != domain.ConversationPrivate {
			return domain.Artifact{}, nil, domain.NewError(domain.CodeInvalidArgument, "artifact channel_id must be a public or private channel")
		}
		if err := checkNotArchived(ctx, tx, chMeta); err != nil {
			return domain.Artifact{}, nil, err
		}
		channelArg = chMeta.ID
		channelSlug = chMeta.Slug
	}

	if !explicitSlug {
		base := slug
		for suffix := 2; suffix < 100; suffix++ {
			var exists int
			if err := tx.QueryRowContext(ctx,
				`SELECT COUNT(*) FROM artifacts WHERE space_id = ? AND lower(slug) = lower(?) AND deleted_at IS NULL`,
				actor.SpaceID, slug,
			).Scan(&exists); err != nil {
				return domain.Artifact{}, nil, domain.WrapError(domain.CodeInternal, "check artifact slug", err)
			}
			if exists == 0 {
				break
			}
			slug = fmt.Sprintf("%s-%d", base, suffix)
		}
	}

	now := s.now()
	artID := uuid.NewString()
	revID := uuid.NewString()
	pinnedInt := 0
	if in.Pinned {
		pinnedInt = 1
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO artifacts (id, space_id, slug, title, summary, channel_id, conversation_id, pinned, current_version, body_markdown, creator_member_id, updated_by_member_id, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, ?)`,
		artID, actor.SpaceID, slug, title, summary, channelArg, pinnedInt, body, actor.ID, actor.ID, store.FormatTime(now), store.FormatTime(now),
	); err != nil {
		if store.IsUniqueViolation(err) {
			return domain.Artifact{}, nil, domain.NewError(domain.CodeConflict, "artifact slug already exists")
		}
		return domain.Artifact{}, nil, domain.WrapError(domain.CodeInternal, "insert artifact", err)
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO artifact_revisions (id, artifact_id, version, title, summary, body_markdown, change_note, author_member_id, created_at)
		 VALUES (?, ?, 1, ?, ?, ?, '', ?, ?)`,
		revID, artID, title, summary, body, actor.ID, store.FormatTime(now),
	); err != nil {
		return domain.Artifact{}, nil, domain.WrapError(domain.CodeInternal, "insert artifact revision", err)
	}

	ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "artifact.created", map[string]any{
		"artifact_id": artID,
		"slug":        slug,
		"channel_id":  in.ChannelID,
		"pinned":      in.Pinned,
	})
	if err != nil {
		return domain.Artifact{}, nil, err
	}
	events = append(events, ev)

	art = domain.Artifact{
		ID:                artID,
		SpaceID:           actor.SpaceID,
		Slug:              slug,
		Title:             title,
		Summary:           summary,
		ChannelID:         in.ChannelID,
		ChannelSlug:       channelSlug,
		Pinned:            in.Pinned,
		CurrentVersion:    1,
		BodyMarkdown:      body,
		CreatorMemberID:   actor.ID,
		CreatorName:       actor.DisplayName,
		CreatorKind:       actor.Kind,
		UpdatedByMemberID: actor.ID,
		UpdatedByName:     actor.DisplayName,
		UpdatedByKind:     actor.Kind,
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	return art, events, nil
}

func (s *Service) UpdateArtifact(ctx context.Context, actor domain.Member, in UpdateArtifactInput) (domain.Artifact, error) {
	var updated domain.Artifact
	var events []domain.SpaceEvent

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		art, err := loadArtifactTx(ctx, tx, actor.SpaceID, in.ArtifactID, true)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, art); err != nil {
			return err
		}
		if art.ChannelID != "" {
			chMeta, err := loadConvMeta(ctx, tx, art.ChannelID)
			if err != nil {
				return err
			}
			if err := checkNotArchived(ctx, tx, chMeta); err != nil {
				return err
			}
		}
		if in.ExpectedVersion > 0 && art.CurrentVersion != in.ExpectedVersion {
			return domain.NewError(domain.CodeConflict, fmt.Sprintf("artifact version mismatch: expected v%d, current is v%d", in.ExpectedVersion, art.CurrentVersion))
		}

		newTitle := art.Title
		newSummary := art.Summary
		newBody := art.BodyMarkdown
		newChannelID := art.ChannelID
		newPinned := art.Pinned
		contentChanged := false

		if in.Title != nil {
			t := strings.TrimSpace(*in.Title)
			if t == "" {
				return domain.NewError(domain.CodeInvalidArgument, "artifact title cannot be empty")
			}
			if len([]rune(t)) > 200 {
				return domain.NewError(domain.CodeInvalidArgument, "artifact title must be at most 200 characters")
			}
			if t != newTitle {
				newTitle = t
				contentChanged = true
			}
		}
		if in.BodyMarkdown != nil && len(in.Edits) > 0 {
			return domain.NewError(domain.CodeInvalidArgument, "cannot provide both body_markdown and edits")
		}
		if in.BodyMarkdown != nil && *in.BodyMarkdown != newBody {
			newBody = *in.BodyMarkdown
			contentChanged = true
		}
		if len(in.Edits) > 0 {
			patched, err := applyArtifactEdits(newBody, in.Edits, art.CurrentVersion)
			if err != nil {
				return err
			}
			if patched != newBody {
				newBody = patched
				contentChanged = true
			}
		}
		if in.Summary != nil {
			sum := strings.TrimSpace(*in.Summary)
			if sum != newSummary {
				newSummary = sum
				contentChanged = true
			}
		} else if contentChanged && newSummary == "" {
			newSummary = deriveArtifactSummary(newBody)
		}
		if in.ChannelID != nil && *in.ChannelID != newChannelID {
			if *in.ChannelID != "" {
				chMeta, err := canAccessConversation(ctx, tx, actor, *in.ChannelID)
				if err != nil {
					return err
				}
				if chMeta.Kind != domain.ConversationPublic && chMeta.Kind != domain.ConversationPrivate {
					return domain.NewError(domain.CodeInvalidArgument, "artifact channel_id must be a public or private channel")
				}
				if err := checkNotArchived(ctx, tx, chMeta); err != nil {
					return err
				}
				newChannelID = chMeta.ID
			} else {
				newChannelID = ""
			}
		}
		if in.Pinned != nil {
			newPinned = *in.Pinned
		}

		now := s.now()
		newVersion := art.CurrentVersion
		if contentChanged {
			newVersion++
		}

		var channelArg any
		if newChannelID != "" {
			channelArg = newChannelID
		}
		pinnedInt := 0
		if newPinned {
			pinnedInt = 1
		}

		if _, err := tx.ExecContext(ctx,
			`UPDATE artifacts
			 SET title = ?, summary = ?, channel_id = ?, pinned = ?, current_version = ?, body_markdown = ?, updated_by_member_id = ?, updated_at = ?
			 WHERE id = ?`,
			newTitle, newSummary, channelArg, pinnedInt, newVersion, newBody, actor.ID, store.FormatTime(now), art.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update artifact", err)
		}

		// Keep the artifact comment conversation's parent_conversation_id aligned with channel visibility.
		if art.ConversationID != "" && newChannelID != art.ChannelID {
			if _, err := tx.ExecContext(ctx,
				`UPDATE conversations SET parent_conversation_id = ? WHERE id = ?`,
				channelArg, art.ConversationID,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "sync artifact conversation channel", err)
			}
		}

		if contentChanged {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO artifact_revisions (id, artifact_id, version, title, summary, body_markdown, change_note, author_member_id, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				uuid.NewString(), art.ID, newVersion, newTitle, newSummary, newBody, strings.TrimSpace(in.ChangeNote), actor.ID, store.FormatTime(now),
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "insert artifact revision", err)
			}
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "artifact.updated", map[string]any{
			"artifact_id":     art.ID,
			"slug":            art.Slug,
			"channel_id":      newChannelID,
			"pinned":          newPinned,
			"current_version": newVersion,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		loaded, err := loadArtifactTx(ctx, tx, actor.SpaceID, art.ID, true)
		if err != nil {
			return err
		}
		updated = loaded
		return nil
	})
	if err != nil {
		return domain.Artifact{}, err
	}
	s.dispatchPostCommit(events, nil)
	return updated, nil
}

func (s *Service) DeleteArtifact(ctx context.Context, actor domain.Member, idOrSlug string, permanent bool) error {
	if permanent && actor.Kind != domain.MemberKindHuman {
		return domain.NewError(domain.CodePermissionDenied, "only human members can permanently delete an artifact")
	}
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		art, err := loadArtifactWithDeletedTx(ctx, tx, actor.SpaceID, idOrSlug, false, permanent)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, art); err != nil {
			return err
		}
		if actor.ID != art.CreatorMemberID && actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin {
			return domain.NewError(domain.CodePermissionDenied, "only the creator or space admin can delete an artifact")
		}
		if permanent {
			if _, err := tx.ExecContext(ctx, `DELETE FROM artifacts WHERE id = ?`, art.ID); err != nil {
				return domain.WrapError(domain.CodeInternal, "delete artifact", err)
			}
			if art.ConversationID != "" {
				if _, err := tx.ExecContext(ctx, `DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)`, art.ConversationID); err != nil {
					return domain.WrapError(domain.CodeInternal, "delete artifact comment attachments", err)
				}
				if _, err := tx.ExecContext(ctx, `DELETE FROM messages WHERE conversation_id = ?`, art.ConversationID); err != nil {
					return domain.WrapError(domain.CodeInternal, "delete artifact comments", err)
				}
				if _, err := tx.ExecContext(ctx, `DELETE FROM conversations WHERE id = ?`, art.ConversationID); err != nil {
					return domain.WrapError(domain.CodeInternal, "delete artifact conversation", err)
				}
			}
		} else {
			now := store.FormatTime(s.now())
			if _, err := tx.ExecContext(ctx,
				`UPDATE artifacts SET deleted_at = ?, deleted_by_member_id = ? WHERE id = ?`,
				now, actor.ID, art.ID,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "soft delete artifact", err)
			}
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "artifact.deleted", map[string]any{
			"artifact_id": art.ID,
			"slug":        art.Slug,
			"channel_id":  art.ChannelID,
			"permanent":   permanent,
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

func (s *Service) RestoreArtifact(ctx context.Context, actor domain.Member, idOrSlug string) (domain.Artifact, error) {
	if actor.Kind != domain.MemberKindHuman {
		return domain.Artifact{}, domain.NewError(domain.CodePermissionDenied, "only human members can restore an artifact")
	}
	var restored domain.Artifact
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		art, err := loadArtifactWithDeletedTx(ctx, tx, actor.SpaceID, idOrSlug, false, true)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, art); err != nil {
			return err
		}
		if actor.ID != art.CreatorMemberID && actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin {
			return domain.NewError(domain.CodePermissionDenied, "only the creator or space admin can restore an artifact")
		}
		if art.DeletedAt == nil {
			return domain.NewError(domain.CodeConflict, "artifact is not in trash")
		}

		slug := art.Slug
		var collision int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM artifacts WHERE space_id = ? AND lower(slug) = lower(?) AND deleted_at IS NULL AND id <> ?`,
			actor.SpaceID, slug, art.ID,
		).Scan(&collision); err != nil {
			return domain.WrapError(domain.CodeInternal, "check restored artifact slug", err)
		}
		if collision > 0 {
			base := slug
			if len(base) > 48 {
				base = strings.TrimRight(base[:48], "-_")
			}
			for suffix := 1; suffix < 100; suffix++ {
				cand := base + "-restored"
				if suffix > 1 {
					cand = fmt.Sprintf("%s-restored-%d", base, suffix)
				}
				var exists int
				if err := tx.QueryRowContext(ctx,
					`SELECT COUNT(*) FROM artifacts WHERE space_id = ? AND lower(slug) = lower(?) AND deleted_at IS NULL`,
					actor.SpaceID, cand,
				).Scan(&exists); err != nil {
					return domain.WrapError(domain.CodeInternal, "check restored artifact slug", err)
				}
				if exists == 0 {
					slug = cand
					break
				}
			}
		}

		now := store.FormatTime(s.now())
		if _, err := tx.ExecContext(ctx,
			`UPDATE artifacts SET deleted_at = NULL, deleted_by_member_id = NULL, slug = ?, updated_at = ? WHERE id = ?`,
			slug, now, art.ID,
		); err != nil {
			if store.IsUniqueViolation(err) {
				return domain.NewError(domain.CodeConflict, "artifact slug already exists")
			}
			return domain.WrapError(domain.CodeInternal, "restore artifact", err)
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "artifact.restored", map[string]any{
			"artifact_id": art.ID,
			"slug":        slug,
			"channel_id":  art.ChannelID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		loaded, err := loadArtifactTx(ctx, tx, actor.SpaceID, art.ID, true)
		if err != nil {
			return err
		}
		restored = loaded
		return nil
	})
	if err != nil {
		return domain.Artifact{}, err
	}
	s.dispatchPostCommit(events, nil)
	return restored, nil
}

func (s *Service) GetArtifact(ctx context.Context, viewer domain.Member, idOrSlug string) (domain.Artifact, error) {
	art, err := loadArtifactWithDeletedTx(ctx, s.store.ReadDB(), viewer.SpaceID, idOrSlug, true, viewer.Kind == domain.MemberKindHuman)
	if err != nil {
		return domain.Artifact{}, err
	}
	if err := canAccessArtifactTx(ctx, s.store.ReadDB(), viewer, art); err != nil {
		return domain.Artifact{}, err
	}
	return art, nil
}

func (s *Service) ListArtifacts(ctx context.Context, viewer domain.Member, filter ListArtifactsFilter) ([]domain.Artifact, error) {
	if filter.DeletedOnly && viewer.Kind != domain.MemberKindHuman {
		return nil, domain.NewError(domain.CodePermissionDenied, "only human members can view deleted artifacts")
	}
	args := []any{viewer.ID, viewer.ID, viewer.ID, viewer.SpaceID, string(viewer.Kind)}
	extra := ""
	if filter.DeletedOnly {
		extra += " AND a.deleted_at IS NOT NULL"
	} else {
		extra += " AND a.deleted_at IS NULL"
	}
	if filter.PinnedOnly && !filter.DeletedOnly {
		extra += " AND a.pinned = 1"
	}
	if filter.ChannelID != "" {
		extra += " AND a.channel_id = ?"
		args = append(args, filter.ChannelID)
	}
	if q := strings.TrimSpace(strings.ToLower(filter.Query)); q != "" {
		extra += " AND (instr(lower(a.title), ?) > 0 OR instr(lower(a.slug), ?) > 0 OR instr(lower(a.summary), ?) > 0 OR instr(lower(um.display_name), ?) > 0)"
		args = append(args, q, q, q, q)
	}
	orderBy := "a.pinned DESC, a.updated_at DESC"
	if filter.DeletedOnly {
		orderBy = "a.deleted_at DESC"
	}

	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT a.id, a.space_id, a.slug, a.title, a.summary, COALESCE(a.channel_id, ''), COALESCE(c.slug, ''),
		        COALESCE(a.conversation_id, ''), a.pinned, a.current_version,
		        a.creator_member_id, COALESCE(cm.display_name, ''), COALESCE(cm.kind, ''),
		        a.updated_by_member_id, COALESCE(um.display_name, ''), COALESCE(um.kind, ''),
		        COALESCE(a.deleted_at, ''), COALESCE(a.deleted_by_member_id, ''), COALESCE(dm.display_name, ''), COALESCE(dm.kind, ''),
		        COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = a.conversation_id AND m.deleted_at IS NULL), 0),
		        CASE WHEN a.conversation_id IS NOT NULL AND a.conversation_id <> '' THEN
		            COALESCE((
		                SELECT COUNT(*)
		                FROM messages m
		                LEFT JOIN conversation_states cs ON cs.conversation_id = a.conversation_id AND cs.member_id = ?
		                WHERE m.conversation_id = a.conversation_id
		                  AND m.seq > MAX(COALESCE(cs.read_seq, 0), COALESCE(cs.done_seq, 0))
		                  AND m.author_member_id <> ?
		                  AND m.deleted_at IS NULL
		            ), 0)
		        ELSE 0 END,
		        a.created_at, a.updated_at
		 FROM artifacts a
		 LEFT JOIN conversations c ON c.id = a.channel_id
		 LEFT JOIN conversation_members cmem ON cmem.conversation_id = c.id AND cmem.member_id = ?
		 LEFT JOIN members cm ON cm.id = a.creator_member_id
		 LEFT JOIN members um ON um.id = a.updated_by_member_id
		 LEFT JOIN members dm ON dm.id = a.deleted_by_member_id
		 WHERE a.space_id = ?
		   AND (a.channel_id IS NULL OR c.archived_at IS NULL)
		   AND (a.channel_id IS NULL OR (c.kind = 'public' AND ? = 'human') OR cmem.member_id IS NOT NULL)`+extra+`
		 ORDER BY `+orderBy,
		args...,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list artifacts", err)
	}
	defer rows.Close()

	out := make([]domain.Artifact, 0)
	for rows.Next() {
		var a domain.Artifact
		var pinnedInt int
		var cKind, uKind, dKind, createdAt, updatedAt, deletedAt string
		if err := rows.Scan(
			&a.ID, &a.SpaceID, &a.Slug, &a.Title, &a.Summary, &a.ChannelID, &a.ChannelSlug,
			&a.ConversationID, &pinnedInt, &a.CurrentVersion,
			&a.CreatorMemberID, &a.CreatorName, &cKind,
			&a.UpdatedByMemberID, &a.UpdatedByName, &uKind,
			&deletedAt, &a.DeletedByMemberID, &a.DeletedByName, &dKind,
			&a.MessageCount, &a.UnreadCount, &createdAt, &updatedAt,
		); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan artifact", err)
		}
		a.Pinned = pinnedInt == 1
		a.CreatorKind = domain.MemberKind(cKind)
		a.UpdatedByKind = domain.MemberKind(uKind)
		if deletedAt != "" {
			t := store.ParseTime(deletedAt)
			a.DeletedAt = &t
			a.DeletedByKind = domain.MemberKind(dKind)
		}
		a.CreatedAt = store.ParseTime(createdAt)
		a.UpdatedAt = store.ParseTime(updatedAt)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Service) ListArtifactRevisions(ctx context.Context, viewer domain.Member, idOrSlug string) ([]domain.ArtifactRevision, error) {
	art, err := loadArtifactWithDeletedTx(ctx, s.store.ReadDB(), viewer.SpaceID, idOrSlug, false, viewer.Kind == domain.MemberKindHuman)
	if err != nil {
		return nil, err
	}
	if err := canAccessArtifactTx(ctx, s.store.ReadDB(), viewer, art); err != nil {
		return nil, err
	}
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT r.id, r.artifact_id, r.version, r.title, r.summary, r.body_markdown, r.change_note,
		        r.author_member_id, COALESCE(m.display_name, ''), COALESCE(m.kind, ''), r.created_at
		 FROM artifact_revisions r
		 LEFT JOIN members m ON m.id = r.author_member_id
		 WHERE r.artifact_id = ?
		 ORDER BY r.version DESC`,
		art.ID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list artifact revisions", err)
	}
	defer rows.Close()

	revs := make([]domain.ArtifactRevision, 0)
	for rows.Next() {
		var r domain.ArtifactRevision
		var aKind, createdAt string
		if err := rows.Scan(
			&r.ID, &r.ArtifactID, &r.Version, &r.Title, &r.Summary, &r.BodyMarkdown, &r.ChangeNote,
			&r.AuthorMemberID, &r.AuthorName, &aKind, &createdAt,
		); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan artifact revision", err)
		}
		r.AuthorKind = domain.MemberKind(aKind)
		r.CreatedAt = store.ParseTime(createdAt)
		revs = append(revs, r)
	}
	return revs, rows.Err()
}

func (s *Service) GetArtifactRevision(ctx context.Context, viewer domain.Member, idOrSlug string, version int64) (domain.ArtifactRevision, error) {
	art, err := loadArtifactWithDeletedTx(ctx, s.store.ReadDB(), viewer.SpaceID, idOrSlug, false, viewer.Kind == domain.MemberKindHuman)
	if err != nil {
		return domain.ArtifactRevision{}, err
	}
	if err := canAccessArtifactTx(ctx, s.store.ReadDB(), viewer, art); err != nil {
		return domain.ArtifactRevision{}, err
	}
	var r domain.ArtifactRevision
	var aKind, createdAt string
	err = s.store.ReadDB().QueryRowContext(ctx,
		`SELECT r.id, r.artifact_id, r.version, r.title, r.summary, r.body_markdown, r.change_note,
		        r.author_member_id, COALESCE(m.display_name, ''), COALESCE(m.kind, ''), r.created_at
		 FROM artifact_revisions r
		 LEFT JOIN members m ON m.id = r.author_member_id
		 WHERE r.artifact_id = ? AND r.version = ?`,
		art.ID, version,
	).Scan(
		&r.ID, &r.ArtifactID, &r.Version, &r.Title, &r.Summary, &r.BodyMarkdown, &r.ChangeNote,
		&r.AuthorMemberID, &r.AuthorName, &aKind, &createdAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ArtifactRevision{}, domain.NewError(domain.CodeNotFound, "artifact revision not found")
	}
	if err != nil {
		return domain.ArtifactRevision{}, domain.WrapError(domain.CodeInternal, "query artifact revision", err)
	}
	r.AuthorKind = domain.MemberKind(aKind)
	r.CreatedAt = store.ParseTime(createdAt)
	return r, nil
}

func ensureArtifactConversationTx(ctx context.Context, tx *sql.Tx, art *domain.Artifact) (convMeta, bool, error) {
	if art.ConversationID != "" {
		c, err := loadConvMeta(ctx, tx, art.ConversationID)
		return c, false, err
	}
	now := time.Now().UTC()
	convID := uuid.NewString()
	var parentArg any
	if art.ChannelID != "" {
		parentArg = art.ChannelID
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO conversations (id, space_id, kind, parent_conversation_id, artifact_id, created_at)
		 VALUES (?, ?, 'artifact', ?, ?, ?)`,
		convID, art.SpaceID, parentArg, art.ID, store.FormatTime(now),
	); err != nil {
		return convMeta{}, false, domain.WrapError(domain.CodeInternal, "create artifact conversation", err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE artifacts SET conversation_id = ? WHERE id = ?`, convID, art.ID); err != nil {
		return convMeta{}, false, domain.WrapError(domain.CodeInternal, "link artifact conversation", err)
	}
	// Auto-follow the artifact creator and latest editor so comments wake them naturally.
	if art.CreatorMemberID != "" {
		_ = setFollowingTx(ctx, tx, convID, art.CreatorMemberID, true)
	}
	if art.UpdatedByMemberID != "" && art.UpdatedByMemberID != art.CreatorMemberID {
		_ = setFollowingTx(ctx, tx, convID, art.UpdatedByMemberID, true)
	}
	art.ConversationID = convID
	return convMeta{
		ID:                   convID,
		SpaceID:              art.SpaceID,
		Kind:                 domain.ConversationArtifact,
		ParentConversationID: art.ChannelID,
		ArtifactID:           art.ID,
		NextSeq:              1,
	}, true, nil
}

// EnsureArtifactConversation lazily materializes the artifact's comment conversation.
func (s *Service) EnsureArtifactConversation(ctx context.Context, actor domain.Member, idOrSlug string) (domain.Artifact, error) {
	var art domain.Artifact
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		loaded, err := loadArtifactTx(ctx, tx, actor.SpaceID, idOrSlug, false)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, loaded); err != nil {
			return err
		}
		if loaded.ChannelID != "" {
			chMeta, err := loadConvMeta(ctx, tx, loaded.ChannelID)
			if err != nil {
				return err
			}
			if err := checkNotArchived(ctx, tx, chMeta); err != nil {
				return err
			}
		}
		conv, created, err := ensureArtifactConversationTx(ctx, tx, &loaded)
		if err != nil {
			return err
		}
		if created {
			ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.created", map[string]any{
				"conversation_id":        conv.ID,
				"kind":                   "artifact",
				"parent_conversation_id": conv.ParentConversationID,
				"artifact_id":            loaded.ID,
			})
			if err != nil {
				return err
			}
			events = append(events, ev)
		}
		art = loaded
		return nil
	})
	if err != nil {
		return domain.Artifact{}, err
	}
	s.dispatchPostCommit(events, nil)
	return art, nil
}

// ShareArtifact posts an inline artifact_ref card into a target conversation (with optional intro text).
func (s *Service) ShareArtifact(ctx context.Context, actor domain.Member, idOrSlug, targetConvID, introBody string) (domain.Message, error) {
	var msg domain.Message
	var events []domain.SpaceEvent
	var wakes []wakeTarget

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		art, err := loadArtifactTx(ctx, tx, actor.SpaceID, idOrSlug, false)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, art); err != nil {
			return err
		}
		targetMeta, err := canAccessConversation(ctx, tx, actor, targetConvID)
		if err != nil {
			return err
		}
		if err := checkNotArchived(ctx, tx, targetMeta); err != nil {
			return err
		}
		// Never leak a private-channel artifact outside its own channel boundary.
		if art.ChannelID != "" {
			artCh, err := loadConvMeta(ctx, tx, art.ChannelID)
			if err != nil {
				return err
			}
			if artCh.Kind == domain.ConversationPrivate {
				targetBoundary, err := resolveVisibilityBoundary(ctx, tx, targetMeta)
				if err != nil {
					return err
				}
				if targetBoundary.ID != artCh.ID {
					return domain.NewError(domain.CodePermissionDenied, "cannot share a private channel artifact outside its channel")
				}
			}
		}

		payloadBytes, err := json.Marshal(domain.ArtifactRefPayload{
			ArtifactID:  art.ID,
			Slug:        art.Slug,
			Title:       art.Title,
			Summary:     art.Summary,
			Version:     art.CurrentVersion,
			ChannelSlug: art.ChannelSlug,
			Pinned:      art.Pinned,
		})
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "marshal artifact_ref payload", err)
		}

		body := strings.TrimSpace(introBody)
		mentionAll, mentionNames := parseMentionNames(body)
		mentionIDs, err := resolveMentionTargetsTx(ctx, tx, actor.SpaceID, mentionNames)
		if err != nil {
			return err
		}

		now := s.now()
		inserted, err := insertMessageAtTx(ctx, tx, targetMeta.ID, actor, domain.MessageKindText, body, domain.ActionArtifactRef, string(payloadBytes), mentionAll, mentionIDs, now)
		if err != nil {
			return err
		}
		msg = inserted

		if err := advanceReadSeqTx(ctx, tx, targetMeta.ID, actor.ID, msg.Seq); err != nil {
			return err
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        targetMeta.ID,
			"parent_conversation_id": targetMeta.ParentConversationID,
			"root_message_id":        targetMeta.RootMessageID,
			"task_id":                targetMeta.TaskID,
			"artifact_id":            targetMeta.ArtifactID,
			"seq":                    msg.Seq,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		taskTerminal, err := isTaskTerminalTx(ctx, tx, targetMeta)
		if err != nil {
			return err
		}
		policy := wakePolicy{taskTerminal: taskTerminal}
		if targetMeta.Kind == domain.ConversationDM {
			if actor.Kind == domain.MemberKindAgent {
				isA2A, err := isAgentToAgentDM(ctx, tx, targetMeta.ID)
				if err != nil {
					return err
				}
				if isA2A {
					dmRecentCount, err := recentDMTextCount(ctx, tx, targetMeta.ID, now.Add(-DefaultAgentDMWindow))
					if err != nil {
						return err
					}
					policy.dmLimited = dmRecentCount >= DefaultAgentDMWindowLimit
				}
			}
		} else {
			streak, err := consecutiveAgentTextCount(ctx, tx, targetMeta.ID, DefaultAgentHardChainLimit)
			if err != nil {
				return err
			}
			policy.softPaused = streak >= DefaultAgentChainLimit
			policy.hardPaused = streak >= DefaultAgentHardChainLimit
		}
		outcome, err := computeAgentWakesTx(ctx, tx, targetMeta, actor.ID, mentionAll, mentionIDs, policy)
		if err != nil {
			return err
		}
		wakes = append(wakes, outcome.wakes...)
		return nil
	})
	if err != nil {
		return domain.Message{}, err
	}
	s.dispatchPostCommit(events, wakes)
	return msg, nil
}

func applyArtifactEdits(body string, edits []domain.ArtifactEdit, currentVersion int64) (string, error) {
	out := body
	for i, ed := range edits {
		if ed.OldText == "" {
			return "", domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("edit[%d]: old_text is required", i))
		}
		count := strings.Count(out, ed.OldText)
		if count == 0 {
			return "", domain.NewError(domain.CodeConflict, fmt.Sprintf("edit[%d]: old_text not found in artifact v%d", i, currentVersion))
		}
		if count > 1 && !ed.ReplaceAll {
			return "", domain.NewError(domain.CodeConflict, fmt.Sprintf("edit[%d]: old_text matched %d times; include more surrounding context or set replace_all=true", i, count))
		}
		if ed.ReplaceAll {
			out = strings.ReplaceAll(out, ed.OldText, ed.NewText)
		} else {
			out = strings.Replace(out, ed.OldText, ed.NewText, 1)
		}
	}
	return out, nil
}

const annotationContextRunes = 32

func deriveAnnotationContext(body, quote, prefix, suffix string) (string, string) {
	p := trimRunesLeft(prefix, annotationContextRunes)
	s := trimRunesRight(suffix, annotationContextRunes)
	if p != "" || s != "" || quote == "" {
		return p, s
	}
	idx := strings.Index(body, quote)
	if idx < 0 {
		return "", ""
	}
	before := []rune(body[:idx])
	if len(before) > annotationContextRunes {
		before = before[len(before)-annotationContextRunes:]
	}
	after := []rune(body[idx+len(quote):])
	if len(after) > annotationContextRunes {
		after = after[:annotationContextRunes]
	}
	return string(before), string(after)
}

func trimRunesLeft(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[len(r)-maxRunes:])
}

func trimRunesRight(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes])
}

func annotationAnchoredInBody(body string, p domain.ArtifactAnnotationPayload) bool {
	if strings.TrimSpace(p.Quote) == "" {
		return false
	}
	if strings.Contains(body, p.Quote) {
		return true
	}
	// Tolerate whitespace normalization differences between rendered DOM text and raw Markdown.
	normBody := collapseWhitespace(body)
	normQuote := collapseWhitespace(p.Quote)
	return normQuote != "" && strings.Contains(normBody, normQuote)
}

func collapseWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// CreateArtifactAnnotation posts an inline-anchored comment message into the artifact's conversation.
func (s *Service) CreateArtifactAnnotation(ctx context.Context, actor domain.Member, idOrSlug string, in CreateArtifactAnnotationInput) (domain.Message, error) {
	quote := strings.TrimSpace(in.Quote)
	if quote == "" {
		return domain.Message{}, domain.NewError(domain.CodeInvalidArgument, "annotation quote is required")
	}
	if len([]rune(quote)) > 2000 {
		return domain.Message{}, domain.NewError(domain.CodeInvalidArgument, "annotation quote must be at most 2000 characters")
	}
	body := strings.TrimSpace(in.BodyMarkdown)
	if body == "" {
		return domain.Message{}, domain.NewError(domain.CodeInvalidArgument, "annotation body_markdown is required")
	}

	var msg domain.Message
	var events []domain.SpaceEvent
	var wakes []wakeTarget

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		art, err := loadArtifactTx(ctx, tx, actor.SpaceID, idOrSlug, true)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, art); err != nil {
			return err
		}
		if art.ChannelID != "" {
			chMeta, err := loadConvMeta(ctx, tx, art.ChannelID)
			if err != nil {
				return err
			}
			if err := checkNotArchived(ctx, tx, chMeta); err != nil {
				return err
			}
		}

		conv, created, err := ensureArtifactConversationTx(ctx, tx, &art)
		if err != nil {
			return err
		}
		if created {
			ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.created", map[string]any{
				"conversation_id":        conv.ID,
				"kind":                   "artifact",
				"parent_conversation_id": conv.ParentConversationID,
				"artifact_id":            art.ID,
			})
			if err != nil {
				return err
			}
			events = append(events, ev)
		}

		prefix, suffix := deriveAnnotationContext(art.BodyMarkdown, quote, in.Prefix, in.Suffix)
		payloadBytes, err := json.Marshal(domain.ArtifactAnnotationPayload{
			Quote:   quote,
			Prefix:  prefix,
			Suffix:  suffix,
			Version: art.CurrentVersion,
		})
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "marshal artifact_annotation payload", err)
		}

		mentionAll, mentionNames := parseMentionNames(body)
		mentionIDs, err := resolveMentionTargetsTx(ctx, tx, actor.SpaceID, mentionNames)
		if err != nil {
			return err
		}

		now := s.now()
		inserted, err := insertMessageAtTx(ctx, tx, conv.ID, actor, domain.MessageKindText, body, domain.ActionArtifactAnnotation, string(payloadBytes), mentionAll, mentionIDs, now)
		if err != nil {
			return err
		}
		msg = inserted

		_ = setFollowingTx(ctx, tx, conv.ID, actor.ID, true)
		if err := advanceReadSeqTx(ctx, tx, conv.ID, actor.ID, msg.Seq); err != nil {
			return err
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        conv.ID,
			"parent_conversation_id": conv.ParentConversationID,
			"artifact_id":            art.ID,
			"seq":                    msg.Seq,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		streak, err := consecutiveAgentTextCount(ctx, tx, conv.ID, DefaultAgentHardChainLimit)
		if err != nil {
			return err
		}
		policy := wakePolicy{
			softPaused: streak >= DefaultAgentChainLimit,
			hardPaused: streak >= DefaultAgentHardChainLimit,
		}
		outcome, err := computeAgentWakesTx(ctx, tx, conv, actor.ID, mentionAll, mentionIDs, policy)
		if err != nil {
			return err
		}
		wakes = append(wakes, outcome.wakes...)
		return nil
	})
	if err != nil {
		return domain.Message{}, err
	}
	s.dispatchPostCommit(events, wakes)
	return msg, nil
}

// ResolveArtifactAnnotation marks an inline annotation message as resolved or reopened.
func (s *Service) ResolveArtifactAnnotation(ctx context.Context, actor domain.Member, idOrSlug, messageID string, resolved bool) (domain.Message, error) {
	var msg domain.Message
	var events []domain.SpaceEvent

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		art, err := loadArtifactTx(ctx, tx, actor.SpaceID, idOrSlug, false)
		if err != nil {
			return err
		}
		if err := canAccessArtifactTx(ctx, tx, actor, art); err != nil {
			return err
		}
		if art.ChannelID != "" {
			chMeta, err := loadConvMeta(ctx, tx, art.ChannelID)
			if err != nil {
				return err
			}
			if err := checkNotArchived(ctx, tx, chMeta); err != nil {
				return err
			}
		}
		if art.ConversationID == "" {
			return domain.NewError(domain.CodeNotFound, "annotation not found")
		}

		var m domain.Message
		var authorKind, kind, actionKind, createdAt string
		var editedAt sql.NullString
		err = tx.QueryRowContext(ctx,
			`SELECT m.id, m.space_id, m.conversation_id, m.seq, m.author_member_id,
			        COALESCE(mem.display_name, ''), COALESCE(mem.kind, ''),
			        m.kind, m.body_markdown, COALESCE(m.action_kind, ''), m.payload_json,
			        m.created_at, m.edited_at
			 FROM messages m
			 LEFT JOIN members mem ON mem.id = m.author_member_id
			 WHERE m.id = ? AND m.conversation_id = ? AND m.deleted_at IS NULL`,
			messageID, art.ConversationID,
		).Scan(
			&m.ID, &m.SpaceID, &m.ConversationID, &m.Seq, &m.AuthorMemberID,
			&m.AuthorName, &authorKind,
			&kind, &m.BodyMarkdown, &actionKind, &m.PayloadJSON,
			&createdAt, &editedAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NewError(domain.CodeNotFound, "annotation not found")
		}
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "query annotation message", err)
		}
		if domain.ActionKind(actionKind) != domain.ActionArtifactAnnotation {
			return domain.NewError(domain.CodeInvalidArgument, "message is not an artifact annotation")
		}

		var payload domain.ArtifactAnnotationPayload
		if err := json.Unmarshal([]byte(m.PayloadJSON), &payload); err != nil {
			return domain.WrapError(domain.CodeInternal, "decode annotation payload", err)
		}

		now := s.now()
		payload.Resolved = resolved
		if resolved {
			payload.ResolvedByMemberID = actor.ID
			payload.ResolvedByName = actor.DisplayName
			payload.ResolvedAt = &now
		} else {
			payload.ResolvedByMemberID = ""
			payload.ResolvedByName = ""
			payload.ResolvedAt = nil
		}

		payloadBytes, err := json.Marshal(payload)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "marshal annotation payload", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE messages SET payload_json = ? WHERE id = ?`,
			string(payloadBytes), m.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update annotation payload", err)
		}

		m.AuthorKind = domain.MemberKind(authorKind)
		m.Kind = domain.MessageKind(kind)
		m.ActionKind = domain.ActionKind(actionKind)
		m.PayloadJSON = string(payloadBytes)
		m.CreatedAt = store.ParseTime(createdAt)
		if editedAt.Valid && editedAt.String != "" {
			t := store.ParseTime(editedAt.String)
			m.EditedAt = &t
		}
		msg = m

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.updated", map[string]any{
			"message_id":      m.ID,
			"conversation_id": art.ConversationID,
			"artifact_id":     art.ID,
			"seq":             m.Seq,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Message{}, err
	}
	s.dispatchPostCommit(events, nil)
	return msg, nil
}

// ListArtifactAnnotations returns structured inline annotations on an artifact, filtered by status ("open", "resolved", or "all").
func (s *Service) ListArtifactAnnotations(ctx context.Context, viewer domain.Member, idOrSlug, status string) (ListArtifactAnnotationsResult, error) {
	status = strings.ToLower(strings.TrimSpace(status))
	if status == "" {
		status = "all"
	}
	if status != "all" && status != "open" && status != "resolved" {
		return ListArtifactAnnotationsResult{}, domain.NewError(domain.CodeInvalidArgument, "status must be open, resolved, or all")
	}

	art, err := loadArtifactWithDeletedTx(ctx, s.store.ReadDB(), viewer.SpaceID, idOrSlug, true, viewer.Kind == domain.MemberKindHuman)
	if err != nil {
		return ListArtifactAnnotationsResult{}, err
	}
	if err := canAccessArtifactTx(ctx, s.store.ReadDB(), viewer, art); err != nil {
		return ListArtifactAnnotationsResult{}, err
	}

	res := ListArtifactAnnotationsResult{
		ArtifactID:     art.ID,
		Slug:           art.Slug,
		CurrentVersion: art.CurrentVersion,
		Annotations:    make([]domain.ArtifactAnnotation, 0),
	}
	if art.ConversationID == "" {
		return res, nil
	}

	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT m.id, m.seq, m.author_member_id, COALESCE(mem.display_name, ''), COALESCE(mem.kind, ''),
		        m.body_markdown, m.payload_json, m.created_at
		 FROM messages m
		 LEFT JOIN members mem ON mem.id = m.author_member_id
		 WHERE m.conversation_id = ? AND m.action_kind = ? AND m.deleted_at IS NULL
		 ORDER BY m.seq ASC`,
		art.ConversationID, string(domain.ActionArtifactAnnotation),
	)
	if err != nil {
		return ListArtifactAnnotationsResult{}, domain.WrapError(domain.CodeInternal, "list artifact annotations", err)
	}
	defer rows.Close()

	for rows.Next() {
		var item domain.ArtifactAnnotation
		var authorKind, payloadJSON, createdAt string
		if err := rows.Scan(
			&item.MessageID, &item.Seq, &item.AuthorID, &item.AuthorName, &authorKind,
			&item.Body, &payloadJSON, &createdAt,
		); err != nil {
			return ListArtifactAnnotationsResult{}, domain.WrapError(domain.CodeInternal, "scan artifact annotation", err)
		}
		var payload domain.ArtifactAnnotationPayload
		if err := json.Unmarshal([]byte(payloadJSON), &payload); err != nil {
			continue
		}
		item.AuthorKind = domain.MemberKind(authorKind)
		item.CreatedAt = store.ParseTime(createdAt)
		item.Annotation = payload
		item.Anchored = annotationAnchoredInBody(art.BodyMarkdown, payload)

		if payload.Resolved {
			res.ResolvedCount++
		} else {
			res.OpenCount++
		}
		if status == "open" && payload.Resolved {
			continue
		}
		if status == "resolved" && !payload.Resolved {
			continue
		}
		res.Annotations = append(res.Annotations, item)
	}
	if err := rows.Err(); err != nil {
		return ListArtifactAnnotationsResult{}, err
	}
	return res, nil
}
