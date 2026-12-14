package app

import (
	"context"
	"database/sql"
	"strings"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

// inlineReplyLimit is how many of a thread's newest replies ride along with the
// root message. The count stays authoritative; the previews are display only.
const inlineReplyLimit = 3

// loadThreadSummaries fills ThreadConvID, ReplyCount, LastReplyAt and the newest
// replies on every root message of a page, in two batch reads for the whole page.
func (s *Service) loadThreadSummaries(ctx context.Context, msgs []domain.Message) {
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
	in := strings.Join(placeholders, ",")

	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT th.root_message_id, th.id, COUNT(rm.id), MAX(rm.created_at)
		 FROM conversations th
		 LEFT JOIN messages rm ON rm.conversation_id = th.id AND rm.deleted_at IS NULL
		 WHERE th.kind = 'thread' AND th.root_message_id IN (`+in+`)
		 GROUP BY th.root_message_id, th.id`,
		args...,
	)
	if err != nil {
		return
	}
	for rows.Next() {
		var rootID, threadID string
		var replyCount int64
		var lastReply sql.NullString
		if err := rows.Scan(&rootID, &threadID, &replyCount, &lastReply); err != nil {
			break
		}
		i, ok := index[rootID]
		if !ok {
			continue
		}
		msgs[i].ThreadConvID = threadID
		msgs[i].ReplyCount = replyCount
		if lastReply.Valid {
			t := store.ParseTime(lastReply.String)
			msgs[i].LastReplyAt = &t
		}
	}
	_ = rows.Close()

	replyArgs := make([]any, 0, len(args)+1)
	replyArgs = append(replyArgs, args...)
	replyArgs = append(replyArgs, inlineReplyLimit)
	rows, err = s.store.ReadDB().QueryContext(ctx,
		`SELECT root_message_id, id, seq, author_member_id, author_name, author_kind, body_markdown, created_at
		 FROM (
		   SELECT th.root_message_id AS root_message_id, rm.id AS id, rm.seq AS seq,
		          rm.author_member_id AS author_member_id,
		          COALESCE(m.display_name, '') AS author_name, COALESCE(m.kind, '') AS author_kind,
		          rm.body_markdown AS body_markdown, rm.created_at AS created_at,
		          ROW_NUMBER() OVER (PARTITION BY th.root_message_id ORDER BY rm.seq DESC) AS rn
		   FROM conversations th
		   JOIN messages rm ON rm.conversation_id = th.id AND rm.deleted_at IS NULL AND rm.kind = 'text'
		   LEFT JOIN members m ON m.id = rm.author_member_id
		   WHERE th.kind = 'thread' AND th.root_message_id IN (`+in+`)
		 )
		 WHERE rn <= ?
		 ORDER BY root_message_id ASC, seq ASC`,
		replyArgs...,
	)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var rootID string
		var reply domain.ThreadReplyPreview
		var authorKind, body, createdAt string
		if err := rows.Scan(&rootID, &reply.MessageID, &reply.Seq, &reply.AuthorID, &reply.AuthorName, &authorKind, &body, &createdAt); err != nil {
			return
		}
		i, ok := index[rootID]
		if !ok {
			continue
		}
		reply.AuthorKind = domain.MemberKind(authorKind)
		reply.Preview = previewText(body)
		reply.CreatedAt = store.ParseTime(createdAt)
		msgs[i].LatestReplies = append(msgs[i].LatestReplies, reply)
	}
}

// ListChannelThreads returns all non-empty threads belonging to a channel or DM,
// annotated with the viewer's unread / following / done state and latest reply preview.
func (s *Service) ListChannelThreads(ctx context.Context, viewer domain.Member, convID string) ([]domain.ChannelThread, error) {
	c, err := canAccessConversation(ctx, s.store.ReadDB(), viewer, convID)
	if err != nil {
		return nil, err
	}
	if c.Kind != domain.ConversationPublic && c.Kind != domain.ConversationPrivate && c.Kind != domain.ConversationDM {
		return nil, domain.NewError(domain.CodeInvalidArgument, "threads can only be listed on channels or DMs")
	}

	rows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT th.id, th.root_message_id, th.next_seq,
		        root.author_member_id, COALESCE(ra.display_name, ''), root.body_markdown,
		        COUNT(rm.id) AS reply_count,
		        MAX(rm.created_at) AS last_reply_at,
		        COALESCE(cs.read_seq, 0) AS read_seq,
		        COALESCE(cs.done_seq, 0) AS done_seq,
		        COALESCE(cs.following, 0) AS following,
		        SUM(CASE WHEN rm.seq > COALESCE(cs.read_seq, 0) THEN 1 ELSE 0 END) AS unread_count
		 FROM conversations th
		 JOIN messages root ON root.id = th.root_message_id AND root.deleted_at IS NULL
		 LEFT JOIN members ra ON ra.id = root.author_member_id
		 JOIN messages rm ON rm.conversation_id = th.id AND rm.deleted_at IS NULL
		 LEFT JOIN conversation_states cs ON cs.conversation_id = th.id AND cs.member_id = ?
		 WHERE th.kind = 'thread' AND th.parent_conversation_id = ?
		 GROUP BY th.id, th.root_message_id, th.next_seq, root.author_member_id, ra.display_name, root.body_markdown, cs.read_seq, cs.done_seq, cs.following
		 HAVING COUNT(rm.id) > 0
		 ORDER BY last_reply_at DESC`,
		viewer.ID, c.ID,
	)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list channel threads", err)
	}
	threads := make([]domain.ChannelThread, 0)
	index := make(map[string]int)
	for rows.Next() {
		var t domain.ChannelThread
		var nextSeq int64
		var rootBody, lastReplyAt string
		var followingInt int
		if err := rows.Scan(
			&t.ThreadConvID, &t.RootMessageID, &nextSeq,
			&t.RootAuthorID, &t.RootAuthorName, &rootBody,
			&t.ReplyCount, &lastReplyAt,
			&t.ReadSeq, &t.DoneSeq, &followingInt, &t.UnreadCount,
		); err != nil {
			_ = rows.Close()
			return nil, domain.WrapError(domain.CodeInternal, "scan channel thread", err)
		}
		t.RootPreview = previewText(rootBody)
		t.LatestSeq = nextSeq - 1
		if t.LatestSeq < 0 {
			t.LatestSeq = 0
		}
		t.Following = followingInt != 0
		t.Done = t.DoneSeq > 0 && t.LatestSeq <= t.DoneSeq
		t.Active = !t.Done && (t.UnreadCount > 0 || t.Following)
		t.LastReplyAt = store.ParseTime(lastReplyAt)
		index[t.ThreadConvID] = len(threads)
		threads = append(threads, t)
	}
	if err := rows.Close(); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "close channel threads", err)
	}
	if len(threads) == 0 {
		return threads, nil
	}

	placeholders := make([]string, len(threads))
	args := make([]any, len(threads))
	for i := range threads {
		placeholders[i] = "?"
		args[i] = threads[i].ThreadConvID
	}
	in := strings.Join(placeholders, ",")

	latestRows, err := s.store.ReadDB().QueryContext(ctx,
		`SELECT conversation_id, author_name, body_markdown
		 FROM (
		   SELECT rm.conversation_id AS conversation_id,
		          COALESCE(m.display_name, '') AS author_name,
		          rm.body_markdown AS body_markdown,
		          ROW_NUMBER() OVER (PARTITION BY rm.conversation_id ORDER BY rm.seq DESC) AS rn
		   FROM messages rm
		   LEFT JOIN members m ON m.id = rm.author_member_id
		   WHERE rm.conversation_id IN (`+in+`) AND rm.deleted_at IS NULL
		 )
		 WHERE rn = 1`,
		args...,
	)
	if err != nil {
		return threads, nil
	}
	defer latestRows.Close()
	for latestRows.Next() {
		var threadID, authorName, body string
		if err := latestRows.Scan(&threadID, &authorName, &body); err != nil {
			break
		}
		if i, ok := index[threadID]; ok {
			threads[i].LastReplyAuthor = authorName
			threads[i].LastReplyPreview = previewText(body)
		}
	}
	return threads, nil
}
