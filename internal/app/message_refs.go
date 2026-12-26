package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/abcdlsj/sumi/internal/domain"
)

// parseRefSpec turns one `--ref` value into an unresolved reference:
//
//	msg:<seq>[@start:end] a message or a selected passage in this conversation
//	task:#<n> | task:<n> a task by number
//	artifact:<slug|id>   an artifact
func parseRefSpec(raw string) (kind domain.MessageRefKind, key string, err error) {
	spec := strings.TrimSpace(raw)
	prefix, rest, ok := strings.Cut(spec, ":")
	rest = strings.TrimSpace(rest)
	if !ok || rest == "" {
		return "", "", fmt.Errorf("ref %q: want msg:<seq>, task:#<n>, or artifact:<slug>", raw)
	}
	switch strings.ToLower(prefix) {
	case "msg", "message":
		seq, _, _ := strings.Cut(rest, "@")
		if n, err := strconv.ParseInt(strings.TrimPrefix(seq, "#"), 10, 64); err != nil || n <= 0 {
			return "", "", fmt.Errorf("ref %q: message seq must be a positive number", raw)
		}
		return domain.MessageRefMessage, strings.TrimPrefix(rest, "#"), nil
	case "task":
		if n, err := strconv.ParseInt(strings.TrimPrefix(rest, "#"), 10, 64); err != nil || n <= 0 {
			return "", "", fmt.Errorf("ref %q: task number must be a positive number", raw)
		}
		return domain.MessageRefTask, strings.TrimPrefix(rest, "#"), nil
	case "artifact":
		return domain.MessageRefArtifact, rest, nil
	default:
		return "", "", fmt.Errorf("ref %q: unknown kind %q (use msg, task, or artifact)", raw, prefix)
	}
}

// resolveRefsTx validates ref specs for a message being posted into conv by actor and returns
// them with stable ids. Message refs resolve against conv itself, or against the parent channel
// when conv is a thread so a reply can point at the discussion it came from.
func resolveRefsTx(ctx context.Context, q queryer, actor domain.Member, conv convMeta, specs []string) ([]domain.MessageRef, error) {
	if len(specs) == 0 {
		return nil, nil
	}
	if len(specs) > domain.MaxRefsPerMessage {
		return nil, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("at most %d refs per message", domain.MaxRefsPerMessage))
	}
	refs := make([]domain.MessageRef, 0, len(specs))
	seen := make(map[string]struct{}, len(specs))
	for _, raw := range specs {
		kind, key, err := parseRefSpec(raw)
		if err != nil {
			return nil, domain.NewError(domain.CodeInvalidArgument, err.Error())
		}
		var ref domain.MessageRef
		switch kind {
		case domain.MessageRefMessage:
			seqStr, selection, partial := strings.Cut(key, "@")
			seq, _ := strconv.ParseInt(seqStr, 10, 64)
			var span *[2]int
			if partial {
				left, right, ok := strings.Cut(selection, ":")
				start, e1 := strconv.Atoi(left)
				end, e2 := strconv.Atoi(right)
				if !ok || e1 != nil || e2 != nil || start < 0 || end <= start {
					return nil, domain.NewError(domain.CodeInvalidArgument, "invalid message quote range")
				}
				span = &[2]int{start, end}
			}
			ref, err = resolveMessageRefTx(ctx, q, conv, seq, span)
		case domain.MessageRefTask:
			n, _ := strconv.ParseInt(key, 10, 64)
			ref, err = resolveTaskRefTx(ctx, q, actor, n)
		case domain.MessageRefArtifact:
			ref, err = resolveArtifactRefTx(ctx, q, actor, key)
		}
		if err != nil {
			return nil, err
		}
		dedupe := string(ref.Kind) + ":" + ref.ID
		if _, dup := seen[dedupe]; dup {
			continue
		}
		seen[dedupe] = struct{}{}
		refs = append(refs, ref)
	}
	return refs, nil
}

func resolveMessageRefTx(ctx context.Context, q queryer, conv convMeta, seq int64, span *[2]int) (domain.MessageRef, error) {
	convIDs := []string{conv.ID}
	if conv.Kind == domain.ConversationThread && conv.ParentConversationID != "" {
		convIDs = append(convIDs, conv.ParentConversationID)
	}
	for _, cid := range convIDs {
		var id, body string
		err := q.QueryRowContext(ctx,
			`SELECT id, body_markdown FROM messages WHERE conversation_id = ? AND seq = ? AND deleted_at IS NULL`, cid, seq,
		).Scan(&id, &body)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return domain.MessageRef{}, domain.WrapError(domain.CodeInternal, "resolve message ref", err)
		}
		if span != nil && span[1] > utf8.RuneCountInString(body) {
			return domain.MessageRef{}, domain.NewError(domain.CodeInvalidArgument, "message quote range exceeds source")
		}
		return domain.MessageRef{Kind: domain.MessageRefMessage, ID: id, ConversationID: cid, Seq: seq, QuoteRange: span}, nil
	}
	return domain.MessageRef{}, domain.NewError(domain.CodeNotFound, fmt.Sprintf("ref msg:%d: no message with that seq in this conversation", seq))
}

func resolveTaskRefTx(ctx context.Context, q queryer, actor domain.Member, number int64) (domain.MessageRef, error) {
	var id, channelID string
	err := q.QueryRowContext(ctx,
		`SELECT id, channel_id FROM tasks WHERE space_id = ? AND number = ?`, actor.SpaceID, number,
	).Scan(&id, &channelID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.MessageRef{}, domain.NewError(domain.CodeNotFound, fmt.Sprintf("ref task:#%d: task not found", number))
	}
	if err != nil {
		return domain.MessageRef{}, domain.WrapError(domain.CodeInternal, "resolve task ref", err)
	}
	if _, err := canAccessConversation(ctx, q, actor, channelID); err != nil {
		return domain.MessageRef{}, domain.NewError(domain.CodeNotFound, fmt.Sprintf("ref task:#%d: task not found", number))
	}
	return domain.MessageRef{Kind: domain.MessageRefTask, ID: id, Number: number}, nil
}

func resolveArtifactRefTx(ctx context.Context, q queryer, actor domain.Member, slugOrID string) (domain.MessageRef, error) {
	art, err := loadArtifactTx(ctx, q, actor.SpaceID, slugOrID, false)
	if err == nil {
		err = canAccessArtifactTx(ctx, q, actor, art)
	}
	if err != nil {
		return domain.MessageRef{}, domain.NewError(domain.CodeNotFound, fmt.Sprintf("ref artifact:%s: artifact not found", slugOrID))
	}
	return domain.MessageRef{Kind: domain.MessageRefArtifact, ID: art.ID, Slug: art.Slug}, nil
}

// encodeRefs stores only the stable identity and optional source range; display fields are filled on read.
func encodeRefs(refs []domain.MessageRef) string {
	if len(refs) == 0 {
		return ""
	}
	type stored struct {
		Kind           domain.MessageRefKind `json:"kind"`
		ID             string                `json:"id"`
		ConversationID string                `json:"conversation_id,omitempty"`
		QuoteRange     *[2]int               `json:"quote_range,omitempty"`
	}
	out := make([]stored, len(refs))
	for i, r := range refs {
		out[i] = stored{Kind: r.Kind, ID: r.ID, ConversationID: r.ConversationID, QuoteRange: r.QuoteRange}
	}
	b, _ := json.Marshal(out)
	return string(b)
}

func decodeRefs(raw string) []domain.MessageRef {
	if raw == "" {
		return nil
	}
	var refs []domain.MessageRef
	if json.Unmarshal([]byte(raw), &refs) != nil {
		return nil
	}
	return refs
}

// loadMessageRefs reads stored refs for msgs and fills each with a current display snapshot
// for viewer. Targets the viewer can no longer see are kept but marked Missing.
func (s *Service) loadMessageRefs(ctx context.Context, viewer domain.Member, msgs []domain.Message) {
	if len(msgs) == 0 {
		return
	}
	db := s.store.ReadDB()
	ids := make([]any, 0, len(msgs))
	idx := make(map[string]int, len(msgs))
	for i := range msgs {
		ids = append(ids, msgs[i].ID)
		idx[msgs[i].ID] = i
	}
	rows, err := db.QueryContext(ctx,
		`SELECT id, refs_json FROM messages WHERE refs_json <> '' AND id IN (`+placeholders(len(ids))+`)`, ids...)
	if err != nil {
		return
	}
	type pending struct {
		at   int
		refs []domain.MessageRef
	}
	var found []pending
	for rows.Next() {
		var id, raw string
		if rows.Scan(&id, &raw) != nil {
			continue
		}
		if refs := decodeRefs(raw); len(refs) > 0 {
			found = append(found, pending{at: idx[id], refs: refs})
		}
	}
	_ = rows.Close()
	for _, p := range found {
		for j := range p.refs {
			hydrateRef(ctx, db, viewer, &p.refs[j])
		}
		msgs[p.at].Refs = p.refs
	}
}

func hydrateRef(ctx context.Context, q queryer, viewer domain.Member, ref *domain.MessageRef) {
	switch ref.Kind {
	case domain.MessageRefMessage:
		var convID, body, authorID, authorName, authorKind string
		var seq int64
		err := q.QueryRowContext(ctx,
			`SELECT msg.conversation_id, msg.seq, msg.body_markdown, msg.author_member_id, m.display_name, m.kind
			 FROM messages msg JOIN members m ON m.id = msg.author_member_id
			 WHERE msg.id = ? AND msg.deleted_at IS NULL`, ref.ID,
		).Scan(&convID, &seq, &body, &authorID, &authorName, &authorKind)
		if err != nil {
			ref.Missing = true
			return
		}
		if _, err := canAccessConversation(ctx, q, viewer, convID); err != nil {
			ref.Missing = true
			return
		}
		ref.ConversationID, ref.Seq = convID, seq
		ref.AuthorMemberID, ref.AuthorName, ref.AuthorKind = authorID, authorName, domain.MemberKind(authorKind)
		if span := ref.QuoteRange; span != nil {
			runes := []rune(body)
			if span[0] < 0 || span[1] > len(runes) || span[1] <= span[0] {
				ref.Missing = true
				return
			}
			body = string(runes[span[0]:span[1]])
		}
		ref.Excerpt = previewText(body)
	case domain.MessageRefTask:
		t, err := loadTaskTx(ctx, q, viewer.SpaceID, ref.ID)
		if err == nil {
			_, err = canAccessConversation(ctx, q, viewer, t.ChannelID)
		}
		if err != nil {
			ref.Missing = true
			return
		}
		ref.Number, ref.Title, ref.Status = t.Number, t.Title, t.Status
	case domain.MessageRefArtifact:
		art, err := loadArtifactTx(ctx, q, viewer.SpaceID, ref.ID, false)
		if err == nil {
			err = canAccessArtifactTx(ctx, q, viewer, art)
		}
		if err != nil {
			ref.Missing = true
			return
		}
		ref.Slug, ref.Title, ref.Version = art.Slug, art.Title, art.CurrentVersion
	}
}

// placeholders returns "?, ?, ..." for an IN clause with n values.
func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?, ", n), ", ")
}
