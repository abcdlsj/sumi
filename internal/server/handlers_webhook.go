package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/domain"
)

func (s *Server) handleListChannelWebhooks(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	webhooks, err := s.svc.ListChannelWebhooks(r.Context(), actor, convID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"webhooks": webhooks})
}

func (s *Server) handleCreateChannelWebhook(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	var body struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	res, err := s.svc.CreateChannelWebhook(r.Context(), actor, convID, body.Name)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleDeleteChannelWebhook(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	webhookID := chi.URLParam(r, "webhookID")
	if err := s.svc.DeleteChannelWebhook(r.Context(), actor, convID, webhookID); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleIncomingWebhook(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	raw, err := io.ReadAll(io.LimitReader(r.Body, 256*1024))
	if err != nil {
		writeError(w, domain.NewError(domain.CodeInvalidArgument, "failed to read webhook body"))
		return
	}

	var title, text string
	ghEvent := strings.ToLower(strings.TrimSpace(r.Header.Get("X-GitHub-Event")))
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	trimmed := strings.TrimSpace(string(raw))
	if ghEvent != "" && strings.HasPrefix(trimmed, "{") {
		title, text = formatGitHubWebhookEvent(ghEvent, raw)
	}
	if title == "" && text == "" {
		if strings.HasPrefix(ct, "application/json") || (ct == "" && strings.HasPrefix(trimmed, "{")) {
			var payload struct {
				Title        string `json:"title"`
				Body         string `json:"body"`
				BodyMarkdown string `json:"body_markdown"`
				Text         string `json:"text"`
				Message      string `json:"message"`
			}
			if err := json.Unmarshal(raw, &payload); err != nil {
				writeError(w, domain.NewError(domain.CodeInvalidArgument, "invalid JSON webhook payload"))
				return
			}
			title = payload.Title
			switch {
			case strings.TrimSpace(payload.BodyMarkdown) != "":
				text = payload.BodyMarkdown
			case strings.TrimSpace(payload.Body) != "":
				text = payload.Body
			case strings.TrimSpace(payload.Text) != "":
				text = payload.Text
			default:
				text = payload.Message
			}
		} else {
			text = trimmed
		}
	}

	if mention := strings.TrimSpace(r.URL.Query().Get("mention")); mention != "" {
		if !strings.HasPrefix(mention, "@") {
			mention = "@" + mention
		}
		if text != "" {
			text = mention + "\n\n" + text
		} else {
			text = mention
		}
	}

	res, err := s.svc.DeliverIncomingWebhook(r.Context(), app.DeliverWebhookInput{
		Token: token,
		Title: title,
		Body:  text,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func formatGitHubWebhookEvent(event string, raw []byte) (title, body string) {
	var p struct {
		Action string `json:"action"`
		Ref    string `json:"ref"`
		Zen    string `json:"zen"`
		Repo   struct {
			FullName string `json:"full_name"`
			HTMLURL  string `json:"html_url"`
		} `json:"repository"`
		Sender struct {
			Login string `json:"login"`
		} `json:"sender"`
		Commits []struct {
			ID      string `json:"id"`
			Message string `json:"message"`
			URL     string `json:"url"`
		} `json:"commits"`
		PullRequest struct {
			Number  int    `json:"number"`
			Title   string `json:"title"`
			HTMLURL string `json:"html_url"`
			Merged  bool   `json:"merged"`
			Body    string `json:"body"`
		} `json:"pull_request"`
		Issue struct {
			Number  int    `json:"number"`
			Title   string `json:"title"`
			HTMLURL string `json:"html_url"`
			Body    string `json:"body"`
		} `json:"issue"`
		Comment struct {
			Body    string `json:"body"`
			HTMLURL string `json:"html_url"`
		} `json:"comment"`
		WorkflowRun struct {
			Name       string `json:"name"`
			Status     string `json:"status"`
			Conclusion string `json:"conclusion"`
			HeadBranch string `json:"head_branch"`
			HTMLURL    string `json:"html_url"`
		} `json:"workflow_run"`
		Release struct {
			TagName string `json:"tag_name"`
			Name    string `json:"name"`
			HTMLURL string `json:"html_url"`
		} `json:"release"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return "", ""
	}
	repo := p.Repo.FullName
	sender := p.Sender.Login
	switch event {
	case "ping":
		return "GitHub webhook connected (" + repo + ")", strings.TrimSpace(p.Zen)
	case "push":
		branch := strings.TrimPrefix(p.Ref, "refs/heads/")
		title = repo + " push to `" + branch + "` by " + sender
		var lines []string
		for i, c := range p.Commits {
			if i >= 5 {
				lines = append(lines, "… and more commits")
				break
			}
			sha := c.ID
			if len(sha) > 7 {
				sha = sha[:7]
			}
			firstLine := strings.SplitN(strings.TrimSpace(c.Message), "\n", 2)[0]
			if c.URL != "" {
				lines = append(lines, "- [`"+sha+"`]("+c.URL+") "+firstLine)
			} else {
				lines = append(lines, "- `"+sha+"` "+firstLine)
			}
		}
		return title, strings.Join(lines, "\n")
	case "pull_request":
		act := p.Action
		if act == "closed" && p.PullRequest.Merged {
			act = "merged"
		}
		title = repo + " PR #" + itoa(p.PullRequest.Number) + " " + act + " by " + sender
		body = "[" + p.PullRequest.Title + "](" + p.PullRequest.HTMLURL + ")"
		return title, body
	case "issues":
		title = repo + " Issue #" + itoa(p.Issue.Number) + " " + p.Action + " by " + sender
		body = "[" + p.Issue.Title + "](" + p.Issue.HTMLURL + ")"
		return title, body
	case "issue_comment":
		title = repo + " comment on #" + itoa(p.Issue.Number) + " by " + sender
		snippet := strings.TrimSpace(p.Comment.Body)
		if len(snippet) > 300 {
			snippet = snippet[:300] + "…"
		}
		if p.Comment.HTMLURL != "" {
			body = snippet + "\n\n[View comment](" + p.Comment.HTMLURL + ")"
		} else {
			body = snippet
		}
		return title, body
	case "workflow_run":
		status := p.WorkflowRun.Conclusion
		if status == "" {
			status = p.WorkflowRun.Status
		}
		title = repo + " workflow `" + p.WorkflowRun.Name + "` " + status
		body = "Branch `" + p.WorkflowRun.HeadBranch + "`"
		if p.WorkflowRun.HTMLURL != "" {
			body += " · [View run](" + p.WorkflowRun.HTMLURL + ")"
		}
		return title, body
	case "release":
		name := p.Release.Name
		if name == "" {
			name = p.Release.TagName
		}
		title = repo + " release " + p.Action + ": " + name
		if p.Release.HTMLURL != "" {
			body = "[View release](" + p.Release.HTMLURL + ")"
		}
		return title, body
	default:
		if repo != "" {
			return repo + " · " + event + " (" + p.Action + ")", ""
		}
		return "", ""
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
