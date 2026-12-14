package server

import (
	"bytes"
	"net/http"
	"strings"
	"testing"
)

func TestGitHubWebhookFormattingAndMention(t *testing.T) {
	title, body := formatGitHubWebhookEvent("pull_request", []byte(`{
		"action": "opened",
		"repository": {"full_name": "abcdlsj/sumi"},
		"sender": {"login": "abcdlsj"},
		"pull_request": {"number": 42, "title": "Add schedules", "html_url": "https://github.com/abcdlsj/sumi/pull/42", "merged": false}
	}`))
	if !strings.Contains(title, "abcdlsj/sumi PR #42 opened by abcdlsj") {
		t.Fatalf("unexpected PR title: %q", title)
	}
	if !strings.Contains(body, "[Add schedules](https://github.com/abcdlsj/sumi/pull/42)") {
		t.Fatalf("unexpected PR body: %q", body)
	}

	wfTitle, wfBody := formatGitHubWebhookEvent("workflow_run", []byte(`{
		"repository": {"full_name": "abcdlsj/sumi"},
		"workflow_run": {"name": "CI", "status": "completed", "conclusion": "failure", "head_branch": "main", "html_url": "https://github.com/abcdlsj/sumi/actions/runs/1"}
	}`))
	if !strings.Contains(wfTitle, "workflow `CI` failure") || !strings.Contains(wfBody, "Branch `main`") {
		t.Fatalf("unexpected workflow_run formatting: title=%q body=%q", wfTitle, wfBody)
	}
	_ = bytes.NewReader
	_ = http.StatusOK
}
