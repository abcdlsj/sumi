package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// draft is a held send kept on disk so the Agent can resend it after reading, without retyping
// or re-uploading. It lives under the Agent's own draft dir and never enters logs.
type draft struct {
	ConversationID   string    `json:"conversation_id"`
	ReplyToMessageID string    `json:"reply_to_message_id,omitempty"`
	BodyMarkdown     string    `json:"body_markdown"`
	AttachmentIDs    []string  `json:"attachment_ids,omitempty"`
	Refs             []string  `json:"refs,omitempty"`
	IdempotencyKey   string    `json:"idempotency_key"`
	SavedAt          time.Time `json:"saved_at"`
}

const (
	// draftTTL bounds how long a held send stays resendable; older context is stale anyway.
	draftTTL = 10 * time.Minute
	// keepReplaced is how many replaced drafts per conversation are kept under replaced/.
	keepReplaced = 5
)

var errNoDraft = errors.New("no saved draft for this conversation")

func (d draft) expired(now time.Time) bool { return now.Sub(d.SavedAt) > draftTTL }

func draftDir() string {
	if d := os.Getenv("SUMI_DRAFT_DIR"); d != "" {
		return d
	}
	return ".sumi-drafts"
}

func draftPath(convID string) (string, error) {
	if convID == "" || strings.ContainsAny(convID, `/\`) || strings.HasPrefix(convID, ".") {
		return "", errors.New("invalid conversation id")
	}
	return filepath.Join(draftDir(), convID+".json"), nil
}

// withDraftLock serializes concurrent CLI processes operating on the same conversation's draft.
func withDraftLock(convID string, fn func() error) error {
	if _, err := draftPath(convID); err != nil {
		return err
	}
	lockDir := filepath.Join(draftDir(), ".locks")
	if err := os.MkdirAll(lockDir, 0o700); err != nil {
		return err
	}
	lockPath := filepath.Join(lockDir, convID+".lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if !errors.Is(err, syscall.EINTR) {
			break
		}
	}
	if err != nil {
		return err
	}
	defer func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }()
	return fn()
}

// writeFileAtomicUnique writes via a unique temp file before renaming so concurrent callers never
// clobber a shared .tmp path.
func writeFileAtomicUnique(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	cleanup := func() {
		_ = f.Close()
		_ = os.Remove(tmp)
	}
	if _, err := f.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := f.Chmod(perm); err != nil {
		cleanup()
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// saveDraft stores d as the conversation's draft. A different, unexpired draft already there is
// moved to replaced/ first and its path returned, so a rewrite never silently loses text.
func saveDraft(d draft) (string, error) {
	path, err := draftPath(d.ConversationID)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	var replaced string
	err = withDraftLock(d.ConversationID, func() error {
		now := time.Now().UTC()
		sweepExpiredDrafts(now)
		if d.SavedAt.IsZero() {
			d.SavedAt = now
		}
		if old, err := loadDraft(d.ConversationID); err == nil && old.IdempotencyKey != d.IdempotencyKey && !old.expired(now) {
			r, err := archiveDraft(old)
			if err != nil {
				return err
			}
			replaced = r
		}
		raw, err := json.Marshal(d)
		if err != nil {
			return err
		}
		return writeFileAtomicUnique(path, raw, 0o600)
	})
	return replaced, err
}

func archiveDraft(d draft) (string, error) {
	dir := filepath.Join(draftDir(), "replaced")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	raw, err := json.Marshal(d)
	if err != nil {
		return "", err
	}
	pattern := fmt.Sprintf("%s-%020d-*.json", d.ConversationID, time.Now().UnixNano())
	f, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	path := f.Name()
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return "", err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return "", err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return "", err
	}
	matches, _ := filepath.Glob(filepath.Join(dir, d.ConversationID+"-*.json"))
	sort.Strings(matches) // Names begin with a zero-padded nanosecond timestamp, so oldest is first.
	for len(matches) > keepReplaced {
		_ = os.Remove(matches[0])
		matches = matches[1:]
	}
	return path, nil
}

func loadDraft(convID string) (draft, error) {
	path, err := draftPath(convID)
	if err != nil {
		return draft{}, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return draft{}, errNoDraft
		}
		return draft{}, err
	}
	var d draft
	if err := json.Unmarshal(raw, &d); err != nil {
		return draft{}, err
	}
	return d, nil
}

func deleteDraftLocked(convID string) {
	if path, err := draftPath(convID); err == nil {
		_ = os.Remove(path)
	}
}

func deleteDraft(convID string) {
	path, err := draftPath(convID)
	if err != nil {
		return
	}
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return
	}
	_ = withDraftLock(convID, func() error {
		deleteDraftLocked(convID)
		return nil
	})
}

func discardDraft(convID string) error {
	path, err := draftPath(convID)
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return errNoDraft
	}
	return withDraftLock(convID, func() error {
		if _, err := loadDraft(convID); err != nil {
			return err
		}
		deleteDraftLocked(convID)
		return nil
	})
}

// sweepExpiredDrafts removes stale top-level draft files older than draftTTL.
func sweepExpiredDrafts(now time.Time) {
	entries, err := os.ReadDir(draftDir())
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		p := filepath.Join(draftDir(), entry.Name())
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var d draft
		if err := json.Unmarshal(raw, &d); err == nil && d.expired(now) {
			_ = os.Remove(p)
		}
	}
}

// settleDraftAfterSend runs after a successful send: the draft is deleted only when this send
// was that draft (same Idempotency-Key) or it has expired. It reports whether one is still pending.
func settleDraftAfterSend(convID, sentKey string) bool {
	path, err := draftPath(convID)
	if err != nil {
		return false
	}
	// Fast path: when no draft exists for this conversation, avoid creating .locks/ on normal sends.
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return false
	}
	pending := false
	_ = withDraftLock(convID, func() error {
		d, err := loadDraft(convID)
		if err != nil {
			return nil
		}
		if d.IdempotencyKey == sentKey || d.expired(time.Now()) {
			deleteDraftLocked(convID)
			return nil
		}
		pending = true
		return nil
	})
	return pending
}

// sendKey derives a stable Idempotency-Key from the logical message, so re-running the same
// send after a lost response replays instead of posting twice.
func sendKey(convID, replyTo, body string, attachPaths, refs []string) (string, error) {
	h := sha256.New()
	for _, part := range []string{convID, replyTo, strings.TrimSpace(body), strings.Join(refs, "\x1f")} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	for _, p := range attachPaths {
		f, err := os.Open(p)
		if err != nil {
			return "", err
		}
		_, err = io.Copy(h, f)
		_ = f.Close()
		if err != nil {
			return "", err
		}
		h.Write([]byte{0})
	}
	return "cli-" + hex.EncodeToString(h.Sum(nil))[:40], nil
}
