package server

import (
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/domain"
)

func (s *Server) handleListArtifacts(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	q := r.URL.Query()
	pinnedOnly := q.Get("pinned") == "1" || q.Get("pinned") == "true"
	deletedOnly := q.Get("deleted") == "only" || q.Get("deleted") == "1" || q.Get("deleted") == "true"
	artifacts, err := s.svc.ListArtifacts(r.Context(), actor, app.ListArtifactsFilter{
		PinnedOnly:  pinnedOnly,
		DeletedOnly: deletedOnly,
		ChannelID:   q.Get("channel_id"),
		Query:       q.Get("q"),
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"artifacts": artifacts})
}

func (s *Server) handleCreateArtifact(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body struct {
		Slug         string `json:"slug"`
		Title        string `json:"title"`
		Summary      string `json:"summary"`
		BodyMarkdown string `json:"body_markdown"`
		ChannelID    string `json:"channel_id"`
		Pinned       bool   `json:"pinned"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	art, err := s.svc.CreateArtifact(r.Context(), actor, app.CreateArtifactInput{
		Slug:         body.Slug,
		Title:        body.Title,
		Summary:      body.Summary,
		BodyMarkdown: body.BodyMarkdown,
		ChannelID:    body.ChannelID,
		Pinned:       body.Pinned,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"artifact": art})
}

func (s *Server) handleGetArtifact(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	art, err := s.svc.GetArtifact(r.Context(), actor, chi.URLParam(r, "artifactID"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"artifact": art})
}

func (s *Server) handleUpdateArtifact(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body struct {
		Title           *string               `json:"title"`
		Summary         *string               `json:"summary"`
		BodyMarkdown    *string               `json:"body_markdown"`
		Edits           []domain.ArtifactEdit `json:"edits"`
		ChannelID       *string               `json:"channel_id"`
		Pinned          *bool                 `json:"pinned"`
		ChangeNote      string                `json:"change_note"`
		ExpectedVersion int64                 `json:"expected_version"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	art, err := s.svc.UpdateArtifact(r.Context(), actor, app.UpdateArtifactInput{
		ArtifactID:      chi.URLParam(r, "artifactID"),
		Title:           body.Title,
		Summary:         body.Summary,
		BodyMarkdown:    body.BodyMarkdown,
		Edits:           body.Edits,
		ChannelID:       body.ChannelID,
		Pinned:          body.Pinned,
		ChangeNote:      body.ChangeNote,
		ExpectedVersion: body.ExpectedVersion,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"artifact": art})
}

func (s *Server) handleDeleteArtifact(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	permanent := r.URL.Query().Get("permanent") == "1" || r.URL.Query().Get("permanent") == "true"
	if err := s.svc.DeleteArtifact(r.Context(), actor, chi.URLParam(r, "artifactID"), permanent); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "permanent": permanent})
}

func (s *Server) handleRestoreArtifact(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	art, err := s.svc.RestoreArtifact(r.Context(), actor, chi.URLParam(r, "artifactID"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"artifact": art})
}

func (s *Server) handleListArtifactRevisions(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	revs, err := s.svc.ListArtifactRevisions(r.Context(), actor, chi.URLParam(r, "artifactID"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revisions": revs})
}

func (s *Server) handleGetArtifactRevision(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	ver, err := strconv.ParseInt(chi.URLParam(r, "version"), 10, 64)
	if err != nil || ver <= 0 {
		writeError(w, domain.NewError(domain.CodeInvalidArgument, "version must be a positive integer"))
		return
	}
	rev, err := s.svc.GetArtifactRevision(r.Context(), actor, chi.URLParam(r, "artifactID"), ver)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revision": rev})
}

func (s *Server) handleEnsureArtifactConv(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	art, err := s.svc.EnsureArtifactConversation(r.Context(), actor, chi.URLParam(r, "artifactID"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"artifact": art})
}

func (s *Server) handleShareArtifact(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body struct {
		ConversationID string `json:"conversation_id"`
		BodyMarkdown   string `json:"body_markdown"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	if body.ConversationID == "" {
		writeError(w, domain.NewError(domain.CodeInvalidArgument, "conversation_id is required"))
		return
	}
	msg, err := s.svc.ShareArtifact(r.Context(), actor, chi.URLParam(r, "artifactID"), body.ConversationID, body.BodyMarkdown)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"message": msg})
}

func (s *Server) handleListArtifactAnnotations(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	res, err := s.svc.ListArtifactAnnotations(r.Context(), actor, chi.URLParam(r, "artifactID"), r.URL.Query().Get("status"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCreateArtifactAnnotation(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body struct {
		Quote        string `json:"quote"`
		Prefix       string `json:"prefix"`
		Suffix       string `json:"suffix"`
		BodyMarkdown string `json:"body_markdown"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	msg, err := s.svc.CreateArtifactAnnotation(r.Context(), actor, chi.URLParam(r, "artifactID"), app.CreateArtifactAnnotationInput{
		Quote:        body.Quote,
		Prefix:       body.Prefix,
		Suffix:       body.Suffix,
		BodyMarkdown: body.BodyMarkdown,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"message": msg})
}

func (s *Server) handleResolveArtifactAnnotation(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body struct {
		Resolved bool `json:"resolved"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	msg, err := s.svc.ResolveArtifactAnnotation(r.Context(), actor, chi.URLParam(r, "artifactID"), chi.URLParam(r, "messageID"), body.Resolved)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}
