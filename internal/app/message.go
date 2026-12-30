package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

var mentionTokenRe = regexp.MustCompile(`(?:^|[^A-Za-z0-9_])@([A-Za-z0-9_]{1,32})\b`)

// Fenced code blocks (``` or ~~~, closed or running to the end) and inline code spans, which
// the Web renders as code rather than mentions.
var (
	mentionFenceRe      = regexp.MustCompile(`(?ms)^[ \t]{0,3}(` + "```+" + `|~~~+)[^\n]*\n.*?(?:^[ \t]{0,3}(?:` + "```+" + `|~~~+)[ \t]*$|\z)`)
	mentionInlineCodeRe = regexp.MustCompile("`+[^`]+?`+")
)

// stripMentionCode blanks code so `@all` or `@Name` quoted inside backticks does not notify.
func stripMentionCode(body string) string {
	if !strings.ContainsAny(body, "`~") {
		return body
	}
	body = mentionFenceRe.ReplaceAllString(body, " ")
	return mentionInlineCodeRe.ReplaceAllString(body, " ")
}

func parseMentionNames(body string) (mentionAll bool, names []string) {
	matches := mentionTokenRe.FindAllStringSubmatch(stripMentionCode(body), -1)
	seen := make(map[string]struct{}, len(matches))
	for _, m := range matches {
		name := m[1]
		low := strings.ToLower(name)
		if low == "all" {
			mentionAll = true
			continue
		}
		if _, ok := seen[low]; !ok {
			seen[low] = struct{}{}
			names = append(names, low)
		}
	}
	return mentionAll, names
}

type SendMessageInput struct {
	ConversationID   string
	ReplyToMessageID string // If set on a channel/dm message, routes into (or lazily creates) that message's thread conversation.
	BodyMarkdown     string
	AttachmentIDs    []string // Previously uploaded attachments owned by the actor; bound in the same write transaction.
	// Refs are structured message references: msg:<seq>, task:#<n>, artifact:<slug>.
	Refs             []string
	EnforceFreshness bool // True for Agent writes: refuses if unread messages from others exist after read_seq.
	// IdempotencyKey makes a retried send return the original message instead of posting twice.
	IdempotencyKey string
}

type SendMessageResult struct {
	Message        domain.Message   `json:"message,omitempty"`
	Held           bool             `json:"held,omitempty"`
	UnreadMessages []domain.Message `json:"unread_messages,omitempty"`
	// OmittedUnreadCount counts older unread messages not included in UnreadMessages.
	OmittedUnreadCount int64 `json:"omitted_unread_count,omitempty"`
	// Replayed marks a result returned for a repeated Idempotency-Key; nothing new was posted.
	Replayed bool `json:"replayed,omitempty"`
	// WokenCount is the number of Agents woken by this message (0 on held/replayed or unwoken channel posts).
	WokenCount int `json:"woken_count"`
	// Task carries a compact snapshot of the owning Task when posting to a task conversation.
	Task *domain.TaskSummary `json:"task,omitempty"`
}

func (s *Service) SendMessage(ctx context.Context, actor domain.Member, in SendMessageInput) (SendMessageResult, error) {
	body := strings.TrimSpace(in.BodyMarkdown)
	if body == "" {
		return SendMessageResult{}, domain.NewError(domain.CodeInvalidArgument, "body_markdown is required")
	}
	if len(in.AttachmentIDs) > domain.MaxAttachmentsPerMessage {
		return SendMessageResult{}, domain.NewError(domain.CodeInvalidArgument, "at most 10 attachments per message")
	}
	if len(in.IdempotencyKey) > maxIdempotencyKey {
		return SendMessageResult{}, domain.NewError(domain.CodeInvalidArgument, "Idempotency-Key is longer than 128 characters")
	}
	requestHash := ""
	if in.IdempotencyKey != "" {
		requestHash = messageRequestHash(in)
	}

	var result SendMessageResult
	var events []domain.SpaceEvent
	var wakes []wakeTarget
	var taskID string

	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		targetMeta, err := canAccessConversation(ctx, tx, actor, in.ConversationID)
		if err != nil {
			return err
		}
		if targetMeta.Kind == domain.ConversationTask {
			taskID = targetMeta.TaskID
		}
		if err := checkNotArchived(ctx, tx, targetMeta); err != nil {
			return err
		}
		if in.IdempotencyKey != "" {
			prev, err := replayMessageTx(ctx, tx, actor.ID, in.IdempotencyKey, requestHash)
			if err != nil {
				return err
			}
			if prev != nil {
				result = SendMessageResult{Message: *prev, Replayed: true}
				return nil
			}
		}

		// Lazily create or resolve Thread conversation when ReplyToMessageID is provided.
		if in.ReplyToMessageID != "" {
			if targetMeta.Kind == domain.ConversationThread || targetMeta.Kind == domain.ConversationTask || targetMeta.Kind == domain.ConversationArtifact {
				return domain.NewError(domain.CodeInvalidArgument, "cannot nest threads inside a thread, task, or artifact conversation")
			}
			var msgConvID string
			if err := tx.QueryRowContext(ctx, `SELECT conversation_id FROM messages WHERE id = ?`, in.ReplyToMessageID).Scan(&msgConvID); err != nil {
				return domain.NewError(domain.CodeNotFound, "reply_to_message_id not found")
			}
			if msgConvID != targetMeta.ID {
				return domain.NewError(domain.CodeInvalidArgument, "reply_to_message_id does not belong to target conversation")
			}
			threadMeta, created, err := ensureThreadConversationTx(ctx, tx, targetMeta, in.ReplyToMessageID)
			if err != nil {
				return err
			}
			targetMeta = threadMeta
			if created {
				ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "conversation.created", map[string]any{
					"conversation_id":        threadMeta.ID,
					"kind":                   "thread",
					"parent_conversation_id": threadMeta.ParentConversationID,
					"root_message_id":        threadMeta.RootMessageID,
				})
				if err != nil {
					return err
				}
				events = append(events, ev)
			}
		}

		// Freshness Guard: hold Agent writes if unread messages from other members exist.
		if in.EnforceFreshness {
			held, err := checkFreshnessTx(ctx, tx, targetMeta.ID, actor.ID)
			if err != nil {
				return err
			}
			if held != nil {
				result = SendMessageResult{Held: true, UnreadMessages: held.Messages, OmittedUnreadCount: held.Omitted}
				return nil
			}
		}

		mentionAll, mentionNames := parseMentionNames(body)
		mentionIDs, err := resolveMentionTargetsTx(ctx, tx, actor.SpaceID, mentionNames)
		if err != nil {
			return err
		}

		refs, err := resolveRefsTx(ctx, tx, actor, targetMeta, in.Refs)
		if err != nil {
			return err
		}

		now := s.now()
		msg, err := insertMessageAtTx(ctx, tx, targetMeta.ID, actor, domain.MessageKindText, body, "", "{}", mentionAll, mentionIDs, now)
		if err != nil {
			return err
		}
		if len(refs) > 0 {
			if _, err := tx.ExecContext(ctx, `UPDATE messages SET refs_json = ? WHERE id = ?`, encodeRefs(refs), msg.ID); err != nil {
				return domain.WrapError(domain.CodeInternal, "store message refs", err)
			}
			for i := range refs {
				hydrateRef(ctx, tx, actor, &refs[i])
			}
			msg.Refs = refs
		}
		if in.IdempotencyKey != "" {
			if err := recordIdempotencyTx(ctx, tx, actor.ID, in.IdempotencyKey, requestHash, msg.ID); err != nil {
				return err
			}
		}
		if len(in.AttachmentIDs) > 0 {
			if err := bindAttachmentsTx(ctx, tx, actor, msg.ID, targetMeta.SpaceID, in.AttachmentIDs); err != nil {
				return err
			}
			msg.Attachments = loadBoundAttachmentsTx(ctx, tx, msg.ID)
		}

		// A human posting in a public channel joins its explicit member roster.
		if actor.Kind == domain.MemberKindHuman {
			if boundary, berr := resolveVisibilityBoundary(ctx, tx, targetMeta); berr == nil && boundary.Kind == domain.ConversationPublic {
				_, _ = tx.ExecContext(ctx,
					`INSERT OR IGNORE INTO conversation_members (conversation_id, space_id, member_id, joined_at) VALUES (?, ?, ?, ?)`,
					boundary.ID, actor.SpaceID, actor.ID, store.FormatTime(time.Now().UTC()),
				)
			}
		}

		// Author has seen up to their own message; auto-follow active thread/task on reply.
		if err := advanceReadSeqTx(ctx, tx, targetMeta.ID, actor.ID, msg.Seq); err != nil {
			return err
		}
		taskTerminal, err := isTaskTerminalTx(ctx, tx, targetMeta)
		if err != nil {
			return err
		}
		if targetMeta.Kind == domain.ConversationThread || targetMeta.Kind == domain.ConversationArtifact || (targetMeta.Kind == domain.ConversationTask && !taskTerminal) {
			if err := setFollowingTx(ctx, tx, targetMeta.ID, actor.ID, true); err != nil {
				return err
			}
			// Auto-follow mentioned members as well.
			for _, mid := range mentionIDs {
				if err := setFollowingTx(ctx, tx, targetMeta.ID, mid, true); err != nil {
					return err
				}
			}
			// For threads, also auto-follow the root message author.
			if targetMeta.Kind == domain.ConversationThread && targetMeta.RootMessageID != "" {
				var rootAuthor string
				if err := tx.QueryRowContext(ctx, `SELECT author_member_id FROM messages WHERE id = ?`, targetMeta.RootMessageID).Scan(&rootAuthor); err == nil && rootAuthor != "" {
					_ = setFollowingTx(ctx, tx, targetMeta.ID, rootAuthor, true)
				}
			}
			// For artifacts, also auto-follow the artifact creator and latest editor.
			if targetMeta.Kind == domain.ConversationArtifact && targetMeta.ArtifactID != "" {
				var creatorID, updaterID string
				if err := tx.QueryRowContext(ctx, `SELECT creator_member_id, updated_by_member_id FROM artifacts WHERE id = ?`, targetMeta.ArtifactID).Scan(&creatorID, &updaterID); err == nil {
					if creatorID != "" {
						_ = setFollowingTx(ctx, tx, targetMeta.ID, creatorID, true)
					}
					if updaterID != "" && updaterID != creatorID {
						_ = setFollowingTx(ctx, tx, targetMeta.ID, updaterID, true)
					}
				}
			}
		}

		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        targetMeta.ID,
			"parent_conversation_id": targetMeta.ParentConversationID,
			"root_message_id":        targetMeta.RootMessageID,
			"task_id":                targetMeta.TaskID,
			"artifact_id":            targetMeta.ArtifactID,
			"seq":                    msg.Seq,
			"author_member_id":       actor.ID,
			"mention_all":            msg.MentionAll,
			"mentioned_member_ids":   mentionIDs,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		// Evaluate agent-to-agent wake governance policy:
		//   - Shared conversations: Tier 1 (10 consecutive agent texts) pauses passive wakes
		//     (following, channel_all); Tier 2 (20 consecutive agent texts) pauses all agent
		//     wakes including explicit @mentions until a human posts.
		//   - Agent-to-agent DMs: sliding window cap (10 texts per 15m) with automatic recovery.
		policy := wakePolicy{taskTerminal: taskTerminal}
		streak := 0
		dmRecentCount := 0
		dmCutoff := now.Add(-DefaultAgentDMWindow)
		if targetMeta.Kind == domain.ConversationDM {
			if actor.Kind == domain.MemberKindAgent {
				isA2A, err := isAgentToAgentDM(ctx, tx, targetMeta.ID)
				if err != nil {
					return err
				}
				if isA2A {
					dmRecentCount, err = recentDMTextCount(ctx, tx, targetMeta.ID, dmCutoff)
					if err != nil {
						return err
					}
					policy.dmLimited = dmRecentCount >= DefaultAgentDMWindowLimit
				}
			}
		} else {
			streak, err = consecutiveAgentTextCount(ctx, tx, targetMeta.ID, DefaultAgentHardChainLimit)
			if err != nil {
				return err
			}
			policy.softPaused = streak >= DefaultAgentChainLimit
			policy.hardPaused = streak >= DefaultAgentHardChainLimit
		}

		// Compute agent wake targets and check whether any wake was suppressed by governance.
		outcome, err := computeAgentWakesTx(ctx, tx, targetMeta, actor.ID, mentionAll, mentionIDs, policy)
		if err != nil {
			return err
		}
		wakes = outcome.wakes

		emitWakePauseNotice := func(tier, sysBody string, payload map[string]any) error {
			sysPayload, err := json.Marshal(payload)
			if err != nil {
				return domain.WrapError(domain.CodeInternal, "marshal wake pause payload", err)
			}
			sysMsg, err := insertMessageAtTx(ctx, tx, targetMeta.ID, actor, domain.MessageKindSystem, sysBody, domain.ActionWakePaused, string(sysPayload), false, nil, now)
			if err != nil {
				return err
			}
			if err := advanceReadSeqTx(ctx, tx, targetMeta.ID, actor.ID, sysMsg.Seq); err != nil {
				return err
			}
			sysEv, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
				"message_id":             sysMsg.ID,
				"conversation_id":        targetMeta.ID,
				"parent_conversation_id": targetMeta.ParentConversationID,
				"root_message_id":        targetMeta.RootMessageID,
				"task_id":                targetMeta.TaskID,
				"seq":                    sysMsg.Seq,
				"kind":                   string(domain.MessageKindSystem),
				"action_kind":            domain.ActionWakePaused,
			})
			if err != nil {
				return err
			}
			events = append(events, sysEv)
			return nil
		}

		if actor.Kind == domain.MemberKindAgent {
			if outcome.suppressedDM {
				already, err := hasWakePausedNoticeSinceTime(ctx, tx, targetMeta.ID, dmCutoff, wakePauseTierDMRateLimit)
				if err != nil {
					return err
				}
				if !already {
					sysBody := fmt.Sprintf(
						"paused automatic agent-to-agent DM wakes after %d messages within %s; wakes resume automatically once the window cools down",
						DefaultAgentDMWindowLimit,
						DefaultAgentDMWindow.String(),
					)
					if err := emitWakePauseNotice(wakePauseTierDMRateLimit, sysBody, map[string]any{
						"tier":           wakePauseTierDMRateLimit,
						"recent_count":   dmRecentCount,
						"limit":          DefaultAgentDMWindowLimit,
						"window_seconds": int(DefaultAgentDMWindow.Seconds()),
					}); err != nil {
						return err
					}
				}
			} else if outcome.suppressedHard || outcome.suppressedPassive {
				sinceSeq, err := lastHumanTextSeq(ctx, tx, targetMeta.ID)
				if err != nil {
					return err
				}
				if outcome.suppressedHard {
					already, err := hasWakePausedNoticeSinceSeq(ctx, tx, targetMeta.ID, sinceSeq, wakePauseTierAll)
					if err != nil {
						return err
					}
					if !already {
						sysBody := fmt.Sprintf(
							"paused all agent-authored wakes (including @mentions) after %d consecutive agent messages without human input; a human message resets the counter and resumes wakes",
							DefaultAgentHardChainLimit,
						)
						if err := emitWakePauseNotice(wakePauseTierAll, sysBody, map[string]any{
							"tier":                       wakePauseTierAll,
							"consecutive_agent_messages": streak,
							"limit":                      DefaultAgentHardChainLimit,
						}); err != nil {
							return err
						}
					}
				} else if outcome.suppressedPassive {
					already, err := hasWakePausedNoticeSinceSeq(ctx, tx, targetMeta.ID, sinceSeq, wakePauseTierPassive)
					if err != nil {
						return err
					}
					if !already {
						sysBody := fmt.Sprintf(
							"paused automatic passive wakes after %d consecutive agent messages without human input; explicit @mentions still wake up to %d, and a human reply resumes automatic wakes",
							DefaultAgentChainLimit,
							DefaultAgentHardChainLimit,
						)
						if err := emitWakePauseNotice(wakePauseTierPassive, sysBody, map[string]any{
							"tier":                       wakePauseTierPassive,
							"consecutive_agent_messages": streak,
							"limit":                      DefaultAgentChainLimit,
						}); err != nil {
							return err
						}
					}
				}
			}
		}

		result = SendMessageResult{Message: msg, WokenCount: len(wakes)}
		return nil
	})
	if err != nil {
		return SendMessageResult{}, err
	}
	if !result.Held && !result.Replayed {
		s.dispatchPostCommit(events, wakes)
	}
	if result.Replayed {
		replayed := []domain.Message{result.Message}
		s.loadMessageAttachments(ctx, replayed)
		s.loadMessageRefs(ctx, actor, replayed)
		result.Message = replayed[0]
	}
	if taskID != "" {
		result.Task = s.loadTaskSummary(ctx, taskID)
	}
	return result, nil
}

func ensureThreadConversationTx(ctx context.Context, tx *sql.Tx, parent convMeta, rootMsgID string) (convMeta, bool, error) {
	var existingID string
	var nextSeq int64
	err := tx.QueryRowContext(ctx,
		`SELECT id, next_seq FROM conversations WHERE kind = 'thread' AND root_message_id = ?`,
		rootMsgID,
	).Scan(&existingID, &nextSeq)
	if err == nil {
		return convMeta{
			ID:                   existingID,
			SpaceID:              parent.SpaceID,
			Kind:                 domain.ConversationThread,
			ParentConversationID: parent.ID,
			RootMessageID:        rootMsgID,
			NextSeq:              nextSeq,
		}, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return convMeta{}, false, domain.WrapError(domain.CodeInternal, "query thread", err)
	}
	now := time.Now().UTC()
	id := uuid.NewString()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO conversations (id, space_id, kind, parent_conversation_id, root_message_id, created_at)
		 VALUES (?, ?, 'thread', ?, ?, ?)`,
		id, parent.SpaceID, parent.ID, rootMsgID, store.FormatTime(now),
	); err != nil {
		return convMeta{}, false, domain.WrapError(domain.CodeInternal, "create thread conversation", err)
	}
	return convMeta{
		ID:                   id,
		SpaceID:              parent.SpaceID,
		Kind:                 domain.ConversationThread,
		ParentConversationID: parent.ID,
		RootMessageID:        rootMsgID,
		NextSeq:              1,
	}, true, nil
}

func resolveMentionTargetsTx(ctx context.Context, tx *sql.Tx, spaceID string, lowerNames []string) ([]string, error) {
	if len(lowerNames) == 0 {
		return nil, nil
	}
	ids := make([]string, 0, len(lowerNames))
	for _, low := range lowerNames {
		var id string
		err := tx.QueryRowContext(ctx,
			`SELECT id FROM members WHERE space_id = ? AND lower(display_name) = ? AND retired_at IS NULL`,
			spaceID, low,
		).Scan(&id)
		if err == nil {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func insertMessageTx(
	ctx context.Context,
	tx *sql.Tx,
	convID string,
	author domain.Member,
	kind domain.MessageKind,
	body string,
	actionKind domain.ActionKind,
	payloadJSON string,
	mentionAll bool,
	mentionIDs []string,
) (domain.Message, error) {
	return insertMessageAtTx(ctx, tx, convID, author, kind, body, actionKind, payloadJSON, mentionAll, mentionIDs, time.Now().UTC())
}

func insertMessageAtTx(
	ctx context.Context,
	tx *sql.Tx,
	convID string,
	author domain.Member,
	kind domain.MessageKind,
	body string,
	actionKind domain.ActionKind,
	payloadJSON string,
	mentionAll bool,
	mentionIDs []string,
	now time.Time,
) (domain.Message, error) {
	var seq int64
	if err := tx.QueryRowContext(ctx,
		`UPDATE conversations SET next_seq = next_seq + 1 WHERE id = ? RETURNING next_seq - 1`,
		convID,
	).Scan(&seq); err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "allocate conversation seq", err)
	}
	now = now.UTC()
	msgID := uuid.NewString()
	mAllInt := 0
	if mentionAll {
		mAllInt = 1
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO messages (id, space_id, conversation_id, seq, author_member_id, kind, body_markdown, action_kind, payload_json, mention_all, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		msgID, author.SpaceID, convID, seq, author.ID, string(kind), body, string(actionKind), payloadJSON, mAllInt, store.FormatTime(now),
	); err != nil {
		return domain.Message{}, domain.WrapError(domain.CodeInternal, "insert message", err)
	}
	for _, mid := range mentionIDs {
		if _, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO message_mentions (message_id, conversation_id, seq, member_id) VALUES (?, ?, ?, ?)`,
			msgID, convID, seq, mid,
		); err != nil {
			return domain.Message{}, domain.WrapError(domain.CodeInternal, "insert mention", err)
		}
	}
	return domain.Message{
		ID:               msgID,
		SpaceID:          author.SpaceID,
		ConversationID:   convID,
		Seq:              seq,
		AuthorMemberID:   author.ID,
		AuthorName:       author.DisplayName,
		AuthorKind:       author.Kind,
		Kind:             kind,
		BodyMarkdown:     body,
		ActionKind:       actionKind,
		PayloadJSON:      payloadJSON,
		MentionAll:       mentionAll,
		MentionMemberIDs: mentionIDs,
		CreatedAt:        now,
	}, nil
}

func insertActionMessageTx(
	ctx context.Context,
	tx *sql.Tx,
	actor domain.Member,
	convID string,
	actionKind domain.ActionKind,
	payload map[string]any,
) (domain.Message, domain.SpaceEvent, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return domain.Message{}, domain.SpaceEvent{}, domain.WrapError(domain.CodeInternal, "marshal action payload", err)
	}
	msg, err := insertMessageTx(ctx, tx, convID, actor, domain.MessageKindAction, "", actionKind, string(raw), false, nil)
	if err != nil {
		return domain.Message{}, domain.SpaceEvent{}, err
	}
	ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
		"message_id":      msg.ID,
		"conversation_id": convID,
		"seq":             msg.Seq,
		"kind":            "action",
		"action_kind":     actionKind,
	})
	if err != nil {
		return domain.Message{}, domain.SpaceEvent{}, err
	}
	return msg, ev, nil
}

const heldUnreadLimit = 10

type heldUnread struct {
	Messages []domain.Message
	Omitted  int64
}

// checkFreshnessTx implements the Freshness Guard. If others posted after the actor's read_seq it
// returns the newest heldUnreadLimit of those messages, counts the rest, and advances read_seq to
// the newest one so a deliberate retry is not held again by messages the actor was already shown.
func checkFreshnessTx(ctx context.Context, tx *sql.Tx, convID, actorID string) (*heldUnread, error) {
	var readSeq int64
	_ = tx.QueryRowContext(ctx,
		`SELECT read_seq FROM conversation_states WHERE conversation_id = ? AND member_id = ?`,
		convID, actorID,
	).Scan(&readSeq)
	var total, maxSeq int64
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(MAX(seq), 0) FROM messages
		 WHERE conversation_id = ? AND seq > ? AND author_member_id <> ? AND deleted_at IS NULL`,
		convID, readSeq, actorID,
	).Scan(&total, &maxSeq); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "count unread", err)
	}
	if total == 0 {
		return nil, nil
	}
	fromSeq := readSeq
	if total > heldUnreadLimit {
		// Start right before the heldUnreadLimit-th newest unread message from others.
		if err := tx.QueryRowContext(ctx,
			`SELECT seq FROM messages
			 WHERE conversation_id = ? AND seq > ? AND author_member_id <> ? AND deleted_at IS NULL
			 ORDER BY seq DESC LIMIT 1 OFFSET ?`,
			convID, readSeq, actorID, heldUnreadLimit-1,
		).Scan(&fromSeq); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "locate unread window", err)
		}
		fromSeq--
	}
	msgs, err := queryMessages(ctx, tx, convID, fromSeq, heldUnreadLimit, actorID)
	if err != nil {
		return nil, err
	}
	if err := advanceReadSeqTx(ctx, tx, convID, actorID, maxSeq); err != nil {
		return nil, err
	}
	return &heldUnread{Messages: msgs, Omitted: total - int64(len(msgs))}, nil
}

func queryMessages(ctx context.Context, q queryer, convID string, afterSeq int64, limit int, excludeAuthorID string) ([]domain.Message, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if excludeAuthorID != "" {
		rows, err = q.QueryContext(ctx,
			`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
			        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
			 FROM messages msg
			 JOIN members m ON m.id = msg.author_member_id
			 WHERE msg.conversation_id = ? AND msg.seq > ? AND msg.author_member_id <> ? AND msg.deleted_at IS NULL
			 ORDER BY msg.seq ASC LIMIT ?`,
			convID, afterSeq, excludeAuthorID, limit,
		)
	} else {
		rows, err = q.QueryContext(ctx,
			`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
			        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
			 FROM messages msg
			 JOIN members m ON m.id = msg.author_member_id
			 WHERE msg.conversation_id = ? AND msg.seq > ? AND msg.deleted_at IS NULL
			 ORDER BY msg.seq ASC LIMIT ?`,
			convID, afterSeq, limit,
		)
	}
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "query messages", err)
	}
	defer rows.Close()

	msgs := make([]domain.Message, 0)
	for rows.Next() {
		var msg domain.Message
		var authorKind, kind, actionKind, createdAt string
		var mentionAll int
		var editedAt sql.NullString
		if err := rows.Scan(
			&msg.ID, &msg.SpaceID, &msg.ConversationID, &msg.Seq, &msg.AuthorMemberID, &msg.AuthorName, &authorKind,
			&kind, &msg.BodyMarkdown, &actionKind, &msg.PayloadJSON, &mentionAll, &createdAt, &editedAt,
		); err != nil {
			return nil, err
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
		msgs = append(msgs, msg)
	}
	return msgs, rows.Err()
}

// queryMessagesTail fetches the newest `limit` visible messages (or those strictly before `beforeSeq`),
// returning them in ascending seq order along with whether older visible messages remain. System
// activity rides along in the selected seq range without consuming the page size.
func queryMessagesTail(ctx context.Context, q queryer, convID string, beforeSeq int64, limit int) ([]domain.Message, bool, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if beforeSeq > 0 {
		rows, err = q.QueryContext(ctx,
			`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
			        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
			 FROM messages msg
			 JOIN members m ON m.id = msg.author_member_id
			 WHERE msg.conversation_id = ? AND msg.seq < ? AND msg.deleted_at IS NULL AND msg.kind <> 'system'
			 ORDER BY msg.seq DESC LIMIT ?`,
			convID, beforeSeq, limit+1,
		)
	} else {
		rows, err = q.QueryContext(ctx,
			`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
			        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
			 FROM messages msg
			 JOIN members m ON m.id = msg.author_member_id
			 WHERE msg.conversation_id = ? AND msg.deleted_at IS NULL AND msg.kind <> 'system'
			 ORDER BY msg.seq DESC LIMIT ?`,
			convID, limit+1,
		)
	}
	if err != nil {
		return nil, false, domain.WrapError(domain.CodeInternal, "query messages tail", err)
	}
	msgs, err := scanMessageRows(rows)
	if err != nil {
		return nil, false, err
	}
	hasMore := false
	if len(msgs) > limit {
		hasMore = true
		msgs = msgs[:limit]
	}
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	if len(msgs) == 0 {
		if beforeSeq > 0 {
			return msgs, hasMore, nil
		}
		system, err := querySystemMessages(ctx, q, convID, 0, int64(^uint64(0)>>1))
		if err != nil {
			return nil, false, err
		}
		if len(system) > limit {
			system = system[len(system)-limit:]
		}
		return system, false, nil
	}
	upperSeq := int64(^uint64(0) >> 1)
	if beforeSeq > 0 {
		upperSeq = beforeSeq - 1
	}
	system, err := querySystemMessages(ctx, q, convID, msgs[0].Seq, upperSeq)
	if err != nil {
		return nil, false, err
	}
	return mergeMessagesBySeq(msgs, system), hasMore, nil
}

func scanMessageRows(rows *sql.Rows) ([]domain.Message, error) {
	defer rows.Close()
	msgs := make([]domain.Message, 0)
	for rows.Next() {
		var msg domain.Message
		var authorKind, kind, actionKind, createdAt string
		var mentionAll int
		var editedAt sql.NullString
		if err := rows.Scan(
			&msg.ID, &msg.SpaceID, &msg.ConversationID, &msg.Seq, &msg.AuthorMemberID, &msg.AuthorName, &authorKind,
			&kind, &msg.BodyMarkdown, &actionKind, &msg.PayloadJSON, &mentionAll, &createdAt, &editedAt,
		); err != nil {
			return nil, err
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
		msgs = append(msgs, msg)
	}
	return msgs, rows.Err()
}

// querySystemMessages fills the system activity inside a visible page's seq range.
func querySystemMessages(ctx context.Context, q queryer, convID string, fromSeq, toSeq int64) ([]domain.Message, error) {
	rows, err := q.QueryContext(ctx,
		`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
		        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
		 FROM messages msg
		 JOIN members m ON m.id = msg.author_member_id
		 WHERE msg.conversation_id = ? AND msg.seq >= ? AND msg.seq <= ? AND msg.kind = 'system' AND msg.deleted_at IS NULL
		 ORDER BY msg.seq ASC`,
		convID, fromSeq, toSeq,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "query system messages", err)
	}
	return scanMessageRows(rows)
}

func mergeMessagesBySeq(a, b []domain.Message) []domain.Message {
	out := make([]domain.Message, 0, len(a)+len(b))
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		if a[i].Seq < b[j].Seq {
			out = append(out, a[i])
			i++
		} else {
			out = append(out, b[j])
			j++
		}
	}
	return append(append(out, a[i:]...), b[j:]...)
}

// loadBoundAttachmentsTx reads attachments just bound inside the same transaction.
func loadBoundAttachmentsTx(ctx context.Context, tx *sql.Tx, messageID string) []domain.Attachment {
	rows, err := tx.QueryContext(ctx,
		`SELECT a.id, a.space_id, a.uploader_member_id, a.name, a.media_type, a.size_bytes, a.created_at, ma.position
		 FROM message_attachments ma
		 JOIN attachments a ON a.id = ma.attachment_id
		 WHERE ma.message_id = ?
		 ORDER BY ma.position ASC`,
		messageID,
	)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []domain.Attachment
	for rows.Next() {
		var att domain.Attachment
		var createdAt string
		var pos int
		if err := rows.Scan(&att.ID, &att.SpaceID, &att.UploaderMemberID, &att.Name, &att.MediaType, &att.SizeBytes, &createdAt, &pos); err != nil {
			return nil
		}
		att.Index = pos + 1
		att.MessageID = messageID
		att.MediaType = inferAttachmentMediaType(att.Name, att.MediaType)
		att.CreatedAt = store.ParseTime(createdAt)
		out = append(out, att)
	}
	return out
}

type ListMessagesInput struct {
	ConversationID string
	AfterSeq       int64
	BeforeSeq      int64
	Latest         bool
	UnreadOnly     bool
	Limit          int
	MarkRead       bool
}

// AgentReadProgress reports the latest message sequence an agent has read in a conversation.
type AgentReadProgress struct {
	MemberID string `json:"member_id"`
	ReadSeq  int64  `json:"read_seq"`
}

// MessagePage is one read of a Conversation together with the viewer's attention state.
type MessagePage struct {
	Messages   []domain.Message    `json:"messages"`
	ReadSeq    int64               `json:"read_seq"`
	Following  bool                `json:"following"`
	Done       bool                `json:"done,omitempty"`
	HasMore    bool                `json:"has_more,omitempty"`
	AgentReads []AgentReadProgress `json:"agent_reads,omitempty"`
	Task       *domain.TaskSummary `json:"task,omitempty"`
	// Root is the channel or DM message a thread hangs off. It lives in the parent conversation,
	// so it is never part of Messages; nil when it was deleted.
	Root *domain.Message `json:"root,omitempty"`
}

func (s *Service) ListMessages(ctx context.Context, viewer domain.Member, in ListMessagesInput) (MessagePage, error) {
	c, err := canAccessConversation(ctx, s.store.ReadDB(), viewer, in.ConversationID)
	if err != nil {
		return MessagePage{}, err
	}
	var currentReadSeq, doneSeq int64
	var following bool
	_ = s.store.ReadDB().QueryRowContext(ctx,
		`SELECT read_seq, following, done_seq FROM conversation_states WHERE conversation_id = ? AND member_id = ?`,
		c.ID, viewer.ID,
	).Scan(&currentReadSeq, &following, &doneSeq)

	var msgs []domain.Message
	var hasMore bool
	if in.BeforeSeq > 0 || (in.Latest && in.AfterSeq == 0 && !in.UnreadOnly) {
		msgs, hasMore, err = queryMessagesTail(ctx, s.store.ReadDB(), c.ID, in.BeforeSeq, in.Limit)
	} else {
		afterSeq := in.AfterSeq
		if in.UnreadOnly && currentReadSeq > afterSeq {
			afterSeq = currentReadSeq
		}
		msgs, err = queryMessages(ctx, s.store.ReadDB(), c.ID, afterSeq, in.Limit, "")
	}
	if err != nil {
		return MessagePage{}, err
	}
	s.loadMessageAttachments(ctx, msgs)
	s.loadMessageReactions(ctx, viewer.ID, msgs)
	s.loadMessageRefs(ctx, viewer, msgs)

	// Enrich channel/DM root messages with thread reply summaries and attached tasks.
	if c.Kind != domain.ConversationThread && c.Kind != domain.ConversationTask && c.Kind != domain.ConversationArtifact && len(msgs) > 0 {
		s.loadThreadSummaries(ctx, msgs)
		s.loadAttachedTasks(ctx, msgs)
	}

	if in.MarkRead && len(msgs) > 0 {
		lastSeq := msgs[len(msgs)-1].Seq
		if lastSeq > currentReadSeq {
			_ = s.MarkRead(ctx, viewer, c.ID, lastSeq)
		}
	}
	agentReads := s.loadAgentReadProgress(ctx, c.ID)
	var taskSummary *domain.TaskSummary
	if c.Kind == domain.ConversationTask && c.TaskID != "" {
		taskSummary = s.loadTaskSummary(ctx, c.TaskID)
	}
	var root *domain.Message
	if c.Kind == domain.ConversationThread && c.RootMessageID != "" {
		root = s.loadThreadRoot(ctx, viewer, c.RootMessageID)
	}
	done := doneSeq > 0 && (c.NextSeq-1) <= doneSeq
	return MessagePage{Messages: msgs, ReadSeq: currentReadSeq, Following: following, Done: done, HasMore: hasMore, AgentReads: agentReads, Task: taskSummary, Root: root}, nil
}

// loadThreadRoot loads a thread's root message with its attachments, reactions, refs and tasks.
func (s *Service) loadThreadRoot(ctx context.Context, viewer domain.Member, messageID string) *domain.Message {
	var msg domain.Message
	var authorKind, kind, actionKind, createdAt string
	var mentionAll int
	var editedAt sql.NullString
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT msg.id, msg.space_id, msg.conversation_id, msg.seq, msg.author_member_id, m.display_name, m.kind,
		        msg.kind, msg.body_markdown, msg.action_kind, msg.payload_json, msg.mention_all, msg.created_at, msg.edited_at
		 FROM messages msg
		 JOIN members m ON m.id = msg.author_member_id
		 WHERE msg.id = ? AND msg.space_id = ? AND msg.deleted_at IS NULL`,
		messageID, viewer.SpaceID,
	).Scan(
		&msg.ID, &msg.SpaceID, &msg.ConversationID, &msg.Seq, &msg.AuthorMemberID, &msg.AuthorName, &authorKind,
		&kind, &msg.BodyMarkdown, &actionKind, &msg.PayloadJSON, &mentionAll, &createdAt, &editedAt,
	)
	if err != nil {
		return nil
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
	one := []domain.Message{msg}
	s.loadMessageAttachments(ctx, one)
	s.loadMessageReactions(ctx, viewer.ID, one)
	s.loadMessageRefs(ctx, viewer, one)
	s.loadAttachedTasks(ctx, one)
	return &one[0]
}

func (s *Service) loadTaskSummary(ctx context.Context, taskID string) *domain.TaskSummary {
	if taskID == "" {
		return nil
	}
	var sum domain.TaskSummary
	var statusStr string
	err := s.store.ReadDB().QueryRowContext(ctx,
		`SELECT t.id, t.number, t.title, t.status, COALESCE(t.assignee_member_id, ''), COALESCE(am.display_name, ''), t.revision
		 FROM tasks t
		 LEFT JOIN members am ON am.id = t.assignee_member_id
		 WHERE t.id = ?`,
		taskID,
	).Scan(&sum.ID, &sum.Number, &sum.Title, &statusStr, &sum.AssigneeMemberID, &sum.AssigneeName, &sum.Revision)
	if err != nil {
		return nil
	}
	sum.Status = domain.TaskStatus(statusStr)
	return &sum
}

// loadAttachedTasks populates AttachedTasks for a page of messages in one batch query.
func (s *Service) loadAttachedTasks(ctx context.Context, msgs []domain.Message) {
	if len(msgs) == 0 {
		return
	}
	placeholders := make([]string, len(msgs))
	args := make([]any, len(msgs))
	index := make(map[string]int, len(msgs))
	for i := range msgs {
		placeholders[i] = "?"
		args[i] = msgs[i].ID
		index[msgs[i].ID] = i
	}
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT t.id, t.space_id, t.number, t.channel_id, COALESCE(t.source_message_id, ''), COALESCE(t.conversation_id, ''),
		        t.title, t.description, t.status, t.creator_member_id, COALESCE(t.assignee_member_id, ''),
		        COALESCE(am.display_name, ''), COALESCE(am.kind, ''), t.revision,
		        COALESCE((SELECT COUNT(*) FROM messages tm WHERE tm.conversation_id = t.conversation_id AND tm.deleted_at IS NULL), 0),
		        t.created_at, t.updated_at
		 FROM tasks t
		 LEFT JOIN members am ON am.id = t.assignee_member_id
		 WHERE t.source_message_id IN (`+strings.Join(placeholders, ",")+`)
		 ORDER BY t.number ASC`,
		args...,
	)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var tk domain.Task
		var status, aKind, createdAt, updatedAt string
		if err := rows.Scan(
			&tk.ID, &tk.SpaceID, &tk.Number, &tk.ChannelID, &tk.SourceMessageID, &tk.ConversationID,
			&tk.Title, &tk.Description, &status, &tk.CreatorMemberID, &tk.AssigneeMemberID,
			&tk.AssigneeName, &aKind, &tk.Revision, &tk.MessageCount, &createdAt, &updatedAt,
		); err != nil {
			return
		}
		i, ok := index[tk.SourceMessageID]
		if !ok {
			continue
		}
		tk.Status = domain.TaskStatus(status)
		tk.AssigneeKind = domain.MemberKind(aKind)
		tk.CreatedAt = store.ParseTime(createdAt)
		tk.UpdatedAt = store.ParseTime(updatedAt)
		msgs[i].AttachedTasks = append(msgs[i].AttachedTasks, tk)
	}
}

func (s *Service) loadAgentReadProgress(ctx context.Context, convID string) []AgentReadProgress {
	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT cs.member_id, cs.read_seq
		 FROM conversation_states cs
		 JOIN members m ON m.id = cs.member_id
		 WHERE cs.conversation_id = ?
		   AND m.kind = 'agent'
		   AND m.retired_at IS NULL
		   AND cs.read_seq > 0
		 ORDER BY cs.read_seq DESC, cs.member_id ASC`,
		convID,
	)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []AgentReadProgress
	for rows.Next() {
		var p AgentReadProgress
		if err := rows.Scan(&p.MemberID, &p.ReadSeq); err == nil {
			out = append(out, p)
		}
	}
	return out
}

// ArchiveChannel marks a public or private channel read-only; no messages, reactions, task changes,
// or notifications can happen while archived.
