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
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	trimmed := strings.TrimSpace(string(raw))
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
