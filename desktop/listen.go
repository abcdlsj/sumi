package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sync"
	"time"
)

// listenEvent is one JSON line from sumi-listen, numbered so the page can poll with ?after=.
type listenEvent struct {
	N       int64           `json:"n"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

type listenStatus struct {
	Available   bool   `json:"available"`
	Reason      string `json:"reason,omitempty"`
	ModelsReady bool   `json:"models_ready"`
	Preparing   bool   `json:"preparing"`
	Recording   bool   `json:"recording"`
	// Dictation is true while the running session is composer dictation rather than a meeting.
	Dictation bool               `json:"dictation,omitempty"`
	MeetingID string             `json:"meeting_id,omitempty"`
	Levels    map[string]float64 `json:"levels,omitempty"`
}

// maxListenEvents bounds buffered events per session (segments, errors, progress, done).
const maxListenEvents = 20000

var meetingIDRe = regexp.MustCompile(`^[0-9a-f-]{36}$`)

// listener supervises the bundled sumi-listen helper. Only one recording runs at a time; the page
// owns the meeting on the Server and only uses this to capture, recognize, and fetch the audio.
type listener struct {
	bin     string
	dataDir string
	logger  *slog.Logger

	mu        sync.Mutex
	probed    bool
	probeErr  string
	ready     bool
	preparing bool
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	meetingID string
	dictation bool
	events    []listenEvent
	nextN     int64
	levels    map[string]float64
	files     map[string]string
}

func newListener(dataDir string, logger *slog.Logger) *listener {
	bin := ""
	if exe, err := os.Executable(); err == nil {
		bin = filepath.Join(filepath.Dir(exe), "sumi-listen")
	}
	return &listener{bin: bin, dataDir: dataDir, logger: logger}
}

func (l *listener) recordingsDir(meetingID string) string {
	return filepath.Join(l.dataDir, "meetings", meetingID)
}

// probe runs `sumi-listen status` once; a missing binary or an OS too old to load it marks the
// feature unavailable instead of failing later at record time.
func (l *listener) probe(ctx context.Context) {
	l.mu.Lock()
	if l.probed {
		l.mu.Unlock()
		return
	}
	l.mu.Unlock()
	reason := ""
	ready := false
	switch {
	case goruntime.GOOS != "darwin" || goruntime.GOARCH != "arm64":
		reason = "Meeting recording needs an Apple Silicon Mac."
	case l.bin == "":
		reason = "Meeting recorder is not bundled with this build."
	default:
		if _, err := os.Stat(l.bin); err != nil {
			reason = "Meeting recorder is not bundled with this build."
			break
		}
		pctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		out, err := exec.CommandContext(pctx, l.bin, "status").Output()
		cancel()
		if err != nil {
			reason = "Meeting recording needs macOS 14.2 or later."
			break
		}
		var st struct {
			ModelsReady bool `json:"models_ready"`
		}
		if json.Unmarshal(firstLine(out), &st) == nil {
			ready = st.ModelsReady
		}
	}
	l.mu.Lock()
	l.probed = true
	l.probeErr = reason
	l.ready = ready
	l.mu.Unlock()
}

func firstLine(b []byte) []byte {
	for i, c := range b {
		if c == '\n' {
			return b[:i]
		}
	}
	return b
}

func (l *listener) status(ctx context.Context) listenStatus {
	l.probe(ctx)
	l.mu.Lock()
	defer l.mu.Unlock()
	st := listenStatus{
		Available:   l.probeErr == "",
		Reason:      l.probeErr,
		ModelsReady: l.ready,
		Preparing:   l.preparing,
		Recording:   l.cmd != nil,
		Dictation:   l.cmd != nil && l.dictation,
		MeetingID:   l.meetingID,
	}
	if len(l.levels) > 0 {
		st.Levels = make(map[string]float64, len(l.levels))
		for k, v := range l.levels {
			st.Levels[k] = v
		}
	}
	return st
}

var (
	errListenUnavailable = errors.New("unavailable")
	errListenBusy        = errors.New("busy")
	errListenBadMeeting  = errors.New("invalid meeting id")
)

// prepare downloads and compiles the speech models in the background; progress events go to the
// same buffer the recording uses so the page can show one progress bar.
func (l *listener) prepare(ctx context.Context) error {
	l.probe(ctx)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.probeErr != "" {
		return errListenUnavailable
	}
	if l.preparing || l.cmd != nil || l.ready {
		return nil
	}
	cmd := exec.Command(l.bin, "prepare")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = &logWriter{logger: l.logger}
	if err := cmd.Start(); err != nil {
		return err
	}
	l.preparing = true
	l.resetEventsLocked()
	go func() {
		l.pump(stdout)
		err := cmd.Wait()
		l.mu.Lock()
		l.preparing = false
		if err == nil {
			l.ready = true
		}
		l.mu.Unlock()
	}()
	return nil
}

func (l *listener) start(ctx context.Context, meetingID string, system bool) error {
	if !meetingIDRe.MatchString(meetingID) {
		return errListenBadMeeting
	}
	l.probe(ctx)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.probeErr != "" {
		return errListenUnavailable
	}
	if l.cmd != nil || l.preparing {
		return errListenBusy
	}
	dir := l.recordingsDir(meetingID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	args := []string{"record", "--out", dir}
	if system {
		args = append(args, "--system")
	}
	return l.spawnLocked(args, meetingID, false)
}

// startDictation runs a microphone-only session for the composer. It keeps no audio and shares
// the single recorder slot with meetings, so it is refused while a meeting records.
func (l *listener) startDictation(ctx context.Context) error {
	l.probe(ctx)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.probeErr != "" {
		return errListenUnavailable
	}
	if l.cmd != nil || l.preparing {
		return errListenBusy
	}
	return l.spawnLocked([]string{"dictate"}, "", true)
}

func (l *listener) spawnLocked(args []string, meetingID string, dictation bool) error {
	cmd := exec.Command(l.bin, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = &logWriter{logger: l.logger}
	if err := cmd.Start(); err != nil {
		return err
	}
	l.cmd = cmd
	l.stdin = stdin
	l.meetingID = meetingID
	l.dictation = dictation
	l.files = nil
	l.resetEventsLocked()
	go func() {
		l.pump(stdout)
		err := cmd.Wait()
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.cmd == cmd {
			l.cmd = nil
			l.stdin = nil
			l.levels = nil
			// The helper loads the models on record, so a clean exit means they are ready.
			if err == nil {
				l.ready = true
			} else if !l.hasEventLocked("done") {
				l.appendLocked("error", json.RawMessage(`{"type":"error","code":"recorder_exited","message":"The recorder stopped unexpectedly."}`))
			}
		}
	}()
	return nil
}

// stop asks the helper to flush the last utterance and finish the audio files. The page keeps
// polling events until it sees "done". When dictationOnly is set, a running meeting is left alone
// so a stray composer request cannot end someone's recording.
func (l *listener) stop(dictationOnly bool) {
	l.mu.Lock()
	stdin := l.stdin
	cmd := l.cmd
	skip := dictationOnly && !l.dictation
	l.mu.Unlock()
	if stdin == nil || cmd == nil || skip {
		return
	}
	_, _ = io.WriteString(stdin, "stop\n")
	_ = stdin.Close()
	go func() {
		time.Sleep(30 * time.Second)
		l.mu.Lock()
		still := l.cmd == cmd
		l.mu.Unlock()
		if still && cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	}()
}

func (l *listener) eventsAfter(after int64) []listenEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]listenEvent, 0)
	for _, ev := range l.events {
		if ev.N > after {
			out = append(out, ev)
		}
	}
	return out
}

// recordingFile returns the local path of a finished recording for the current session.
func (l *listener) recordingFile(meetingID, source string) (string, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if meetingID != l.meetingID || l.cmd != nil {
		return "", false
	}
	p, ok := l.files[source]
	return p, ok
}

// discard removes local recordings once the page has uploaded them.
func (l *listener) discard(meetingID string) error {
	if !meetingIDRe.MatchString(meetingID) {
		return errListenBadMeeting
	}
	l.mu.Lock()
	if l.cmd != nil && l.meetingID == meetingID {
		l.mu.Unlock()
		return errListenBusy
	}
	if l.meetingID == meetingID {
		l.files = nil
	}
	l.mu.Unlock()
	return os.RemoveAll(l.recordingsDir(meetingID))
}

func (l *listener) shutdown() {
	l.mu.Lock()
	cmd := l.cmd
	l.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(os.Interrupt)
	}
}

func (l *listener) resetEventsLocked() {
	l.events = nil
	l.levels = nil
}

func (l *listener) hasEventLocked(t string) bool {
	for _, ev := range l.events {
		if ev.Type == t {
			return true
		}
	}
	return false
}

func (l *listener) appendLocked(t string, raw json.RawMessage) {
	if len(l.events) >= maxListenEvents {
		return
	}
	l.nextN++
	l.events = append(l.events, listenEvent{N: l.nextN, Type: t, Payload: raw})
}

// pump reads helper events. Levels are kept as latest-only state, everything else is buffered.
func (l *listener) pump(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1<<20)
	for sc.Scan() {
		line := append([]byte(nil), sc.Bytes()...)
		var head struct {
			Type   string  `json:"type"`
			Source string  `json:"source"`
			RMS    float64 `json:"rms"`
			Files  []struct {
				Source string `json:"source"`
				Path   string `json:"path"`
			} `json:"files"`
		}
		if json.Unmarshal(line, &head) != nil || head.Type == "" {
			continue
		}
		l.mu.Lock()
		switch head.Type {
		case "level":
			if l.levels == nil {
				l.levels = map[string]float64{}
			}
			l.levels[head.Source] = head.RMS
		case "done":
			l.files = map[string]string{}
			dir := l.recordingsDir(l.meetingID)
			for _, f := range head.Files {
				// Only serve files the helper wrote inside this meeting's folder.
				if filepath.Dir(f.Path) == dir && (f.Source == "mic" || f.Source == "system") {
					l.files[f.Source] = f.Path
				}
			}
			l.appendLocked(head.Type, line)
		default:
			l.appendLocked(head.Type, line)
		}
		l.mu.Unlock()
	}
}

// logWriter forwards helper diagnostics (never transcript text) to the desktop log.
type logWriter struct{ logger *slog.Logger }

func (w *logWriter) Write(p []byte) (int, error) {
	if w.logger != nil {
		w.logger.Info("sumi-listen", "line", string(firstLine(p)))
	}
	return len(p), nil
}
