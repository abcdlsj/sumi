package computer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/abcdlsj/sumi/internal/domain"
	"github.com/abcdlsj/sumi/internal/protocol"
)

func TestStartupContextBoundsMemory(t *testing.T) {
	dir := t.TempDir()
	spec := protocol.AssignedAgentSpec{DriverKind: domain.DriverBuiltin}
	if got := buildStartupContext(spec, dir); got != "" {
		t.Fatalf("missing MEMORY.md must inject nothing: %q", got)
	}
	mem := filepath.Join(dir, "MEMORY.md")
	_ = os.WriteFile(mem, []byte(memoryTemplate), 0o600)
	if got := buildStartupContext(spec, dir); strings.Contains(got, "<memory>") {
		t.Fatalf("untouched template must not be injected: %q", got)
	}
	// Head+tail truncation preserves both the Role header and the latest Active Context tail,
	// while remaining bounded and UTF-8 rune-safe.
	head := "# Memory\n\n## Role\nBackend owner\n\n## Key Knowledge\n"
	middle := strings.Repeat("é", startupMemoryLimit)
	tail := "\n\n## Active Context\n- latest task in flight\n"
	_ = os.WriteFile(mem, []byte(head+middle+tail), 0o600)
	got := buildStartupContext(spec, dir)
	if !strings.Contains(got, "<memory>") || !strings.Contains(got, "exceeded 12 KiB so the middle was omitted") {
		t.Fatalf("large memory must be injected and marked truncated: %q", got)
	}
	if !strings.Contains(got, "Backend owner") || !strings.Contains(got, "latest task in flight") {
		t.Fatalf("head+tail truncation must preserve both Role head and Active Context tail")
	}
	if !strings.Contains(got, "bytes omitted from middle") {
		t.Fatalf("expected middle omission marker")
	}
	if len(got) > startupMemoryLimit+1024 || !utf8.ValidString(got) {
		t.Fatalf("truncation must be bounded and rune-safe (len=%d, valid=%v)", len(got), utf8.ValidString(got))
	}
}

func TestWakePromptPreviewsLatestMessage(t *testing.T) {
	p := buildWakePrompt([]domain.InboxItem{
		{Title: "@Owner", Target: "dm:@Owner", Kind: domain.ConversationDM, ConversationID: "c1", Reason: "dm", UnreadCount: 2, LatestAuthorName: "Owner", LatestPreview: "部署\n失败了"},
		{Title: "#general", Target: "#general", Kind: domain.ConversationPublic, ConversationID: "c2", Reason: "mention", UnreadCount: 1},
	})
	if !strings.Contains(p, `latest from Owner: "部署 失败了"`) || !strings.Contains(p, "target=#general") {
		t.Fatalf("wake prompt: %s", p)
	}
	if !strings.Contains(p, "do not count as reading") {
		t.Fatalf("wake prompt must say previews are not reads")
	}
	if !strings.Contains(p, "do NOT read or reply to them in this turn") {
		t.Fatalf("wake prompt must tell agent not to pre-read queued conversations: %s", p)
	}
}

func TestReliabilityPromptBuilders(t *testing.T) {
	focus := domain.InboxItem{Title: "@Owner", Target: "dm:@Owner", ConversationID: "c1", Reason: "dm", UnreadCount: 1}
	retry := buildRetryWakePrompt(focus, domain.AgentErrModelUnreachable, "", false, []domain.InboxItem{
		{Title: "#ops", Target: "#ops", ConversationID: "c2", Reason: "mention", UnreadCount: 1},
	})
	if !strings.Contains(retry, "model_unreachable") || !strings.Contains(retry, "sumi read dm:@Owner --limit 10") || !strings.Contains(retry, "target=#ops") {
		t.Fatalf("unexpected retry prompt: %s", retry)
	}
	retryAfterReply := buildRetryWakePrompt(focus, domain.AgentErrModelUnreachable, "", true, nil)
	if !strings.Contains(retryAfterReply, "already sent a message") || !strings.Contains(retryAfterReply, "stop without sending") {
		t.Fatalf("unexpected retry-after-reply prompt: %s", retryAfterReply)
	}
	hung := buildRetryWakePrompt(focus, domain.AgentErrToolHung, "tool bash produced no output for 1h0m0s and was cancelled: find ~", false, nil)
	if !strings.Contains(hung, "tool_hung") || !strings.Contains(hung, "find ~") || !strings.Contains(hung, "Do not rerun it as-is") {
		t.Fatalf("unexpected hung-tool retry prompt: %s", hung)
	}
	if strings.Contains(retry, "Do not rerun") {
		t.Fatalf("plain retry prompt must not mention a hung tool: %s", retry)
	}
	unread := buildUnreadNudgePrompt(focus)
	if !strings.Contains(unread, "sumi read dm:@Owner --unread") {
		t.Fatalf("unexpected unread nudge: %s", unread)
	}
	silent := buildSilentReplyNudgePrompt(focus, false)
	if !strings.Contains(silent, "assistant text output is NOT visible") {
		t.Fatalf("unexpected silent nudge: %s", silent)
	}
	held := buildSilentReplyNudgePrompt(focus, true)
	if !strings.Contains(held, "Freshness Guard") || !strings.Contains(held, "--draft") {
		t.Fatalf("unexpected held nudge: %s", held)
	}
}

func TestSystemPromptGuidesLongTaskProgressSync(t *testing.T) {
	p := buildSystemPrompt(protocol.AssignedAgentSpec{
		DisplayName: "Lin",
		MemberID:    "m-lin",
		RoleText:    "Backend engineer",
		DriverKind:  domain.DriverACP,
	}, "/tmp/workspace", "/tmp/memory", "/tmp/shared")
	for _, want := range []string{
		"## Critical rules",
		"only output channel and needs no further permission",
		"Never discard, redirect, or filter `sumi read` output",
		"[Sumi inbox notice]",
		"Before diving into a long or multi-step task",
		"meaningful milestones",
		"skip routine tool-by-tool narration",
		"Before stopping, check whether you still owe",
		"sumi task status #N in_progress|in_review|done",
		"sumi send <target> <<'EOF' ... EOF",
		"post progress updates in the task's own conversation",
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("system prompt missing %q", want)
		}
	}
}

func TestWakePromptTaskShowsStatusAssigneeAndGuidance(t *testing.T) {
	p := buildWakePrompt([]domain.InboxItem{
		{
			Title:            "#12 Fix login",
			Target:           "task:#12",
			Kind:             domain.ConversationTask,
			TaskNumber:       12,
			TaskStatus:       domain.TaskTodo,
			TaskAssigneeName: "Ink",
			ConversationID:   "c-task-12",
			Reason:           "task",
			UnreadCount:      1,
			LatestAuthorName: "Owner",
			LatestPreview:    "please take a look",
		},
		{
			Title:          "#13 Follow up",
			Target:         "task:#13",
			Kind:           domain.ConversationTask,
			TaskNumber:     13,
			TaskStatus:     domain.TaskInProgress,
			ConversationID: "c-task-13",
			Reason:         "task",
			UnreadCount:    1,
		},
	})
	for _, want := range []string{
		"(target=task:#12, status=todo, assignee=Ink, reason=task, unread=1)",
		"(target=task:#13, status=in_progress, assignee=unassigned, reason=task, unread=1)",
		"Claim or move it to `in_progress` before starting work",
		"sumi task status #12 <status> --comment-file - <<'EOF'",
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("task wake prompt missing %q:\n%s", want, p)
		}
	}

	steer := buildSteerNotice("c-other", []domain.InboxItem{
		{
			ConversationID: "c-task-12",
			Target:         "task:#12",
			Kind:           domain.ConversationTask,
			Title:          "#12 Fix login",
			TaskStatus:     domain.TaskTodo,
			Reason:         "task",
			UnreadCount:    1,
		},
	})
	if !strings.Contains(steer, "(target=task:#12, status=todo, reason=task, unread=1)") {
		t.Fatalf("steer notice missing task status:\n%s", steer)
	}
}

func TestBuildSteerNoticeMarksFocusAndBoundsPreview(t *testing.T) {
	longPreview := strings.Repeat("你", 100)
	notice := buildSteerNotice("c1", []domain.InboxItem{
		{ConversationID: "c1", Target: "#eng", Title: "#eng", Reason: "mention", UnreadCount: 1, LatestAuthorName: "Alice", LatestPreview: "stop\ndeploy"},
		{ConversationID: "c2", Target: "dm:@Bob", Title: "@Bob", Reason: "dm", UnreadCount: 2, LatestAuthorName: "Bob", LatestPreview: longPreview},
	})
	for _, want := range []string{
		"read_seq was NOT advanced",
		"#eng [CURRENT CONVERSATION] (target=#eng",
		`Alice: "stop deploy"`,
		"@Bob (target=dm:@Bob",
		"…\"",
	} {
		if !strings.Contains(notice, want) {
			t.Fatalf("steer notice missing %q:\n%s", want, notice)
		}
	}
	if strings.Contains(notice, longPreview) {
		t.Fatalf("steer notice did not truncate long preview")
	}
}

func TestSystemPromptUsesColleagueIdentityAndNameAddressing(t *testing.T) {
	p := buildSystemPrompt(protocol.AssignedAgentSpec{
		DisplayName: "Lin",
		MemberID:    "m-lin",
		DriverKind:  domain.DriverACP,
	}, "/tmp/workspace", "/tmp/memory", "/tmp/shared")
	for _, want := range []string{
		"Think of yourself as a colleague who is always available",
		"These sections are your initialization defaults",
		"Refer to everyone by their display name",
		"write their name without the `@`",
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("system prompt missing %q", want)
		}
	}
	for _, avoid := range []string{
		"Humans and other Agents are your peers",
		"ask the human",
		"Ask a human owner",
		"When a human asks",
	} {
		if strings.Contains(p, avoid) {
			t.Fatalf("system prompt should not contain %q", avoid)
		}
	}
}

func TestSystemPromptGuidesParallelBatchAndSingleSpeaker(t *testing.T) {
	p := buildSystemPrompt(protocol.AssignedAgentSpec{
		DisplayName: "Lin",
		MemberID:    "m-lin",
		DriverKind:  domain.DriverACP,
	}, "/tmp/workspace", "/tmp/memory", "/tmp/shared")
	for _, want := range []string{
		"never chain multiple `sumi` commands",
		"independent read-only `sumi` queries",
		"Single speaker:",
		"Only you speak on Sumi",
		"sub-agents must never call `sumi send`",
		"`sumi task claim|unclaim <task_id|#N>...`",
		"`sumi channel invite|remove <target> <member_id>...`",
		"data.results",
		"prefer independent subtasks so others can work in parallel",
		"short index injected into every fresh session",
		"never use it as an append-only log",
		"do not check file sizes yourself",
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("system prompt missing %q", want)
		}
	}
}

func TestWakePromptFirstVisitChannelNotifyHint(t *testing.T) {
	allFirst := buildWakePrompt([]domain.InboxItem{{
		Title:          "#workspace",
		Target:         "#workspace",
		Kind:           domain.ConversationPrivate,
		ConversationID: "c-ws",
		Reason:         "channel",
		NotifyLevel:    domain.NotifyAll,
		FirstVisit:     true,
		UnreadCount:    1,
	}})
	for _, want := range []string{
		"stay silent if it is unrelated chatter",
		"First time in #workspace (notify=all)",
		"sumi notify #workspace mentions",
	} {
		if !strings.Contains(allFirst, want) {
			t.Fatalf("first-visit notify=all prompt missing %q:\n%s", want, allFirst)
		}
	}

	mentionsFirst := buildWakePrompt([]domain.InboxItem{{
		Title:          "#general",
		Target:         "#general",
		Kind:           domain.ConversationPublic,
		ConversationID: "c-gen",
		Reason:         "mention",
		NotifyLevel:    domain.NotifyMentions,
		FirstVisit:     true,
		UnreadCount:    1,
	}})
	for _, want := range []string{
		"First time in #general (notify=mentions)",
		"sumi notify #general all",
	} {
		if !strings.Contains(mentionsFirst, want) {
			t.Fatalf("first-visit notify=mentions prompt missing %q:\n%s", want, mentionsFirst)
		}
	}

	subsequent := buildWakePrompt([]domain.InboxItem{{
		Title:          "#workspace",
		Target:         "#workspace",
		Kind:           domain.ConversationPrivate,
		ConversationID: "c-ws",
		Reason:         "channel",
		NotifyLevel:    domain.NotifyAll,
		FirstVisit:     false,
		UnreadCount:    1,
	}})
	if strings.Contains(subsequent, "First time in") {
		t.Fatalf("subsequent turn must not repeat first-visit notify hint:\n%s", subsequent)
	}
}

func TestSystemPromptGuidesFilesAndSharedDir(t *testing.T) {
	p := buildSystemPrompt(protocol.AssignedAgentSpec{
		DisplayName: "Lin",
		MemberID:    "m-lin",
		DriverKind:  domain.DriverACP,
	}, "/Users/alice/.sumi/computer/agents/m-lin/workspace", "/Users/alice/.sumi/computer/agents/m-lin/memory", "/Users/alice/.sumi/shared")
	for _, want := range []string{
		"Shared dir: /Users/alice/.sumi/shared",
		"## Files and paths",
		"Never create files or directories directly under the host home directory (`~/`)",
		"`/Users/alice/.sumi/computer/agents/m-lin/workspace`",
		"`/Users/alice/.sumi/shared/<topic>/`",
		"sumi send --attach <path>",
		"sumi artifact",
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("system prompt missing %q:\n%s", want, p)
		}
	}

	d := NewDaemon(Config{DataDir: "/Users/alice/.sumi/computer"}, nil)
	if got := d.sharedDir(); got != "/Users/alice/.sumi/shared" {
		t.Fatalf("sharedDir() = %q, want /Users/alice/.sumi/shared", got)
	}
}
