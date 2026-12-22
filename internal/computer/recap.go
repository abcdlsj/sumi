package computer

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/domain"
)

// A fresh runtime session (idle recycle, size recycle, reset, model change) starts with no
// conversation history. The recap rebuilds a bounded view of the Agent's recent work and is
// placed in StartupContext, which drivers only use on a fresh session. It carries no
// announcement or instructions: the blocks label themselves, and the wake prompt follows.
const (
	lastTurnsFile         = "last-turns.json"
	lastTurnsKept         = 2
	lastTurnMaxRunes      = 1500
	recapMessageMaxRunes  = 400
	recapMessagesMaxRunes = 6000
	recapActionMaxRunes   = 200
	recapFilesMax         = 15
)

type agentRecap struct {
	Messages []recapMessage             `json:"messages"`
	Steps    []domain.AgentActivityStep `json:"steps"`
	Tasks    []domain.Task              `json:"tasks"`
}

type recapMessage struct {
	Target     string    `json:"target"`
	Seq        int64     `json:"seq"`
	AuthorName string    `json:"author_display_name"`
	Body       string    `json:"body_markdown"`
	CreatedAt  time.Time `json:"created_at"`
}

type lastTurn struct {
	EndedAt time.Time `json:"ended_at"`
	Text    string    `json:"text"`
}

// recordLastTurn keeps the final text of the Agent's latest turns in its home dir. The final
// text never reaches anyone on Sumi, but it is often the Agent's own summary of where it is.
func recordLastTurn(homeDir, text string, endedAt time.Time) error {
	text = strings.TrimSpace(text)
	if homeDir == "" || text == "" {
		return nil
	}
	turns := loadLastTurns(homeDir)
	turns = append(turns, lastTurn{EndedAt: endedAt.UTC(), Text: truncateRunes(text, lastTurnMaxRunes)})
	if len(turns) > lastTurnsKept {
		turns = turns[len(turns)-lastTurnsKept:]
	}
	raw, err := json.Marshal(turns)
	if err != nil {
		return err
	}
	path := filepath.Join(homeDir, lastTurnsFile)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func loadLastTurns(homeDir string) []lastTurn {
	raw, err := os.ReadFile(filepath.Join(homeDir, lastTurnsFile))
	if err != nil {
		return nil
	}
	var turns []lastTurn
	if json.Unmarshal(raw, &turns) != nil {
		return nil
	}
	return turns
}

func (d *Daemon) fetchAgentRecap(ctx context.Context, agentID string) (agentRecap, error) {
	u := strings.TrimRight(d.cfg.ServerURL, "/") + "/api/v1/computer/agents/" + agentID + "/recap"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return agentRecap{}, err
	}
	req.Header.Set("Authorization", "Bearer "+d.cfg.ComputerToken)
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return agentRecap{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return agentRecap{}, fmt.Errorf("agent recap status %d", resp.StatusCode)
	}
	var out agentRecap
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return agentRecap{}, err
	}
	return out, nil
}

// appendRecapContext appends the recap blocks to a fresh session's StartupContext. Empty
// blocks are omitted.
func appendRecapContext(base string, recap agentRecap, turns []lastTurn) string {
	var blocks []string
	if b := recapMessagesBlock(recap.Messages); b != "" {
		blocks = append(blocks, b)
	}
	if b := recapActionsBlock(recap.Steps); b != "" {
		blocks = append(blocks, b)
	}
	if b := recapFilesBlock(recap.Steps); b != "" {
		blocks = append(blocks, b)
	}
	if b := recapNotesBlock(turns); b != "" {
		blocks = append(blocks, b)
	}
	if b := recapTasksBlock(recap.Tasks); b != "" {
		blocks = append(blocks, b)
	}
	if len(blocks) == 0 {
		return base
	}
	var b strings.Builder
	if strings.TrimSpace(base) != "" {
		b.WriteString(strings.TrimRight(base, "\n"))
		b.WriteString("\n\n")
	}
	b.WriteString(strings.Join(blocks, "\n\n"))
	b.WriteString("\n")
	return b.String()
}

func recapMessagesBlock(msgs []recapMessage) string {
	// Keep the newest messages within the budget, then render oldest first.
	var lines []string
	used := 0
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		body := strings.Join(strings.Fields(m.Body), " ")
		line := fmt.Sprintf("[%s %s %s] %s", m.Target, recapTime(m.CreatedAt), m.AuthorName, truncateRunes(body, recapMessageMaxRunes))
		n := len([]rune(line))
		if used+n > recapMessagesMaxRunes && len(lines) > 0 {
			break
		}
		used += n
		lines = append(lines, line)
	}
	if len(lines) == 0 {
		return ""
	}
	for i, j := 0, len(lines)-1; i < j; i, j = i+1, j-1 {
		lines[i], lines[j] = lines[j], lines[i]
	}
	return "<recent-messages order=\"oldest first\" note=\"latest messages of the conversations you worked in recently; showing them did not mark anything read\">\n" +
		strings.Join(lines, "\n") + "\n</recent-messages>"
}

func recapActionsBlock(steps []domain.AgentActivityStep) string {
	if len(steps) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("<recent-actions order=\"oldest first\">\n")
	for _, s := range steps {
		outcome := "ok"
		switch {
		case s.Error != "":
			outcome = "error: " + strings.Join(strings.Fields(s.Error), " ")
		case s.Status != "" && s.Status != "done":
			outcome = s.Status
		}
		outcome = truncateRunes(outcome, recapActionMaxRunes/2)
		prefix := recapTimeString(s.StartedAt) + " " + s.Tool + " "
		suffix := " → " + outcome
		// Cut the input, never the outcome, so every line ends with how the step went.
		room := recapActionMaxRunes - len([]rune(prefix)) - len([]rune(suffix))
		input := truncateRunes(strings.Join(strings.Fields(s.Input), " "), max(room, 20))
		b.WriteString(prefix + input + suffix)
		b.WriteString("\n")
	}
	b.WriteString("</recent-actions>")
	return b.String()
}

var recapPathRE = regexp.MustCompile(`"(?:file_path|notebook_path|path)"\s*:\s*"([^"]+)"`)

func recapFilesBlock(steps []domain.AgentActivityStep) string {
	seen := map[string]bool{}
	var paths []string
	for i := len(steps) - 1; i >= 0 && len(paths) < recapFilesMax; i-- {
		for _, m := range recapPathRE.FindAllStringSubmatch(steps[i].Input, -1) {
			p := m[1]
			if seen[p] || len(paths) >= recapFilesMax {
				continue
			}
			seen[p] = true
			paths = append(paths, p)
		}
	}
	if len(paths) == 0 {
		return ""
	}
	return "<files-touched order=\"newest first\">\n" + strings.Join(paths, "\n") + "\n</files-touched>"
}

func recapNotesBlock(turns []lastTurn) string {
	if len(turns) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("<your-last-notes note=\"final text of your latest turns; it was not sent to anyone\">\n")
	for _, t := range turns {
		fmt.Fprintf(&b, "<note ended=\"%s\">\n%s\n</note>\n", recapTime(t.EndedAt), t.Text)
	}
	b.WriteString("</your-last-notes>")
	return b.String()
}

func recapTasksBlock(tasks []domain.Task) string {
	if len(tasks) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("<open-tasks note=\"assigned to you\">\n")
	for _, t := range tasks {
		fmt.Fprintf(&b, "task:#%d %s %s\n", t.Number, t.Status, t.Title)
	}
	b.WriteString("</open-tasks>")
	return b.String()
}

func recapTime(t time.Time) string {
	if t.IsZero() {
		return "-"
	}
	return t.UTC().Format("2006-01-02 15:04Z")
}

func recapTimeString(s string) string {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return s
	}
	return recapTime(t)
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return s
	}
	n := 0
	for i := range s {
		if n == max {
			return s[:i] + "…"
		}
		n++
	}
	return s
}
