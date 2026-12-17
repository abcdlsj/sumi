package server

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/domain"
)

func (s *Server) handleListChannelSchedules(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	schedules, err := s.svc.ListChannelSchedules(r.Context(), actor, convID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"schedules": schedules})
}

func (s *Server) handleCreateChannelSchedule(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	var body app.CreateChannelScheduleInput
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	sc, err := s.svc.CreateChannelSchedule(r.Context(), actor, convID, body)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"schedule": sc})
}

func (s *Server) handleUpdateChannelSchedule(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	scheduleID := chi.URLParam(r, "scheduleID")
	var body app.UpdateChannelScheduleInput
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	sc, err := s.svc.UpdateChannelSchedule(r.Context(), actor, convID, scheduleID, body)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"schedule": sc})
}

func (s *Server) handleDeleteChannelSchedule(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	scheduleID := chi.URLParam(r, "scheduleID")
	if err := s.svc.DeleteChannelSchedule(r.Context(), actor, convID, scheduleID); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRunChannelScheduleNow(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	convID := chi.URLParam(r, "convID")
	scheduleID := chi.URLParam(r, "scheduleID")
	res, err := s.svc.RunChannelScheduleNow(r.Context(), actor, convID, scheduleID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListAgentSchedules(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	schedules, err := s.svc.ListAgentSchedules(r.Context(), actor)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"schedules": schedules})
}

func (s *Server) handleCreateAgentSchedule(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body app.CreateAgentScheduleInput
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	sc, err := s.svc.CreateAgentSchedule(r.Context(), actor, body)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"schedule": sc})
}

func (s *Server) handleDeleteAgentSchedule(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	if err := s.svc.DeleteAgentSchedule(r.Context(), actor, chi.URLParam(r, "scheduleID")); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
