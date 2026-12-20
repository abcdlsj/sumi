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

const (
	// maxMeetingSegmentsPerCall bounds one transcript upload batch.
	maxMeetingSegmentsPerCall = 100
	// maxMeetingSegmentRunes bounds a single recognized sentence.
	maxMeetingSegmentRunes = 2000
	// maxMeetingSegments caps one meeting (about 10 hours of speech at one sentence every 4s).
	maxMeetingSegments   = 10000
	maxMeetingTitleRunes = 80
)

type StartMeetingInput struct {
	ChannelID     string `json:"channel_id"`
	Title         string `json:"title"`
	AgentMemberID string `json:"agent_member_id"`
	Capture       string `json:"capture"`
	Timezone      string `json:"timezone"`
}

type MeetingSegmentInput struct {
	Seq     int64                `json:"seq"`
	Source  domain.MeetingSource `json:"source"`
	StartMS int64                `json:"start_ms"`
	EndMS   int64                `json:"end_ms"`
	Text    string               `json:"text"`
}

type EndMeetingInput struct {
	AudioAttachmentIDs []string `json:"audio_attachment_ids"`
}

type MeetingTranscript struct {
	Meeting  domain.Meeting          `json:"meeting"`
	Segments []domain.MeetingSegment `json:"segments"`
	HasMore  bool                    `json:"has_more,omitempty"`
}

const meetingSelectColumns = `
	SELECT mt.id, mt.space_id, mt.channel_id, mt.conversation_id, mt.card_message_id, mt.title,
	       mt.started_by_member_id, COALESCE(sm.display_name, ''),
	       COALESCE(mt.agent_member_id, ''), COALESCE(am.display_name, ''),
	       mt.capture, mt.timezone, mt.status, mt.segment_count,
	       COALESCE(mt.artifact_id, ''), COALESCE(art.slug, ''),
	       mt.started_at, mt.ended_at
	FROM meetings mt
	LEFT JOIN members sm ON sm.id = mt.started_by_member_id
	LEFT JOIN members am ON am.id = mt.agent_member_id
	LEFT JOIN artifacts art ON art.id = mt.artifact_id AND art.deleted_at IS NULL`

func scanMeeting(row interface{ Scan(dest ...any) error }) (domain.Meeting, error) {
	var m domain.Meeting
	var status, startedAt string
	var endedAt sql.NullString
	if err := row.Scan(
		&m.ID, &m.SpaceID, &m.ChannelID, &m.ConversationID, &m.CardMessageID, &m.Title,
		&m.StartedByMemberID, &m.StartedByName,
		&m.AgentMemberID, &m.AgentName,
		&m.Capture, &m.Timezone, &status, &m.SegmentCount,
		&m.ArtifactID, &m.ArtifactSlug,
		&startedAt, &endedAt,
	); err != nil {
		return domain.Meeting{}, err
	}
	m.Status = domain.MeetingStatus(status)
	m.StartedAt = store.ParseTime(startedAt)
	if endedAt.Valid && endedAt.String != "" {
		t := store.ParseTime(endedAt.String)
		m.EndedAt = &t
	}
	return m, nil
}

// loadMeetingTx resolves a meeting by its id or by the thread conversation it lives in.
func loadMeetingTx(ctx context.Context, q queryer, spaceID, idOrConv string) (domain.Meeting, error) {
	m, err := scanMeeting(q.QueryRowContext(ctx,
		meetingSelectColumns+` WHERE mt.space_id = ? AND (mt.id = ? OR mt.conversation_id = ?)`,
		spaceID, idOrConv, idOrConv,
	))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Meeting{}, domain.NewError(domain.CodeNotFound, "meeting not found")
	}
	if err != nil {
		return domain.Meeting{}, domain.WrapError(domain.CodeInternal, "query meeting", err)
	}
	return m, nil
}

func meetingCardPayload(m domain.Meeting) string {
	p := domain.MeetingCardPayload{
		MeetingID:    m.ID,
		ThreadConvID: m.ConversationID,
		Title:        m.Title,
		Status:       m.Status,
		AgentName:    m.AgentName,
		SegmentCount: m.SegmentCount,
		ArtifactID:   m.ArtifactID,
		ArtifactSlug: m.ArtifactSlug,
	}
	if m.EndedAt != nil {
		p.DurationMS = m.EndedAt.Sub(m.StartedAt).Milliseconds()
	}
	raw, _ := json.Marshal(p)
	return string(raw)
}

// StartMeeting posts a meeting card into a channel and opens the card's thread as the meeting's home.
// Transcript segments are stored separately and never become messages.
func (s *Service) StartMeeting(ctx context.Context, actor domain.Member, in StartMeetingInput) (domain.Meeting, error) {
	if actor.Kind != domain.MemberKindHuman {
		return domain.Meeting{}, domain.NewError(domain.CodePermissionDenied, "only humans can start meetings")
	}
	title := strings.Join(strings.Fields(in.Title), " ")
	if len([]rune(title)) > maxMeetingTitleRunes {
		return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "meeting title must be at most 80 characters")
	}
	capture := strings.TrimSpace(in.Capture)
	if capture == "" {
		capture = domain.MeetingCaptureMic
	}
	if capture != domain.MeetingCaptureMic && capture != domain.MeetingCaptureMicSystem {
		return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "capture must be mic or mic+system")
	}
	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "invalid timezone: "+tz)
	}
	now := s.now()
	if title == "" {
		title = "Meeting " + now.In(loc).Format("2006-01-02 15:04")
	}

	var out domain.Meeting
	var events []domain.SpaceEvent
	err = s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		ch, err := canAccessConversation(ctx, tx, actor, strings.TrimSpace(in.ChannelID))
		if err != nil {
			return err
		}
		if ch.Kind != domain.ConversationPublic && ch.Kind != domain.ConversationPrivate {
			return domain.NewError(domain.CodeInvalidArgument, "meetings can only start in a channel")
		}
		if err := checkNotArchived(ctx, tx, ch); err != nil {
			return err
		}
		var active int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM meetings WHERE started_by_member_id = ? AND status = 'recording'`, actor.ID,
		).Scan(&active); err != nil {
			return domain.WrapError(domain.CodeInternal, "count active meetings", err)
		}
		if active > 0 {
			return domain.NewError(domain.CodeConflict, "you already have a meeting recording; end it first")
		}
		var agent domain.Member
		if id := strings.TrimSpace(in.AgentMemberID); id != "" {
			agent, err = loadMember(ctx, tx, id)
			if err != nil {
				return err
			}
			if agent.SpaceID != actor.SpaceID || agent.Kind != domain.MemberKindAgent || agent.RetiredAt != nil {
				return domain.NewError(domain.CodeInvalidArgument, "agent_member_id must be an active agent in this space")
			}
			if _, err := canAccessConversation(ctx, tx, agent, ch.ID); err != nil {
				return domain.NewError(domain.CodeInvalidArgument, agent.DisplayName+" is not a member of this channel")
			}
		}

		out = domain.Meeting{
			ID:                uuid.NewString(),
			SpaceID:           actor.SpaceID,
			ChannelID:         ch.ID,
			Title:             title,
			StartedByMemberID: actor.ID,
			StartedByName:     actor.DisplayName,
			AgentMemberID:     agent.ID,
			AgentName:         agent.DisplayName,
			Capture:           capture,
			Timezone:          tz,
			Status:            domain.MeetingRecording,
			StartedAt:         now,
		}
		card, err := insertMessageAtTx(ctx, tx, ch.ID, actor, domain.MessageKindAction, "", domain.ActionMeeting, "{}", false, nil, now)
		if err != nil {
			return err
		}
		if err := advanceReadSeqTx(ctx, tx, ch.ID, actor.ID, card.Seq); err != nil {
			return err
		}
		thread, _, err := ensureThreadConversationTx(ctx, tx, ch, card.ID)
		if err != nil {
			return err
		}
		out.CardMessageID = card.ID
		out.ConversationID = thread.ID
		if _, err := tx.ExecContext(ctx, `UPDATE messages SET payload_json = ? WHERE id = ?`, meetingCardPayload(out), card.ID); err != nil {
			return domain.WrapError(domain.CodeInternal, "write meeting card", err)
		}

		var agentArg any
		if agent.ID != "" {
			agentArg = agent.ID
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO meetings (id, space_id, channel_id, conversation_id, card_message_id, title,
				started_by_member_id, agent_member_id, capture, timezone, status, segment_count, started_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recording', 0, ?, ?)`,
			out.ID, out.SpaceID, out.ChannelID, out.ConversationID, out.CardMessageID, out.Title,
			out.StartedByMemberID, agentArg, out.Capture, out.Timezone,
			store.FormatTime(now), store.FormatTime(now),
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "insert meeting", err)
		}
		if err := setFollowingTx(ctx, tx, thread.ID, actor.ID, true); err != nil {
			return err
		}
		if agent.ID != "" {
			if err := setFollowingTx(ctx, tx, thread.ID, agent.ID, true); err != nil {
				return err
			}
		}

		for _, e := range []struct {
			kind    string
			payload map[string]any
		}{
			{"message.created", map[string]any{
				"message_id":      card.ID,
				"conversation_id": ch.ID,
				"seq":             card.Seq,
				"kind":            string(domain.MessageKindAction),
				"action_kind":     domain.ActionMeeting,
			}},
			{"conversation.created", map[string]any{
				"conversation_id":        thread.ID,
				"kind":                   "thread",
				"parent_conversation_id": ch.ID,
				"root_message_id":        card.ID,
			}},
			{"meeting.changed", map[string]any{"meeting_id": out.ID, "conversation_id": thread.ID, "status": string(out.Status)}},
		} {
			ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, e.kind, e.payload)
			if err != nil {
				return err
			}
			events = append(events, ev)
		}
		return nil
	})
	if err != nil {
		return domain.Meeting{}, err
	}
	s.dispatchPostCommit(events, nil)
	return out, nil
}

// AppendMeetingSegments stores recognized sentences. Segment seq is assigned by the recorder, so a
// retried batch is a no-op for rows already stored.
func (s *Service) AppendMeetingSegments(ctx context.Context, actor domain.Member, meetingID string, segs []MeetingSegmentInput) (domain.Meeting, error) {
	if len(segs) == 0 {
		return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "segments are required")
	}
	if len(segs) > maxMeetingSegmentsPerCall {
		return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, fmt.Sprintf("at most %d segments per call", maxMeetingSegmentsPerCall))
	}
	for i := range segs {
		sg := &segs[i]
		sg.Text = strings.TrimSpace(sg.Text)
		switch {
		case sg.Seq < 1:
			return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "segment seq must be >= 1")
		case sg.Source != domain.MeetingSourceMic && sg.Source != domain.MeetingSourceSystem:
			return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "segment source must be mic or system")
		case sg.StartMS < 0 || sg.EndMS < sg.StartMS:
			return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "segment times must satisfy 0 <= start_ms <= end_ms")
		case sg.Text == "":
			return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "segment text is required")
		case len([]rune(sg.Text)) > maxMeetingSegmentRunes:
			return domain.Meeting{}, domain.NewError(domain.CodeInvalidArgument, "segment text must be at most 2000 characters")
		}
	}

	var out domain.Meeting
	var events []domain.SpaceEvent
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		m, err := loadMeetingTx(ctx, tx, actor.SpaceID, meetingID)
		if err != nil {
			return err
		}
		if m.StartedByMemberID != actor.ID {
			return domain.NewError(domain.CodePermissionDenied, "only the member recording this meeting can add transcript")
		}
		if m.Status != domain.MeetingRecording {
			return domain.NewError(domain.CodeConflict, "meeting has ended")
		}
		now := store.FormatTime(s.now())
		added := 0
		for _, sg := range segs {
			res, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO meeting_segments (meeting_id, seq, source, speaker, start_ms, end_ms, text, created_at)
				VALUES (?, ?, ?, '', ?, ?, ?, ?)`,
				m.ID, sg.Seq, string(sg.Source), sg.StartMS, sg.EndMS, sg.Text, now,
			)
			if err != nil {
				return domain.WrapError(domain.CodeInternal, "insert meeting segment", err)
			}
			if n, _ := res.RowsAffected(); n > 0 {
				added++
			}
		}
		if added == 0 {
			out = m
			return nil
		}
		if m.SegmentCount+int64(added) > maxMeetingSegments {
			return domain.NewError(domain.CodeConflict, "meeting transcript is full; end this meeting and start a new one")
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE meetings SET segment_count = segment_count + ?, updated_at = ? WHERE id = ?`, added, now, m.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update meeting", err)
		}
		m.SegmentCount += int64(added)
		out = m
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "meeting.segments", map[string]any{
			"meeting_id":      m.ID,
			"conversation_id": m.ConversationID,
			"segment_count":   m.SegmentCount,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		return nil
	})
	if err != nil {
		return domain.Meeting{}, err
	}
	s.dispatchPostCommit(events, nil)
	return out, nil
}

// ReadMeetingTranscript returns segments after afterSeq for anyone who can see the meeting's thread.
func (s *Service) ReadMeetingTranscript(ctx context.Context, viewer domain.Member, idOrConv string, afterSeq int64, limit int) (MeetingTranscript, error) {
	q := s.store.ReadDB()
	m, err := loadMeetingTx(ctx, q, viewer.SpaceID, strings.TrimSpace(idOrConv))
	if err != nil {
		return MeetingTranscript{}, err
	}
	if _, err := canAccessConversation(ctx, q, viewer, m.ConversationID); err != nil {
		return MeetingTranscript{}, err
	}
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	segs, err := queryMeetingSegments(ctx, q, m.ID, afterSeq, limit+1)
	if err != nil {
		return MeetingTranscript{}, err
	}
	out := MeetingTranscript{Meeting: m, Segments: segs}
	if len(segs) > limit {
		out.Segments = segs[:limit]
		out.HasMore = true
	}
	return out, nil
}

func queryMeetingSegments(ctx context.Context, q queryer, meetingID string, afterSeq int64, limit int) ([]domain.MeetingSegment, error) {
	query := `SELECT seq, source, speaker, start_ms, end_ms, text FROM meeting_segments WHERE meeting_id = ? AND seq > ? ORDER BY seq ASC`
	args := []any{meetingID, afterSeq}
	if limit > 0 {
		query += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "query meeting segments", err)
	}
	defer rows.Close()
	segs := make([]domain.MeetingSegment, 0)
	for rows.Next() {
		var sg domain.MeetingSegment
		var source string
		if err := rows.Scan(&sg.Seq, &source, &sg.Speaker, &sg.StartMS, &sg.EndMS, &sg.Text); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan meeting segment", err)
		}
		sg.Source = domain.MeetingSource(source)
		segs = append(segs, sg)
	}
	if err := rows.Err(); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "iterate meeting segments", err)
	}
	return segs, nil
}

// EndMeeting closes the meeting, writes the transcript into a channel Artifact, attaches the
// recording to the meeting card, and wakes the assigned Agent with one mention in the thread.
func (s *Service) EndMeeting(ctx context.Context, actor domain.Member, meetingID string, in EndMeetingInput) (domain.Meeting, error) {
	var out domain.Meeting
	var events []domain.SpaceEvent
	var wakes []wakeTarget
	err := s.store.WithWriteTx(ctx, func(tx *sql.Tx) error {
		m, err := loadMeetingTx(ctx, tx, actor.SpaceID, meetingID)
		if err != nil {
			return err
		}
		if m.StartedByMemberID != actor.ID {
			return domain.NewError(domain.CodePermissionDenied, "only the member recording this meeting can end it")
		}
		if m.Status != domain.MeetingRecording {
			return domain.NewError(domain.CodeConflict, "meeting has already ended")
		}
		ch, err := loadConvMeta(ctx, tx, m.ChannelID)
		if err != nil {
			return err
		}
		if err := checkNotArchived(ctx, tx, ch); err != nil {
			return err
		}
		segs, err := queryMeetingSegments(ctx, tx, m.ID, 0, 0)
		if err != nil {
			return err
		}
		now := s.now()
		m.Status = domain.MeetingDone
		m.EndedAt = &now

		art, artEvents, err := s.createArtifactTx(ctx, tx, actor, CreateArtifactInput{
			// Titles are often CJK, which the derived slug drops; date + id prefix stays unique and readable.
			Slug:         meetingArtifactSlug(m),
			Title:        "Meeting notes: " + m.Title,
			BodyMarkdown: renderMeetingTranscript(m, segs),
			ChannelID:    m.ChannelID,
		})
		if err != nil {
			return err
		}
		events = append(events, artEvents...)
		m.ArtifactID = art.ID
		m.ArtifactSlug = art.Slug

		if _, err := tx.ExecContext(ctx,
			`UPDATE meetings SET status = 'done', artifact_id = ?, ended_at = ?, updated_at = ? WHERE id = ?`,
			art.ID, store.FormatTime(now), store.FormatTime(now), m.ID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "end meeting", err)
		}
		if len(in.AudioAttachmentIDs) > 0 {
			if err := bindAttachmentsTx(ctx, tx, actor, m.CardMessageID, m.SpaceID, in.AudioAttachmentIDs); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE messages SET payload_json = ?, edited_at = ? WHERE id = ?`,
			meetingCardPayload(m), store.FormatTime(now), m.CardMessageID,
		); err != nil {
			return domain.WrapError(domain.CodeInternal, "update meeting card", err)
		}
		ev, err := store.AppendEvent(ctx, tx, actor.SpaceID, "message.updated", map[string]any{
			"message_id":      m.CardMessageID,
			"conversation_id": m.ChannelID,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)

		thread, err := loadConvMeta(ctx, tx, m.ConversationID)
		if err != nil {
			return err
		}
		var mentionIDs []string
		var agent domain.Member
		if m.AgentMemberID != "" {
			agent, err = loadMember(ctx, tx, m.AgentMemberID)
			if err == nil && agent.RetiredAt == nil {
				if _, err := canAccessConversation(ctx, tx, agent, thread.ID); err == nil {
					mentionIDs = []string{agent.ID}
				}
			}
		}
		payload, err := json.Marshal(map[string]any{
			"meeting_id":    m.ID,
			"segment_count": m.SegmentCount,
			"artifact_id":   art.ID,
			"artifact_slug": art.Slug,
		})
		if err != nil {
			return domain.WrapError(domain.CodeInternal, "marshal meeting ended payload", err)
		}
		body := meetingEndedBody(m, art.Slug, len(mentionIDs) > 0, agent.DisplayName)
		msg, err := insertMessageAtTx(ctx, tx, thread.ID, actor, domain.MessageKindSystem, body, domain.ActionMeetingEnded, string(payload), false, mentionIDs, now)
		if err != nil {
			return err
		}
		if err := advanceReadSeqTx(ctx, tx, thread.ID, actor.ID, msg.Seq); err != nil {
			return err
		}
		ev, err = store.AppendEvent(ctx, tx, actor.SpaceID, "message.created", map[string]any{
			"message_id":             msg.ID,
			"conversation_id":        thread.ID,
			"parent_conversation_id": thread.ParentConversationID,
			"root_message_id":        thread.RootMessageID,
			"seq":                    msg.Seq,
			"kind":                   string(domain.MessageKindSystem),
			"action_kind":            domain.ActionMeetingEnded,
			"mentioned_member_ids":   mentionIDs,
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		ev, err = store.AppendEvent(ctx, tx, actor.SpaceID, "meeting.changed", map[string]any{
			"meeting_id": m.ID, "conversation_id": thread.ID, "status": string(m.Status),
		})
		if err != nil {
			return err
		}
		events = append(events, ev)
		if len(mentionIDs) > 0 {
			if w, ok := agentWakeForMemberTx(ctx, tx, agent.ID, thread.ID, "mention"); ok {
				wakes = append(wakes, w)
			}
		}
		out = m
		return nil
	})
	if err != nil {
		return domain.Meeting{}, err
	}
	s.dispatchPostCommit(events, wakes)
	return out, nil
}

// meetingEndedBody is what the assigned Agent reads when it wakes; the Web UI renders a one-line summary instead.
func meetingEndedBody(m domain.Meeting, artifactSlug string, hasAgent bool, agentName string) string {
	var b strings.Builder
	if hasAgent {
		fmt.Fprintf(&b, "@%s ", agentName)
	}
	fmt.Fprintf(&b, "Meeting \"%s\" ended with %d transcript segments. The raw transcript is in `artifact:%s`.", m.Title, m.SegmentCount, artifactSlug)
	if !hasAgent {
		return b.String()
	}
	b.WriteString("\n\nThe transcript comes from on-device speech recognition: expect homophone errors and split English names. " +
		"`我` is the recording member's microphone, `对方` is the other side of an online call, and `现场` is everyone in the room.\n\n" +
		"1. Read the transcript with `sumi artifact read " + artifactSlug + "`. Fix misrecognized names and terms using channel members, task titles, and repository context.\n" +
		"2. Put the notes at the top of the Artifact: conclusions, decisions, and action items with owners. Keep the corrected transcript below.\n" +
		"3. Act on the conclusions within your role: make small, clearly agreed code or doc changes directly; create Tasks for anything that needs confirmation or belongs to someone else.\n" +
		"4. Reply in this thread with what you changed, what you left, and anything you could not make out.")
	return b.String()
}

func meetingArtifactSlug(m domain.Meeting) string {
	loc, err := time.LoadLocation(m.Timezone)
	if err != nil {
		loc = time.UTC
	}
	return "meeting-" + m.StartedAt.In(loc).Format("20060102-1504") + "-" + strings.ReplaceAll(m.ID, "-", "")[:6]
}

func renderMeetingTranscript(m domain.Meeting, segs []domain.MeetingSegment) string {
	loc, err := time.LoadLocation(m.Timezone)
	if err != nil {
		loc = time.UTC
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\n\n", m.Title)
	start := m.StartedAt.In(loc)
	fmt.Fprintf(&b, "- Time: %s", start.Format("2006-01-02 15:04"))
	if m.EndedAt != nil {
		fmt.Fprintf(&b, " – %s (%s)", m.EndedAt.In(loc).Format("15:04"), formatMeetingDuration(m.EndedAt.Sub(m.StartedAt)))
	}
	fmt.Fprintf(&b, "\n- Recorded by: %s\n", m.StartedByName)
	if m.AgentName != "" {
		fmt.Fprintf(&b, "- Notes by: %s\n", m.AgentName)
	}
	b.WriteString("\n## Notes\n\n_Pending._\n\n## Transcript\n\n")
	if len(segs) == 0 {
		b.WriteString("_No speech was recognized._\n")
		return b.String()
	}
	for _, sg := range segs {
		fmt.Fprintf(&b, "- `%s` **%s**: %s\n", formatMeetingOffset(sg.StartMS), meetingSpeakerLabel(m, sg), escapeTranscriptLine(sg.Text))
	}
	return b.String()
}

func meetingSpeakerLabel(m domain.Meeting, sg domain.MeetingSegment) string {
	if sg.Speaker != "" {
		return sg.Speaker
	}
	if sg.Source == domain.MeetingSourceSystem {
		return "对方"
	}
	if m.Capture == domain.MeetingCaptureMicSystem {
		return "我"
	}
	return "现场"
}

func escapeTranscriptLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func formatMeetingOffset(ms int64) string {
	sec := ms / 1000
	if sec >= 3600 {
		return fmt.Sprintf("%d:%02d:%02d", sec/3600, sec/60%60, sec%60)
	}
	return fmt.Sprintf("%02d:%02d", sec/60, sec%60)
}

func formatMeetingDuration(d time.Duration) string {
	mins := int(d.Round(time.Minute) / time.Minute)
	if mins < 1 {
		return "<1 min"
	}
	if mins < 60 {
		return fmt.Sprintf("%d min", mins)
	}
	return fmt.Sprintf("%dh %02dm", mins/60, mins%60)
}
