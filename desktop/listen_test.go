package main

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeListen writes a shell script standing in for sumi-listen. In record mode it emits one
// segment, waits for "stop" on stdin, then reports a file inside and one outside --out.
func fakeListen(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "sumi-listen")
	script := `#!/bin/sh
case "$1" in
status) echo '{"type":"status","models_ready":false}' ;;
record)
  out="$3"
  echo '{"type":"ready","sources":["mic"]}'
  echo '{"type":"level","source":"mic","rms":0.2}'
  echo '{"type":"segment","seq":1,"source":"mic","start_ms":0,"end_ms":900,"text":"hello"}'
  read line
  : > "$out/mic.m4a"
  echo "{\"type\":\"done\",\"files\":[{\"source\":\"mic\",\"path\":\"$out/mic.m4a\"},{\"source\":\"system\",\"path\":\"/etc/passwd\"}]}"
  ;;
dictate)
  echo '{"type":"ready","sources":["mic"]}'
  echo '{"type":"segment","seq":1,"source":"mic","start_ms":0,"end_ms":900,"text":"你好。"}'
  read line
  echo '{"type":"done","files":[]}'
  ;;
esac
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestListenerRecordsAndOnlyServesFilesInsideMeetingDir(t *testing.T) {
	l := newListener(t.TempDir(), slog.New(slog.DiscardHandler))
	l.bin = fakeListen(t)
	ctx := context.Background()
	const id = "0f9b3c2e-1d4a-4c8e-9a7b-2f6d5e4c3b2a"

	if err := l.start(ctx, "../../etc", false); err != errListenBadMeeting {
		t.Fatalf("expected bad meeting id rejection, got %v", err)
	}
	if err := l.start(ctx, id, false); err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := l.start(ctx, id, false); err != errListenBusy {
		t.Fatalf("expected busy on second start, got %v", err)
	}
	waitFor(t, func() bool { return len(l.eventsAfter(0)) >= 2 })
	evs := l.eventsAfter(0)
	if evs[0].Type != "ready" || evs[1].Type != "segment" || !strings.Contains(string(evs[1].Payload), `"hello"`) {
		t.Fatalf("unexpected events: %+v", evs)
	}
	if got := l.eventsAfter(evs[0].N); len(got) != 1 || got[0].Type != "segment" {
		t.Fatalf("after cursor should skip seen events, got %+v", got)
	}
	if st := l.status(ctx); !st.Recording || st.Levels["mic"] == 0 {
		t.Fatalf("expected recording with a level, got %+v", st)
	}

	l.stop(true)
	time.Sleep(100 * time.Millisecond)
	if !l.status(ctx).Recording {
		t.Fatal("a dictation-only stop must not end a meeting recording")
	}
	l.stop(false)
	waitFor(t, func() bool { return !l.status(ctx).Recording })
	last := l.eventsAfter(0)
	if last[len(last)-1].Type != "done" {
		t.Fatalf("expected done as the last event, got %+v", last)
	}
	if p, ok := l.recordingFile(id, "mic"); !ok || filepath.Dir(p) != l.recordingsDir(id) {
		t.Fatalf("mic recording should be served from the meeting dir, got %q %v", p, ok)
	}
	if _, ok := l.recordingFile(id, "system"); ok {
		t.Fatal("a path outside the meeting dir must never be served")
	}
	if !l.status(ctx).ModelsReady {
		t.Fatal("a clean record run should mark models ready")
	}
	if err := l.discard(id); err != nil {
		t.Fatalf("discard: %v", err)
	}
	if _, err := os.Stat(l.recordingsDir(id)); !os.IsNotExist(err) {
		t.Fatalf("discard should remove the meeting dir, stat err=%v", err)
	}
}

func TestListenerDictationSharesTheRecorderSlot(t *testing.T) {
	l := newListener(t.TempDir(), slog.New(slog.DiscardHandler))
	l.bin = fakeListen(t)
	ctx := context.Background()
	const id = "0f9b3c2e-1d4a-4c8e-9a7b-2f6d5e4c3b2a"

	if err := l.startDictation(ctx); err != nil {
		t.Fatalf("start dictation: %v", err)
	}
	if st := l.status(ctx); !st.Recording || !st.Dictation || st.MeetingID != "" {
		t.Fatalf("expected a dictation session, got %+v", st)
	}
	if err := l.start(ctx, id, false); err != errListenBusy {
		t.Fatalf("a meeting must not start over dictation, got %v", err)
	}
	waitFor(t, func() bool { return len(l.eventsAfter(0)) >= 2 })
	if evs := l.eventsAfter(0); evs[1].Type != "segment" || !strings.Contains(string(evs[1].Payload), "你好") {
		t.Fatalf("unexpected events: %+v", evs)
	}
	l.stop(true)
	waitFor(t, func() bool { return !l.status(ctx).Recording })
	if st := l.status(ctx); st.Dictation {
		t.Fatalf("dictation flag should clear once stopped, got %+v", st)
	}
	if err := l.startDictation(ctx); err != nil {
		t.Fatalf("dictation should restart after stop: %v", err)
	}
	l.stop(false)
	waitFor(t, func() bool { return !l.status(ctx).Recording })
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
