package app

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/store"
)

const (
	recapConversations        = 5
	recapMessagesPerConv      = 10
	recapMessages             = 25
	recapMessageMaxRunes      = 2000
	recapSteps                = 30
	recapTasks                = 10
	recapConversationLookback = 7 * 24 * time.Hour
	// recapMessageMaxAge drops old messages: in a short recap an old request reads as a live one.
	recapMessageMaxAge = 72 * time.Hour
)

// AgentRecap is a bounded, read-only digest of an Agent's recent work. Computers hand it to a
// fresh runtime session so a session rotation does not erase what the Agent was doing.
type AgentRecap struct {
	// Messages are the latest messages of the conversations the Agent most recently worked in,
	// oldest first. Reading them never advances read_seq.
	Messages []RecapMessage `json:"messages"`
	// Steps are the Agent's latest tool steps, oldest first.
	Steps []domain.AgentActivityStep `json:"steps"`
	// Tasks are the Agent's assigned tasks that are not done or closed.
	Tasks []domain.Task `json:"tasks"`
}

// RecapMessage is one message in an AgentRecap, labeled with the CLI target of its conversation.
type RecapMessage struct {
	Target     string            `json:"target"`
	Seq        int64             `json:"seq"`
	AuthorName string            `json:"author_display_name"`
	AuthorKind domain.MemberKind `json:"author_kind,omitempty"`
	Body       string            `json:"body_markdown"`
	CreatedAt  time.Time         `json:"created_at"`
}

// AgentRecap assembles the recap for agent. Conversations the Agent can no longer access are
// skipped rather than failing the whole recap.
func (s *Service) AgentRecap(ctx context.Context, agent domain.Member) (AgentRecap, error) {
	out := AgentRecap{Messages: []RecapMessage{}, Steps: []domain.AgentActivityStep{}, Tasks: []domain.Task{}}

	convIDs, err := s.recentAgentConversations(ctx, agent)
	if err != nil {
		return AgentRecap{}, err
	}
	if len(convIDs) > 0 {
		cutoff := time.Now().Add(-recapMessageMaxAge)
		targets := map[string]string{}
		if convs, err := s.ListAgentConversations(ctx, agent); err == nil {
			for _, c := range convs {
				targets[c.ID] = c.Target
			}
		}
		for _, convID := range convIDs {
			page, err := s.ListMessages(ctx, agent, ListMessagesInput{ConversationID: convID, Latest: true, Limit: recapMessagesPerConv})
			if err != nil {
				continue
			}
			target := targets[convID]
			if target == "" {
				target = "thread:" + convID
			}
			for _, m := range page.Messages {
				body := strings.TrimSpace(m.BodyMarkdown)
				if m.DeletedAt != nil || body == "" || m.CreatedAt.Before(cutoff) {
					continue
				}
				out.Messages = append(out.Messages, RecapMessage{
					Target:     target,
					Seq:        m.Seq,
					AuthorName: m.AuthorName,
					AuthorKind: m.AuthorKind,
					Body:       truncateRunes(body, recapMessageMaxRunes),
					CreatedAt:  m.CreatedAt,
				})
			}
		}
		sort.SliceStable(out.Messages, func(i, j int) bool { return out.Messages[i].CreatedAt.After(out.Messages[j].CreatedAt) })
		if len(out.Messages) > recapMessages {
			out.Messages = out.Messages[:recapMessages]
		}
		for i, j := 0, len(out.Messages)-1; i < j; i, j = i+1, j-1 {
			out.Messages[i], out.Messages[j] = out.Messages[j], out.Messages[i]
		}
	}

	if hist, err := s.ListAgentActivity(ctx, agent, agent.ID, recapSteps); err == nil {
		out.Steps = hist.Steps
	}

	if tasks, err := s.ListTasks(ctx, agent, "active", "mine"); err == nil {
		if len(tasks) > recapTasks {
			tasks = tasks[:recapTasks]
		}
		out.Tasks = tasks
	}
	return out, nil
}

// recentAgentConversations returns the conversations the Agent most recently ran turns in,
// newest first.
func (s *Service) recentAgentConversations(ctx context.Context, agent domain.Member) ([]string, error) {
	since := store.FormatTime(time.Now().Add(-recapConversationLookback))
	rows, err := s.store.ReadDB().QueryContext(ctx, `
		SELECT conversation_id FROM agent_turn_usage
		WHERE space_id = ? AND member_id = ? AND conversation_id <> '' AND ended_at >= ?
		GROUP BY conversation_id
		ORDER BY MAX(ended_at) DESC
		LIMIT ?
	`, agent.SpaceID, agent.ID, since, recapConversations)
	if err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "list recent agent conversations", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, domain.WrapError(domain.CodeInternal, "scan recent agent conversation", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, domain.WrapError(domain.CodeInternal, "iterate recent agent conversations", err)
	}
	return ids, nil
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return s
	}
	n := 0
	for i := range s {
		if n == max {
			return s[:i] + "…"
		}
		n++
	}
	return s
}
