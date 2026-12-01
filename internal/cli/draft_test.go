package cli

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSaveDraftSweepsExpiredDrafts(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("SUMI_DRAFT_DIR", dir)

	stale := draft{
		ConversationID: "conv-stale",
		BodyMarkdown:   "old",
		IdempotencyKey: "k-stale",
		SavedAt:        time.Now().UTC().Add(-draftTTL - time.Minute),
	}
	if _, err := saveDraft(stale); err != nil {
		t.Fatalf("save stale: %v", err)
	}

	fresh := draft{
		ConversationID: "conv-fresh",
		BodyMarkdown:   "new",
		IdempotencyKey: "k-fresh",
		SavedAt:        time.Now().UTC(),
	}
	if _, err := saveDraft(fresh); err != nil {
		t.Fatalf("save fresh: %v", err)
	}

	if _, err := os.Stat(filepath.Join(dir, "conv-stale.json")); !os.IsNotExist(err) {
		t.Fatalf("expected expired draft to be swept, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "conv-fresh.json")); err != nil {
		t.Fatalf("expected fresh draft to remain, err=%v", err)
	}
}

func TestSaveDraftConcurrentSameConversation(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("SUMI_DRAFT_DIR", dir)

	const workers = 16
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			_, err := saveDraft(draft{
				ConversationID: "conv-race",
				BodyMarkdown:   fmt.Sprintf("draft-%d", n),
				IdempotencyKey: fmt.Sprintf("key-%d", n),
			})
			if err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent saveDraft failed: %v", err)
	}

	got, err := loadDraft("conv-race")
	if err != nil {
		t.Fatalf("loadDraft after concurrent saves: %v", err)
	}
	if !strings.HasPrefix(got.IdempotencyKey, "key-") {
		t.Fatalf("corrupt draft after concurrent saves: %+v", got)
	}

	// No temp files may remain in draftDir.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("stray temp file left behind: %s", e.Name())
		}
	}

	// Archived replaced drafts must stay bounded by keepReplaced.
	replaced, _ := filepath.Glob(filepath.Join(dir, "replaced", "conv-race-*.json"))
	if len(replaced) == 0 || len(replaced) > keepReplaced {
		t.Fatalf("expected 1..%d archived drafts, got %d", keepReplaced, len(replaced))
	}
}

func TestSettleAndDiscardDraftAtomicKeyMatch(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("SUMI_DRAFT_DIR", dir)

	if _, err := saveDraft(draft{
		ConversationID: "conv-1",
		BodyMarkdown:   "newer",
		IdempotencyKey: "key-newer",
	}); err != nil {
		t.Fatalf("saveDraft: %v", err)
	}

	// Settling an older key must preserve the newer draft.
	if pending := settleDraftAfterSend("conv-1", "key-older"); !pending {
		t.Fatalf("expected newer draft to remain pending")
	}
	if _, err := loadDraft("conv-1"); err != nil {
		t.Fatalf("newer draft should still exist: %v", err)
	}

	// Settling the matching key deletes it.
	if pending := settleDraftAfterSend("conv-1", "key-newer"); pending {
		t.Fatalf("expected matching draft to be cleared")
	}
	if err := discardDraft("conv-1"); err != errNoDraft {
		t.Fatalf("expected errNoDraft after settle, got %v", err)
	}
}
