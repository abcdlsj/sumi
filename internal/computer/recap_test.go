package computer

import (
	"strings"
	"testing"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
)

func TestRecordLastTurnKeepsLatestTwo(t *testing.T) {
	home := t.TempDir()
	base := time.Date(2026, 12, 22, 7, 0, 0, 0, time.UTC)
	for i, text := range []string{"first", "", "second", "third " + strings.Repeat("x", lastTurnMaxRunes)} {
		if err := recordLastTurn(home, text, base.Add(time.Duration(i)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	turns := loadLastTurns(home)
	if len(turns) != 2 || turns[0].Text != "second" || !strings.HasPrefix(turns[1].Text, "third ") {
		t.Fatalf("turns = %+v", turns)
	}
	if n := len([]rune(turns[1].Text)); n != lastTurnMaxRunes+1 || !strings.HasSuffix(turns[1].Text, "…") {
		t.Fatalf("long turn should be cut to %d runes plus marker, got %d", lastTurnMaxRunes, n)
	}
}

func TestAppendRecapContextRendersBlocks(t *testing.T) {
	at := time.Date(2026, 12, 22, 7, 25, 0, 0, time.UTC)
	recap := agentRecap{
		Messages: []recapMessage{
			{Target: "#ops", AuthorName: "abcdlsj", Body: "please draft\nthe launch doc", CreatedAt: at},
			{Target: "#ops", AuthorName: "Momo", Body: "on it", CreatedAt: at.Add(time.Minute)},
		},
		Steps: []domain.AgentActivityStep{
			{Tool: "Read", Input: `{"file_path":"/w/launch.md"}`, Status: "done", StartedAt: at.Format(time.RFC3339Nano)},
			{Tool: "Edit", Input: `{"file_path":"/w/launch.md","old_string":"a"}`, Error: "no match", StartedAt: at.Format(time.RFC3339Nano)},
			{Tool: "Write", Input: `{"file_path":"/w/plan.md"}`, Status: "done", StartedAt: at.Format(time.RFC3339Nano)},
		},
		Tasks: []domain.Task{{Number: 7, Status: domain.TaskInProgress, Title: "Launch doc"}},
	}
	turns := []lastTurn{{EndedAt: at, Text: "Sections 1-3 drafted; 4 next."}}

	got := appendRecapContext("MEMORY", recap, turns)
	for _, want := range []string{
		"MEMORY\n\n<recent-messages",
		"[#ops 2026-12-22 07:25Z abcdlsj] please draft the launch doc\n[#ops 2026-12-22 07:26Z Momo] on it\n</recent-messages>",
		"2026-12-22 07:25Z Read {\"file_path\":\"/w/launch.md\"} → ok",
		"→ error: no match",
		"<files-touched order=\"newest first\">\n/w/plan.md\n/w/launch.md\n</files-touched>",
		"<note ended=\"2026-12-22 07:25Z\">\nSections 1-3 drafted; 4 next.\n</note>",
		"task:#7 in_progress Launch doc",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("recap missing %q:\n%s", want, got)
		}
	}
	for _, banned := range []string{"new session", "restarted", "reset"} {
		if strings.Contains(strings.ToLower(strings.TrimPrefix(got, "MEMORY")), banned) {
			t.Fatalf("recap must not announce the rotation (%q):\n%s", banned, got)
		}
	}

	if got := appendRecapContext("MEMORY", agentRecap{}, nil); got != "MEMORY" {
		t.Fatalf("empty recap should leave the base untouched, got %q", got)
	}
}

func TestRecapMessagesBlockKeepsNewestWithinBudget(t *testing.T) {
	var msgs []recapMessage
	for i := 0; i < 40; i++ {
		msgs = append(msgs, recapMessage{Target: "#ops", AuthorName: "a", Body: strings.Repeat("字", recapMessageMaxRunes), CreatedAt: time.Unix(int64(i), 0)})
	}
	msgs[39].Body = "newest"
	block := recapMessagesBlock(msgs)
	if n := len([]rune(block)); n > recapMessagesMaxRunes+400 {
		t.Fatalf("block is %d runes, budget %d", n, recapMessagesMaxRunes)
	}
	if !strings.Contains(block, "] newest\n</recent-messages>") {
		t.Fatalf("newest message must be kept last:\n%s", block)
	}
}
