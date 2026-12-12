package app

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

type CreateChannelInput struct {
	Slug                 string
	Kind                 domain.ConversationKind // public or private
	Topic                string
	MemberIDs            []string
	SourceConversationID string
}

func (s *Service) CreateChannel(ctx context.Context, actor domain.Member, in CreateChannelInput) (domain.Conversation, error) {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermChannelCreate)
	if err != nil {
		return domain.Conversation{}, err
	}
	if !ok {
		return domain.Conversation{}, domain.NewError(domain.CodePermissionDenied, "missing channel.create permission")
	}
	if err := domain.ValidateChannelSlug(in.Slug); err != nil {
		return domain.Conversation{}, err
	}
	if in.Kind != domain.ConversationPublic && in.Kind != domain.ConversationPrivate {
		return domain.Conversation{}, domain.NewError(domain.CodeInvalidArgument, "channel kind must be public or private")
	}

	now := time.Now().UTC()
	conv := domain.Conversation{
		ID:          uuid.NewString(),
		SpaceID:     actor.SpaceID,
		Kind:        in.Kind,
		Slug:        in.Slug,
		Topic:       strings.TrimSpace(in.Topic),
		NextSeq:     1,
		CreatedAt:   now,
		NotifyLevel: defaultNotifyLevel(actor.Kind, in.Kind, in.Slug),
	}
	var events []domain.SpaceEvent

	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO conversations (id, space_id, kind, slug, topic, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			conv.ID, conv.SpaceID, string(conv.Kind), conv.Slug, conv.Topic, store.FormatTime(now),
		); err != nil {
			if store.IsUniqueViolation(err) {
				return domain.NewError(domain.CodeConflict, "channel slug already exists")
			}
			return domain.WrapError(domain.CodeInternal, "insert channel", err)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE conversations SET previous_slug = '' WHERE space_id = ? AND previous_slug = ? AND id <> ?`,
			actor.SpaceID, conv.Slug, conv.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "clear stale previous slug", err)
		}

		membersToAdd := make(map[string]struct{})
		membersToAdd[actor.ID] = struct{}{}
		for _, mid := range in.MemberIDs {
			if mid != "" {
				membersToAdd[mid] = struct{}{}
			}
		}
		for mid := range membersToAdd {
			m, err := loadMember(ctx, tx, mid)
			if err != nil || m.SpaceID != actor.SpaceID || m.RetiredAt != nil {
				return domain.NewError(domain.CodeInvalidArgument, "invalid channel member")
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT OR IGNORE INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
				conv.ID, actor.SpaceID, mid, store.FormatTime(now),
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "add channel member", err)
			}
		}

		if in.SourceConversationID != "" {
			if _, err := canAccessConversation(ctx, tx, actor, in.SourceConversationID); err != nil {
				return err
			}
			_, ev, err := insertActionMessageTx(ctx, tx, actor, in.SourceConversationID, domain.ActionChannelCreated, map[string]any{
				"channel_id": conv.ID,
				"slug":       conv.Slug,
				"kind":       conv.Kind,
			})
			if err != nil {
				return err
			}
			events = append(events, ev)
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.created", map[string]any{
			"conversation_id": conv.ID,
			"kind":            conv.Kind,
			"slug":            conv.Slug,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Conversation{}, err
	}
	s.dispatchPostCommit(events, nil)
	return conv, nil
}

func (s *Service) InviteToChannel(ctx context.Context, actor domain.Member, channelID, targetMemberID string) error {
	ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermChannelManageMembers)
	if err != nil {
		return err
	}
	if !ok {
		return domain.NewError(domain.CodePermissionDenied, "missing channel.manage_members permission")
	}
	var events []domain.SpaceEvent
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		c, err := canAccessConversation(ctx, tx, actor, channelID)
		if err != nil {
			return err
		}
		if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "can only invite to public or private channels")
		}
		if err := checkNotArchived(ctx, tx, c); err != nil {
			return err
		}
		target, err := loadMember(ctx, tx, targetMemberID)
		if err != nil || target.SpaceID != actor.SpaceID || target.RetiredAt != nil {
			return domain.NewError(domain.CodeNotFound, "target member not found")
		}
		res, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
			c.ID, actor.SpaceID, target.ID, store.FormatTime(time.Now().UTC()),
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "invite member", err)
		}
		if rows, _ := res.RowsAffected(); rows > 0 {
			_, evMsg, err := insertActionMessageTx(ctx, tx, actor, c.ID, domain.ActionChannelMemberJoined, map[string]any{
				"channel_id":   c.ID,
				"slug":         c.Slug,
				"member_id":    target.ID,
				"display_name": target.DisplayName,
				"self":         actor.ID == target.ID,
			})
			if err != nil {
				return err
			}
			events = append(events, evMsg)
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.members_changed", map[string]any{
			"conversation_id": c.ID,
			"member_id":       target.ID,
			"action":          "joined",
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

func (s *Service) RemoveFromChannel(ctx context.Context, actor domain.Member, channelID, targetMemberID string) error {
	if actor.ID != targetMemberID {
		ok, err := hasPermission(ctx, s.store.ReadDB(), actor, domain.PermChannelManageMembers)
		if err != nil {
			return err
		}
		if !ok {
			return domain.NewError(domain.CodePermissionDenied, "missing channel.manage_members permission")
		}
	}
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		c, err := canAccessConversation(ctx, tx, actor, channelID)
		if err != nil {
			return err
		}
		if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "can only remove members from channels")
		}
		if err := checkNotArchived(ctx, tx, c); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM conversation_members WHERE conversation_id = ? AND member_id = ?`,
			c.ID, targetMemberID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "remove member", err)
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.members_changed", map[string]any{
			"conversation_id": c.ID,
			"member_id":       targetMemberID,
			"action":          "removed",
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

// ListConversationMembers lists explicit members of the conversation. Threads and tasks inherit
// their parent's membership roster.
func (s *Service) ListConversationMembers(ctx context.Context, viewer domain.Member, convID string) ([]domain.Member, error) {
	c, err := canAccessConversation(ctx, s.store.ReadDB(), viewer, convID)
	if err != nil {
		return nil, err
	}
	boundary, err := resolveVisibilityBoundary(ctx, s.store.ReadDB(), c)
	if err != nil {
		return nil, err
	}
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT m.id, m.space_id, m.kind, m.display_name, m.access_level, COALESCE(cs.notify_level, '')
		 FROM members m
		 JOIN conversation_members cm ON cm.conversation_id = ? AND cm.member_id = m.id
		 LEFT JOIN conversation_states cs ON cs.conversation_id = ? AND cs.member_id = m.id
		 WHERE m.space_id = ? AND m.retired_at IS NULL
		 ORDER BY m.kind ASC, lower(m.display_name) ASC`,
		boundary.ID, boundary.ID, boundary.SpaceID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list conversation members", err)
	}
	defer rows.Close()

	members := make([]domain.Member, 0)
	for rows.Next() {
		var m domain.Member
		var kind, access, notify string
		if err := rows.Scan(&m.ID, &m.SpaceID, &kind, &m.DisplayName, &access, &notify); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan conversation member", err)
		}
		m.Kind = domain.MemberKind(kind)
		m.AccessLevel = domain.AccessLevel(access)
		if boundary.Kind == domain.ConversationPublic || boundary.Kind == domain.ConversationPrivate {
			if notify != "" {
				m.NotifyLevel = domain.NotifyLevel(notify)
			} else {
				m.NotifyLevel = defaultNotifyLevel(m.Kind, boundary.Kind, boundary.Slug)
			}
		}
		members = append(members, m)
	}
	return members, rows.Err()
}

func (s *Service) GetOrCreateDM(ctx context.Context, actor domain.Member, peerMemberID string) (domain.Conversation, error) {
	if peerMemberID == "" || peerMemberID == actor.ID {
		return domain.Conversation{}, domain.NewError(domain.CodeInvalidArgument, "peer_member_id must be another member")
	}
	var conv domain.Conversation
	var events []domain.SpaceEvent

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		peer, err := loadMember(ctx, tx, peerMemberID)
		if err != nil {
			return err
		}
		if peer.SpaceID != actor.SpaceID || peer.RetiredAt != nil {
			return domain.NewError(domain.CodeNotFound, "peer member not found")
		}

		// Find existing DM shared by exactly actor and peer.
		var existingID, createdAt string
		var nextSeq int64
		err = tx.QueryRowContext(ctx,
			`SELECT c.id, c.next_seq, c.created_at
			 FROM conversations c
			 JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.member_id = ?
			 JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.member_id = ?
			 WHERE c.space_id = ? AND c.kind = 'dm'
			 LIMIT 1`,
			actor.ID, peer.ID, actor.SpaceID,
		).Scan(&existingID, &nextSeq, &createdAt)
		if err == nil {
			conv = domain.Conversation{
				ID:              existingID,
				SpaceID:         actor.SpaceID,
				Kind:            domain.ConversationDM,
				NextSeq:         nextSeq,
				CreatedAt:       store.ParseTime(createdAt),
				PeerMemberID:    peer.ID,
				PeerDisplayName: peer.DisplayName,
				PeerKind:        peer.Kind,
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return domain.WrapError(domain.CodeInternal, "query dm", err)
		}

		now := time.Now().UTC()
		dmID := uuid.NewString()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO conversations (id, space_id, kind, created_at) VALUES (?, ?, 'dm', ?)`,
			dmID, actor.SpaceID, store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert dm", err)
		}
		for _, mid := range []string{actor.ID, peer.ID} {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
				dmID, actor.SpaceID, mid, store.FormatTime(now),
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "insert dm member", err)
			}
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.created", map[string]any{
			"conversation_id": dmID,
			"kind":            "dm",
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		conv = domain.Conversation{
			ID:              dmID,
			SpaceID:         actor.SpaceID,
			Kind:            domain.ConversationDM,
			NextSeq:         1,
			CreatedAt:       now,
			PeerMemberID:    peer.ID,
			PeerDisplayName: peer.DisplayName,
			PeerKind:        peer.Kind,
		}
		return nil
	})
	if err != nil {
		return domain.Conversation{}, err
	}
	s.dispatchPostCommit(events, nil)
	return conv, nil
}

func (s *Service) ListConversations(ctx context.Context, viewer domain.Member) ([]domain.Conversation, error) {
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT c.id, c.space_id, c.kind, COALESCE(c.slug, ''), COALESCE(c.previous_slug, ''), c.topic, c.next_seq, c.created_at,
		        COALESCE(cs.read_seq, 0), COALESCE(cs.notify_level, ''), COALESCE(cs.following, 0), COALESCE(cs.pinned, 0),
		        COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.seq > COALESCE(cs.read_seq, 0) AND m.author_member_id <> ? AND m.deleted_at IS NULL), 0),
		        COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.seq > COALESCE(cs.read_seq, 0) AND m.author_member_id <> ? AND m.deleted_at IS NULL AND (m.mention_all = 1 OR EXISTS (SELECT 1 FROM message_mentions mm WHERE mm.message_id = m.id AND mm.member_id = ?))), 0),
		        COALESCE(peer.id, ''), COALESCE(peer.display_name, ''), COALESCE(peer.kind, ''), COALESCE(pa.runtime_state, '')
		 FROM conversations c
		 LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.member_id = ?
		 LEFT JOIN conversation_states cs ON cs.conversation_id = c.id AND cs.member_id = ?
		 LEFT JOIN conversation_members pcm ON c.kind = 'dm' AND pcm.conversation_id = c.id AND pcm.member_id <> ?
		 LEFT JOIN members peer ON peer.id = pcm.member_id
		 LEFT JOIN agents pa ON pa.member_id = peer.id
		 WHERE c.space_id = ?
		   AND c.archived_at IS NULL
		   AND (
		       (c.kind = 'public' AND ? = 'human')
		       OR (c.kind IN ('public', 'private', 'dm') AND cm.member_id IS NOT NULL)
		   )
		 ORDER BY CASE WHEN c.kind IN ('public', 'private') THEN 0 ELSE 1 END,
		          CASE WHEN c.kind IN ('public', 'private') THEN COALESCE(cs.pinned, 0) ELSE 0 END DESC,
		          COALESCE(cs.pinned_at, '') ASC,
		          CASE c.kind WHEN 'public' THEN 0 WHEN 'private' THEN 1 ELSE 2 END,
		          lower(COALESCE(c.slug, peer.display_name, '')) ASC`,
		viewer.ID, viewer.ID, viewer.ID, viewer.ID, viewer.ID, viewer.ID, viewer.SpaceID, string(viewer.Kind),
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list conversations", err)
	}
	defer rows.Close()

	out := make([]domain.Conversation, 0)
	for rows.Next() {
		var c domain.Conversation
		var kind, createdAt, notify, peerKind, peerRT string
		var following, pinned int
		if err := rows.Scan(
			&c.ID, &c.SpaceID, &kind, &c.Slug, &c.PreviousSlug, &c.Topic, &c.NextSeq, &createdAt,
			&c.ReadSeq, &notify, &following, &pinned, &c.UnreadCount, &c.MentionCount,
			&c.PeerMemberID, &c.PeerDisplayName, &peerKind, &peerRT,
		); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan conversation", err)
		}
		c.Kind = domain.ConversationKind(kind)
		c.CreatedAt = store.ParseTime(createdAt)
		if notify != "" {
			c.NotifyLevel = domain.NotifyLevel(notify)
		} else {
			c.NotifyLevel = defaultNotifyLevel(viewer.Kind, c.Kind, c.Slug)
		}
		c.Following = following == 1
		c.Pinned = pinned == 1
		c.PeerKind = domain.MemberKind(peerKind)
		c.PeerRuntime = domain.RuntimeState(peerRT)
		out = append(out, c)
	}
	return out, rows.Err()
}

// ListAgentConversations is the Agent view of `sumi conversations`: visible channels and DMs plus
// the threads and task conversations the agent follows, each carrying its CLI target.
func (s *Service) ListAgentConversations(ctx context.Context, viewer domain.Member) ([]domain.Conversation, error) {
	convs, err := s.ListConversations(ctx, viewer)
	if err != nil {
		return nil, err
	}
	targets := make(map[string]string, len(convs))
	for i := range convs {
		c := &convs[i]
		c.Target = inboxTarget(c.Kind, c.ID, c.Slug, c.PeerDisplayName, 0, "")
		targets[c.ID] = c.Target
	}
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT c.id, c.space_id, c.kind, COALESCE(c.topic, ''), COALESCE(c.parent_conversation_id, ''), COALESCE(c.root_message_id, ''),
		        COALESCE(c.task_id, ''), COALESCE(t.number, 0), COALESCE(c.artifact_id, ''), COALESCE(art.slug, ''), c.next_seq, c.created_at, cs.read_seq, cs.notify_level,
		        COALESCE((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.seq > cs.read_seq AND m.author_member_id <> ? AND m.deleted_at IS NULL), 0),
		        COALESCE((SELECT COUNT(*) FROM message_mentions mm WHERE mm.conversation_id = c.id AND mm.member_id = ? AND mm.seq > cs.read_seq), 0)
		 FROM conversation_states cs
		 JOIN conversations c ON c.id = cs.conversation_id
		 LEFT JOIN tasks t ON t.id = c.task_id
		 LEFT JOIN artifacts art ON art.id = c.artifact_id
		 WHERE cs.member_id = ? AND cs.following = 1 AND c.space_id = ? AND c.kind IN ('thread', 'task', 'artifact') AND c.archived_at IS NULL
		   AND (c.kind <> 'task' OR COALESCE(t.status, '') NOT IN ('done', 'closed'))
		   AND (c.kind <> 'artifact' OR art.deleted_at IS NULL)
		 ORDER BY c.created_at ASC`,
		viewer.ID, viewer.ID, viewer.ID, viewer.SpaceID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list followed conversations", err)
	}
	var followed []domain.Conversation
	for rows.Next() {
		var c domain.Conversation
		var kind, createdAt, notify, artSlug string
		var taskNumber int64
		if err := rows.Scan(&c.ID, &c.SpaceID, &kind, &c.Topic, &c.ParentConversationID, &c.RootMessageID, &c.TaskID, &taskNumber,
			&c.ArtifactID, &artSlug, &c.NextSeq, &createdAt, &c.ReadSeq, &notify, &c.UnreadCount, &c.MentionCount); err != nil {
			_ = rows.Close()
			return nil, domain.WrapError(domain.CodeInternal, "scan followed conversation", err)
		}
		c.Kind = domain.ConversationKind(kind)
		c.CreatedAt = store.ParseTime(createdAt)
		if notify != "" {
			c.NotifyLevel = domain.NotifyLevel(notify)
		} else {
			c.NotifyLevel = defaultNotifyLevel(viewer.Kind, c.Kind, c.Slug)
		}
		c.Following = true
		c.Target = inboxTarget(c.Kind, c.ID, "", "", taskNumber, artSlug)
		followed = append(followed, c)
	}
	if err := rows.Close(); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list followed conversations", err)
	}
	for _, c := range followed {
		// Following survives losing access (e.g. removed from a private channel); re-check visibility.
		parent, ok := targets[c.ParentConversationID]
		if !ok {
			continue
		}
		c.ParentTarget = parent
		convs = append(convs, c)
	}
	return convs, nil
}

type UpdateChannelInput struct {
	Slug  *string
	Kind  *domain.ConversationKind
	Topic *string
}

// UpdateChannel updates a channel's slug, visibility (public/private), or topic.
// #general cannot be renamed or made private; archived channels are read-only.
func (s *Service) UpdateChannel(ctx context.Context, actor domain.Member, channelID string, in UpdateChannelInput) (domain.Conversation, error) {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.Conversation{}, domain.NewError(domain.CodePermissionDenied, "only owners and admins can update channels")
	}
	var conv domain.Conversation
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		c, err := loadConvMeta(ctx, tx, channelID)
		if err != nil {
			return err
		}
		if c.SpaceID != actor.SpaceID {
			return domain.NewError(domain.CodePermissionDenied, "conversation belongs to another space")
		}
		if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "only public or private channels can be updated")
		}
		if c.ArchivedAt != nil {
			return domain.NewError(domain.CodeConflict, "archived channel cannot be updated")
		}
		var curTopic, curPrevSlug string
		if err := tx.QueryRowContext(ctx, `SELECT topic, COALESCE(previous_slug, '') FROM conversations WHERE id = ?`, c.ID).Scan(&curTopic, &curPrevSlug); err != nil {
			return domain.WrapError(domain.CodeInternal, "load channel metadata", err)
		}

		nextSlug := c.Slug
		if in.Slug != nil {
			if c.Slug == "general" && *in.Slug != "general" {
				return domain.NewError(domain.CodeInvalidArgument, "cannot rename #general")
			}
			if err := domain.ValidateChannelSlug(*in.Slug); err != nil {
				return err
			}
			nextSlug = *in.Slug
		}

		nextKind := c.Kind
		if in.Kind != nil {
			if *in.Kind != domain.ConversationPublic && *in.Kind != domain.ConversationPrivate {
				return domain.NewError(domain.CodeInvalidArgument, "channel kind must be public or private")
			}
			if c.Slug == "general" && *in.Kind == domain.ConversationPrivate {
				return domain.NewError(domain.CodeInvalidArgument, "#general must remain public")
			}
			nextKind = *in.Kind
		}

		nextTopic := curTopic
		if in.Topic != nil {
			nextTopic = strings.TrimSpace(*in.Topic)
		}

		renamed := nextSlug != c.Slug
		nextPrevSlug := curPrevSlug
		nextSeq := c.NextSeq

		if renamed || nextKind != c.Kind || nextTopic != curTopic {
			if renamed {
				nextPrevSlug = c.Slug
				if _, err := tx.ExecContext(ctx,
					`UPDATE conversations SET previous_slug = '' WHERE space_id = ? AND previous_slug IN (?, ?) AND id <> ?`,
					actor.SpaceID, nextSlug, c.Slug, c.ID,
				); err != nil {
					return domain.WrapError(domain.CodeInternal, "clear stale previous slug", err)
				}
			}
			if _, err := tx.ExecContext(ctx,
				`UPDATE conversations SET slug = ?, previous_slug = ?, kind = ?, topic = ? WHERE id = ?`,
				nextSlug, nextPrevSlug, string(nextKind), nextTopic, c.ID,
			); err != nil {
				if store.IsUniqueViolation(err) {
					return domain.NewError(domain.CodeConflict, "channel slug already exists")
				}
				return domain.WrapError(domain.CodeInternal, "update channel", err)
			}
			if renamed {
				msg, evMsg, err := insertActionMessageTx(ctx, tx, actor, c.ID, domain.ActionChannelRenamed, map[string]any{
					"channel_id": c.ID,
					"from_slug":  c.Slug,
					"to_slug":    nextSlug,
				})
				if err != nil {
					return err
				}
				events = append(events, evMsg)
				nextSeq = msg.Seq + 1
			}
			evPayload := map[string]any{
				"conversation_id": c.ID,
				"slug":            nextSlug,
				"kind":            nextKind,
				"topic":           nextTopic,
			}
			if renamed {
				evPayload["previous_slug"] = nextPrevSlug
			}
			ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.updated", evPayload)
			if err != nil {
				return err
			}
			events = append(events, ev)
		}

		conv = domain.Conversation{
			ID:           c.ID,
			SpaceID:      c.SpaceID,
			Kind:         nextKind,
			Slug:         nextSlug,
			PreviousSlug: nextPrevSlug,
			Topic:        nextTopic,
			NextSeq:      nextSeq,
		}
		return nil
	})
	if err != nil {
		return domain.Conversation{}, err
	}
	if len(events) > 0 {
		s.dispatchPostCommit(events, nil)
	}
	return conv, nil
}

func (s *Service) ArchiveChannel(ctx context.Context, actor domain.Member, channelID string) (domain.Conversation, error) {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.Conversation{}, domain.NewError(domain.CodePermissionDenied, "only owners and admins can archive channels")
	}
	var conv domain.Conversation
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		c, err := loadConvMeta(ctx, tx, channelID)
		if err != nil {
			return err
		}
		if c.SpaceID != actor.SpaceID {
			return domain.NewError(domain.CodePermissionDenied, "conversation belongs to another space")
		}
		if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "only public or private channels can be archived")
		}
		if c.ArchivedAt != nil {
			return domain.NewError(domain.CodeConflict, "channel is already archived")
		}
		now := time.Now().UTC()
		if _, err := tx.ExecContext(ctx,
			`UPDATE conversations SET archived_at = ? WHERE id = ?`,
			store.FormatTime(now), c.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "archive channel", err)
		}
		_, evMsg, err := insertActionMessageTx(ctx, tx, actor, c.ID, domain.ActionChannelArchived, map[string]any{
			"channel_id": c.ID,
			"slug":       c.Slug,
		})
		if err != nil {
			return err
		}
		events = append(events, evMsg)
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.updated", map[string]any{
			"conversation_id": c.ID,
			"archived":        true,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		conv = domain.Conversation{
			ID:         c.ID,
			SpaceID:    c.SpaceID,
			Kind:       c.Kind,
			Slug:       c.Slug,
			NextSeq:    c.NextSeq + 1,
			ArchivedAt: &now,
		}
		return nil
	})
	if err != nil {
		return domain.Conversation{}, err
	}
	s.dispatchPostCommit(events, nil)
	return conv, nil
}

// UnarchiveChannel restores an archived channel so members can post and receive notifications again.
func (s *Service) UnarchiveChannel(ctx context.Context, actor domain.Member, channelID string) (domain.Conversation, error) {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.Conversation{}, domain.NewError(domain.CodePermissionDenied, "only owners and admins can unarchive channels")
	}
	var conv domain.Conversation
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		c, err := loadConvMeta(ctx, tx, channelID)
		if err != nil {
			return err
		}
		if c.SpaceID != actor.SpaceID {
			return domain.NewError(domain.CodePermissionDenied, "conversation belongs to another space")
		}
		if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "only public or private channels can be unarchived")
		}
		if c.ArchivedAt == nil {
			return domain.NewError(domain.CodeConflict, "channel is not archived")
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE conversations SET archived_at = NULL WHERE id = ?`,
			c.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "unarchive channel", err)
		}
		_, evMsg, err := insertActionMessageTx(ctx, tx, actor, c.ID, domain.ActionChannelUnarchived, map[string]any{
			"channel_id": c.ID,
			"slug":       c.Slug,
		})
		if err != nil {
			return err
		}
		events = append(events, evMsg)
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.updated", map[string]any{
			"conversation_id": c.ID,
			"archived":        false,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		conv = domain.Conversation{
			ID:      c.ID,
			SpaceID: c.SpaceID,
			Kind:    c.Kind,
			Slug:    c.Slug,
			NextSeq: c.NextSeq + 1,
		}
		return nil
	})
	if err != nil {
		return domain.Conversation{}, err
	}
	s.dispatchPostCommit(events, nil)
	return conv, nil
}

// DeleteChannel permanently removes a non-#general channel along with its child threads, tasks,
// messages, and attachment rows so the slug can be reused cleanly for a fresh context phase.
func (s *Service) DeleteChannel(ctx context.Context, actor domain.Member, channelID string) error {
	if actor.Kind != domain.MemberKindHuman || (actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin) {
		return domain.NewError(domain.CodePermissionDenied, "only owners and admins can delete channels")
	}
	var events []domain.SpaceEvent
	var unreferencedSHAs []string

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		c, err := loadConvMeta(ctx, tx, channelID)
		if err != nil {
			return err
		}
		if c.SpaceID != actor.SpaceID {
			return domain.NewError(domain.CodePermissionDenied, "conversation belongs to another space")
		}
		if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "only public or private channels can be deleted")
		}
		if strings.EqualFold(c.Slug, "general") {
			return domain.NewError(domain.CodeInvalidArgument, "cannot delete #general channel")
		}

		// Collect attachment ids/hashes referenced by messages in this channel or its child conversations.
		attRows, err := tx.QueryContext(ctx,
			`SELECT DISTINCT a.id, a.sha256
			 FROM message_attachments ma
			 JOIN messages m ON m.id = ma.message_id
			 JOIN attachments a ON a.id = ma.attachment_id
			 WHERE m.conversation_id = ?
			    OR m.conversation_id IN (SELECT id FROM conversations WHERE parent_conversation_id = ?)`,
			c.ID, c.ID,
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "list channel attachments", err)
		}
		var attIDs []string
		candidates := make(map[string]struct{})
		for attRows.Next() {
			var aid, sha string
			if err := attRows.Scan(&aid, &sha); err == nil {
				attIDs = append(attIDs, aid)
				if sha != "" {
					candidates[sha] = struct{}{}
				}
			}
		}
		_ = attRows.Close()

		if _, err := tx.ExecContext(ctx,
			`DELETE FROM message_attachments
			 WHERE message_id IN (
				SELECT id FROM messages
				WHERE conversation_id = ?
				   OR conversation_id IN (SELECT id FROM conversations WHERE parent_conversation_id = ?)
			 )`,
			c.ID, c.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel message attachments", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM tasks WHERE channel_id = ?`, c.ID); err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel tasks", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM artifacts WHERE channel_id = ?`, c.ID); err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel artifacts", err)
		}
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM messages
			 WHERE conversation_id = ?
			    OR conversation_id IN (SELECT id FROM conversations WHERE parent_conversation_id = ?)`,
			c.ID, c.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel messages", err)
		}
		for _, aid := range attIDs {
			if _, err := tx.ExecContext(ctx,
				`DELETE FROM attachments WHERE id = ? AND NOT EXISTS (SELECT 1 FROM message_attachments WHERE attachment_id = ?)`,
				aid, aid,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "delete channel attachment", err)
			}
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM conversations WHERE parent_conversation_id = ?`, c.ID); err != nil {
			return domain.WrapError(domain.CodeInternal, "delete child conversations", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM conversations WHERE id = ?`, c.ID); err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel", err)
		}

		for sha := range candidates {
			if !objectReferencedTx(ctx, tx, sha) {
				unreferencedSHAs = append(unreferencedSHAs, sha)
			}
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.deleted", map[string]any{
			"conversation_id": c.ID,
			"slug":            c.Slug,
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
	for _, sha := range unreferencedSHAs {
		_ = s.store.Objects().Remove(sha)
	}
	s.dispatchPostCommit(events, nil)
	return nil
}

// ListArchivedChannels returns archived public/private channels visible to viewer.
func (s *Service) ListArchivedChannels(ctx context.Context, viewer domain.Member) ([]domain.Conversation, error) {
	isAdmin := viewer.Kind == domain.MemberKindHuman && (viewer.AccessLevel == domain.AccessOwner || viewer.AccessLevel == domain.AccessAdmin)
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT c.id, c.space_id, c.kind, COALESCE(c.slug, ''), c.topic, c.next_seq, c.created_at, c.archived_at
		 FROM conversations c
		 LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.member_id = ?
		 WHERE c.space_id = ?
		   AND c.kind IN ('public', 'private')
		   AND c.archived_at IS NOT NULL
		   AND (? = 1 OR (c.kind = 'public' AND ? = 'human') OR cm.member_id IS NOT NULL)
		 ORDER BY c.archived_at DESC, lower(COALESCE(c.slug, '')) ASC`,
		viewer.ID, viewer.SpaceID, boolToInt(isAdmin), string(viewer.Kind),
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list archived channels", err)
	}
	defer rows.Close()
	out := make([]domain.Conversation, 0)
	for rows.Next() {
		var c domain.Conversation
		var kind, createdAt, archivedAt string
		if err := rows.Scan(&c.ID, &c.SpaceID, &kind, &c.Slug, &c.Topic, &c.NextSeq, &createdAt, &archivedAt); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan archived channel", err)
		}
		c.Kind = domain.ConversationKind(kind)
		c.CreatedAt = store.ParseTime(createdAt)
		t := store.ParseTime(archivedAt)
		c.ArchivedAt = &t
		out = append(out, c)
	}
	return out, rows.Err()
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
