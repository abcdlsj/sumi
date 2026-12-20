package server

import (
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/abcdlsj/sumi/internal/app"
	"github.com/abcdlsj/sumi/internal/domain"
)

func (s *Server) handleStartMeeting(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body app.StartMeetingInput
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	m, err := s.svc.StartMeeting(r.Context(), actor, body)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"meeting": m})
}

func (s *Server) handleAppendMeetingSegments(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body struct {
		Segments []app.MeetingSegmentInput `json:"segments"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	m, err := s.svc.AppendMeetingSegments(r.Context(), actor, chi.URLParam(r, "meetingID"), body.Segments)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"meeting": m})
}

func (s *Server) handleEndMeeting(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	var body app.EndMeetingInput
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, err)
		return
	}
	m, err := s.svc.EndMeeting(r.Context(), actor, chi.URLParam(r, "meetingID"), body)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"meeting": m})
}

// handleReadMeeting accepts a meeting id or the id of the thread the meeting lives in.
func (s *Server) handleReadMeeting(w http.ResponseWriter, r *http.Request, actor domain.Member) {
	afterSeq, _ := strconv.ParseInt(r.URL.Query().Get("after_seq"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	out, err := s.svc.ReadMeetingTranscript(r.Context(), actor, chi.URLParam(r, "meetingID"), afterSeq, limit)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}
