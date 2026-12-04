package app

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

const webhookTokenPrefix = "swh_"

type ChannelWebhook struct {
	ID                string     `json:"id"`
	SpaceID           string     `json:"space_id"`
	ConversationID    string     `json:"conversation_id"`
	Name              string     `json:"name"`
	TokenPrefix       string     `json:"token_prefix"`
	CreatedByMemberID string     `json:"created_by_member_id"`
	CreatedByName     string     `json:"created_by_display_name,omitempty"`
	LastUsedAt        *time.Time `json:"last_used_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
}

type CreateChannelWebhookResult struct {
	Webhook ChannelWebhook `json:"webhook"`
	Token   string         `json:"token"`
	Path    string         `json:"path"`
}

type DeliverWebhookInput struct {
	Token string
	Title string
	Body  string
}

func hashWebhookToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func generateWebhookToken() (token, prefix, hash string, err error) {
	var buf [24]byte
	if _, err = rand.Read(buf[:]); err != nil {
		return "", "", "", err
	}
	raw := hex.EncodeToString(buf[:])
	token = webhookTokenPrefix + raw
	prefix = webhookTokenPrefix + raw[:8]
	hash = hashWebhookToken(token)
	return token, prefix, hash, nil
}

func requireChannelWebhookAdmin(ctx context.Context, q queryer, actor domain.Member, convID string) (convMeta, error) {
	if actor.AccessLevel != domain.AccessOwner && actor.AccessLevel != domain.AccessAdmin {
		return convMeta{}, domain.NewError(domain.CodePermissionDenied, "only space owner or admin can manage channel webhooks")
	}
	meta, err := canAccessConversation(ctx, q, actor, convID)
	if err != nil {
		return convMeta{}, err
	}
	if meta.Kind != domain.ConversationPublic && meta.Kind != domain.ConversationPrivate {
		return convMeta{}, domain.NewError(domain.CodeInvalidArgument, "incoming webhooks can only be attached to channels")
	}
	if meta.ArchivedAt != nil {
		return convMeta{}, domain.NewError(domain.CodeConflict, "cannot manage webhooks on an archived channel")
	}
	return meta, nil
}

func (s *Service) CreateChannelWebhook(ctx context.Context, actor domain.Member, convID, name string) (CreateChannelWebhookResult, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return CreateChannelWebhookResult{}, domain.NewError(domain.CodeInvalidArgument, "webhook name is required")
	}
	if len([]rune(name)) > 80 {
		return CreateChannelWebhookResult{}, domain.NewError(domain.CodeInvalidArgument, "webhook name must be at most 80 characters")
	}

	token, prefix, hash, err := generateWebhookToken()
	if err != nil {
		return CreateChannelWebhookResult{}, domain.WrapError(domain.CodeInternal, "generate webhook token", err)
	}

	var wh ChannelWebhook
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		meta, err := requireChannelWebhookAdmin(ctx, tx, actor, convID)
		if err != nil {
			return err
		}
		now := time.Now().UTC()
		wh = ChannelWebhook{
			ID:                uuid.NewString(),
			SpaceID:           actor.SpaceID,
			ConversationID:    meta.ID,
			Name:              name,
			TokenPrefix:       prefix,
			CreatedByMemberID: actor.ID,
			CreatedByName:     actor.DisplayName,
			CreatedAt:         now,
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO channel_webhooks (id, space_id, conversation_id, name, token_hash, token_prefix, created_by_member_id, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			wh.ID, wh.SpaceID, wh.ConversationID, wh.Name, hash, wh.TokenPrefix, wh.CreatedByMemberID, store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert channel webhook", err)
		}
		return nil
	})
	if err != nil {
		return CreateChannelWebhookResult{}, err
	}
	return CreateChannelWebhookResult{
		Webhook: wh,
		Token:   token,
		Path:    "/api/v1/webhooks/incoming/" + token,
	}, nil
}

func (s *Service) ListChannelWebhooks(ctx context.Context, actor domain.Member, convID string) ([]ChannelWebhook, error) {
	if _, err := requireChannelWebhookAdmin(ctx, s.store.ReadDB(), actor, convID); err != nil {
		return nil, err
	}
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT w.id, w.space_id, w.conversation_id, w.name, w.token_prefix,
		        w.created_by_member_id, COALESCE(m.display_name, ''), w.last_used_at, w.created_at
		 FROM channel_webhooks w
		 LEFT JOIN members m ON m.id = w.created_by_member_id
		 WHERE w.space_id = ? AND w.conversation_id = ?
		 ORDER BY w.created_at DESC`,
		actor.SpaceID, convID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list channel webhooks", err)
	}
	defer rows.Close()

	out := make([]ChannelWebhook, 0)
	for rows.Next() {
		var w ChannelWebhook
		var lastUsed sql.NullString
		var createdAt string
		if err := rows.Scan(
			&w.ID, &w.SpaceID, &w.ConversationID, &w.Name, &w.TokenPrefix,
			&w.CreatedByMemberID, &w.CreatedByName, &lastUsed, &createdAt,
		); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan channel webhook", err)
		}
		w.CreatedAt = store.ParseTime(createdAt)
		if lastUsed.Valid && lastUsed.String != "" {
			t := store.ParseTime(lastUsed.String)
			w.LastUsedAt = &t
		}
		out = append(out, w)
	}
	if err := rows.Err(); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "iterate channel webhooks", err)
	}
	return out, nil
}

func (s *Service) DeleteChannelWebhook(ctx context.Context, actor domain.Member, convID, webhookID string) error {
	return s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := requireChannelWebhookAdmin(ctx, tx, actor, convID); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx,
			`DELETE FROM channel_webhooks WHERE id = ? AND space_id = ? AND conversation_id = ?`,
			webhookID, actor.SpaceID, convID,
		)
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "delete channel webhook", err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return domain.NewError(domain.CodeNotFound, "webhook not found")
		}
		return nil
	})
}

func (s *Service) DeliverIncomingWebhook(ctx context.Context, in DeliverWebhookInput) (SendMessageResult, error) {
	tok := strings.TrimSpace(in.Token)
	if tok == "" {
		return SendMessageResult{}, domain.NewError(domain.CodeUnauthenticated, "invalid webhook token")
	}
	body := strings.TrimSpace(in.Body)
	title := strings.TrimSpace(in.Title)
	if body == "" && title == "" {
		return SendMessageResult{}, domain.NewError(domain.CodeInvalidArgument, "webhook body is required")
	}

	hash := hashWebhookToken(tok)
	var whID, spaceID, convID, whName, creatorID string
	var convArchived sql.NullString
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT w.id, w.space_id, w.conversation_id, w.name, w.created_by_member_id, c.archived_at
		 FROM channel_webhooks w
		 JOIN conversations c ON c.id = w.conversation_id
		 WHERE w.token_hash = ?`,
		hash,
	).Scan(&whID, &spaceID, &convID, &whName, &creatorID, &convArchived)
	if errors.Is(err, sql.ErrNoRows) {
		return SendMessageResult{}, domain.NewError(domain.CodeUnauthenticated, "invalid webhook token")
	}
	if err != nil {
		return SendMessageResult{}, domain.WrapError(domain.CodeInternal, "lookup webhook", err)
	}
	if convArchived.Valid && convArchived.String != "" {
		return SendMessageResult{}, domain.NewError(domain.CodeConflict, "target channel is archived")
	}

	actor, err := loadMember(ctx, s.store.ReadDB(), creatorID)
	if err != nil {
		return SendMessageResult{}, err
	}
	if actor.SpaceID != spaceID || actor.RetiredAt != nil {
		return SendMessageResult{}, domain.NewError(domain.CodePermissionDenied, "webhook creator is no longer active in this space")
	}

	var formatted string
	switch {
	case title != "" && body != "":
		formatted = "**[" + whName + "] " + title + "**\n\n" + body
	case title != "":
		formatted = "**[" + whName + "] " + title + "**"
	case strings.Contains(body, "\n"):
		formatted = "**[" + whName + "]**\n\n" + body
	default:
		formatted = "**[" + whName + "]** " + body
	}

	res, err := s.SendMessage(ctx, actor, SendMessageInput{
		ConversationID: convID,
		BodyMarkdown:   formatted,
	})
	if err != nil {
		return SendMessageResult{}, err
	}

	_ = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx,
			`UPDATE channel_webhooks SET last_used_at = ? WHERE id = ?`,
			store.FormatTime(time.Now().UTC()), whID,
		)
		return err
	})
	return res, nil
}
