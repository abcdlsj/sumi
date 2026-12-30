package app

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

type EditMessageInput struct {
	MessageID    string
	BodyMarkdown string
}

// EditMessage replaces the body of a human-authored text message in place. It keeps
// the message's seq, read state, and thread/task relations intact and never wakes
// agents: an edit is a correction, not a new turn.
func (s *Service) EditMessage(ctx context.Context, actor domain.Member, in EditMessageInput) (domain.Message, error) {
	if actor.Kind != domain.MemberKindHuman {
		return domain.Message{}, domain.NewError(domain.CodePermissionDenied, "only human members can edit messages")
	}
	body := strings.TrimSpace(in.BodyMarkdown)
	if body == "" {
		return domain.Message{}, domain.NewError(domain.CodeInvalidArgument, "body_markdown is required")
	}

	var msg domain.Message
	var meta convMeta
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		var convID, authorID, kind, currentBody string
		var msgSeq int64
		err := tx.QueryRowContext(ctx,
			`SELECT conversation_id, author_member_id, kind, body_markdown, seq
			 FROM messages WHERE id = ? AND space_id = ? AND deleted_at IS NULL`,
			in.MessageID, actor.SpaceID,
		).Scan(&convID, &authorID, &kind, &currentBody, &msgSeq)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NewError(domain.CodeNotFound, "message not found")
		}
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "load message", err)
		}
		if authorID != actor.ID {
			return domain.NewError(domain.CodePermissionDenied, "only the author can edit this message")
		}
		if domain.MessageKind(kind) != domain.MessageKindText {
			return domain.NewError(domain.CodeInvalidArgument, "only text messages can be edited")
		}
		meta, err = canAccessConversation(ctx, tx, actor, convID)
		if err != nil {
			return err
		}
		if err := checkNotArchived(ctx, tx, meta); err != nil {
			return err
		}
		if body == currentBody {
			msg, err = loadEditableMessageTx(ctx, tx, in.MessageID)
			return err
		}

		mentionAll, mentionNames := parseMentionNames(body)
		mentionIDs, err := resolveMentionTargetsTx(ctx, tx, actor.SpaceID, mentionNames)
		if err != nil {
			return err
		}
		now := s.now()
		if _, err := tx.ExecContext(ctx,
			`UPDATE messages SET body_markdown = ?, mention_all = ?, edited_at = ? WHERE id = ?`,
			body, boolToInt(mentionAll), store.FormatTime(now), in.MessageID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update message", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM message_mentions WHERE message_id = ?`, in.MessageID); err != nil {
			return domain.WrapError(domain.CodeInternal, "clear message mentions", err)
		}
		for _, mid := range mentionIDs {
			if _, err := tx.ExecContext(ctx,
				`INSERT OR IGNORE INTO message_mentions (message_id, conversation_id, seq, member_id) VALUES (?, ?, ?, ?)`,
				in.MessageID, convID, msgSeq, mid,
			); err != nil {
				return domain.WrapError(domain.CodeInternal, "update message mentions", err)
			}
		}
		msg, err = loadEditableMessageTx(ctx, tx, in.MessageID)
		if err != nil {
			return err
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.updated", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        msg.ConversationID,
			"parent_conversation_id": meta.ParentConversationID,
			"root_message_id":        meta.RootMessageID,
			"task_id":                meta.TaskID,
			"artifact_id":            meta.ArtifactID,
			"seq":                    msg.Seq,
			"kind":                   string(domain.MessageKindText),
			"edited_at":              store.FormatTime(now),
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
	if len(events) > 0 {
		s.dispatchPostCommit(events, nil)
	}

	out := []domain.Message{msg}
	s.loadMessageAttachments(ctx, out)
	s.loadMessageReactions(ctx, actor.ID, out)
	s.loadMessageRefs(ctx, actor, out)
	if meta.Kind != domain.ConversationThread && meta.Kind != domain.ConversationTask && meta.Kind != domain.ConversationArtifact {
		s.loadThreadSummaries(ctx, out)
		s.loadAttachedTasks(ctx, out)
	}
	return out[0], nil
}

func loadEditableMessageTx(ctx context.Context, tx *sql.Tx, messageID string) (domain.Message, error) {
	var msg domain.Message
	var authorKind, kind, actionKind, createdAt string
	var mentionAll int
	var editedAt sql.NullString
	err := tx.QueryRowContext(ctx,
		`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
		        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
		 FROM messages msg
		 JOIN members m ON m.id = msg.author_member_id
		 WHERE msg.id = ?`,
		messageID,
	).Scan(
		&msg.ID, &msg.SpaceID, &msg.ConversationID, &msg.Seq, &msg.AuthorMemberID, &msg.AuthorName, &authorKind,
		&kind, &msg.BodyMarkdown, &actionKind, &msg.PayloadJSON, &mentionAll, &createdAt, &editedAt,
	)
	if err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "load updated message", err)
	}
	msg.AuthorKind = domain.MemberKind(authorKind)
	msg.Kind = domain.MessageKind(kind)
	msg.ActionKind = domain.ActionKind(actionKind)
	msg.MentionAll = mentionAll == 1
	msg.CreatedAt = store.ParseTime(createdAt)
	if editedAt.Valid && editedAt.String != "" {
		t := store.ParseTime(editedAt.String)
		msg.EditedAt = &t
	}
	return msg, nil
}
