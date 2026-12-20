package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
)

// Meeting recorder bridge. Recording state lives in the desktop process; the page drives the
// meeting on the Server with its own session and uses these endpoints only for local capture.

func (c *controlServer) listenReady(w http.ResponseWriter, r *http.Request, method string) bool {
	if !c.authorize(w, r) {
		return false
	}
	if r.Method != method {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return false
	}
	if c.listener == nil {
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Meeting recording is unavailable"})
		return false
	}
	return true
}

func writeListenError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errListenUnavailable):
		writeControlJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable", "message": "Meeting recording is unavailable on this Mac"})
	case errors.Is(err, errListenBusy):
		writeControlJSON(w, http.StatusConflict, map[string]string{"error": "busy", "message": "The recorder is already running"})
	case errors.Is(err, errListenBadMeeting):
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid meeting id"})
	default:
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal", "message": "Could not start the recorder"})
	}
}

func (c *controlServer) handleListenStatus(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodGet) {
		return
	}
	writeControlJSON(w, http.StatusOK, c.listener.status(r.Context()))
}

func (c *controlServer) handleListenPrepare(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodPost) {
		return
	}
	if err := c.listener.prepare(r.Context()); err != nil {
		writeListenError(w, err)
		return
	}
	writeControlJSON(w, http.StatusOK, c.listener.status(r.Context()))
}

func (c *controlServer) handleListenStart(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodPost) {
		return
	}
	var body struct {
		MeetingID string `json:"meeting_id"`
		System    bool   `json:"system"`
	}
	data, tooLarge, err := readBoundedBody(r.Body, 4096)
	if err != nil || tooLarge || json.Unmarshal(data, &body) != nil {
		writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_argument", "message": "Invalid request"})
		return
	}
	if err := c.listener.start(r.Context(), strings.TrimSpace(body.MeetingID), body.System); err != nil {
		if !errors.Is(err, errListenBusy) && !errors.Is(err, errListenBadMeeting) && !errors.Is(err, errListenUnavailable) {
			c.logger.Warn("Cannot start meeting recorder", "error", err.Error())
		}
		writeListenError(w, err)
		return
	}
	writeControlJSON(w, http.StatusOK, c.listener.status(r.Context()))
}

// handleListenDictate starts composer dictation; stop it with /stop?dictation=1.
func (c *controlServer) handleListenDictate(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodPost) {
		return
	}
	if err := c.listener.startDictation(r.Context()); err != nil {
		if errors.Is(err, errListenBusy) {
			writeControlJSON(w, http.StatusConflict, map[string]string{"error": "busy", "message": "Voice input is unavailable while a meeting is recording or the speech model is downloading."})
			return
		}
		if !errors.Is(err, errListenUnavailable) {
			c.logger.Warn("Cannot start dictation", "error", err.Error())
		}
		writeListenError(w, err)
		return
	}
	writeControlJSON(w, http.StatusOK, c.listener.status(r.Context()))
}

func (c *controlServer) handleListenStop(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodPost) {
		return
	}
	c.listener.stop(r.URL.Query().Get("dictation") == "1")
	writeControlJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (c *controlServer) handleListenEvents(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodGet) {
		return
	}
	after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
	writeControlJSON(w, http.StatusOK, map[string]any{
		"events": c.listener.eventsAfter(after),
		"status": c.listener.status(r.Context()),
	})
}

// handleListenFile streams a finished recording so the page can upload it as an attachment.
func (c *controlServer) handleListenFile(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodGet) {
		return
	}
	path, ok := c.listener.recordingFile(r.URL.Query().Get("meeting_id"), r.URL.Query().Get("source"))
	if !ok {
		writeControlJSON(w, http.StatusNotFound, map[string]string{"error": "not_found", "message": "Recording not found"})
		return
	}
	f, err := os.Open(path)
	if err != nil {
		writeControlJSON(w, http.StatusNotFound, map[string]string{"error": "not_found", "message": "Recording not found"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal", "message": "Cannot read recording"})
		return
	}
	w.Header().Set("Content-Type", "audio/mp4")
	http.ServeContent(w, r, "", st.ModTime(), f)
}

func (c *controlServer) handleListenDiscard(w http.ResponseWriter, r *http.Request) {
	if !c.listenReady(w, r, http.MethodPost) {
		return
	}
	if err := c.listener.discard(r.URL.Query().Get("meeting_id")); err != nil {
		writeListenError(w, err)
		return
	}
	writeControlJSON(w, http.StatusOK, map[string]any{"ok": true})
}
