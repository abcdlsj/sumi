package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeSendBody(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "plain single line untouched",
			in:   "hello world",
			want: "hello world",
		},
		{
			name: "already has real newline untouched",
			in:   "line 1\nliteral \\n stays",
			want: "line 1\nliteral \\n stays",
		},
		{
			name: "single literal newline without markdown signal untouched",
			in:   `replace \n with space`,
			want: `replace \n with space`,
		},
		{
			name: "literal newlines only inside backticks untouched",
			in:   "use `a\\n\\nb` and `c\\nd` in tests",
			want: "use `a\\n\\nb` and `c\\nd` in tests",
		},
		{
			name: "double escaped backslash-n untouched",
			in:   `escaped \\n\\n stays literal`,
			want: `escaped \\n\\n stays literal`,
		},
		{
			name: "gfm table with literal newlines restored",
			in:   `已完成边界自测：\n\n| 用例 | 结果 |\n|---|---|\n| pre | data={} |\n\n说明生效。`,
			want: "已完成边界自测：\n\n| 用例 | 结果 |\n|---|---|\n| pre | data={} |\n\n说明生效。",
		},
		{
			name: "prose literal newlines restored while preserving inline code",
			in:   "第一段\\n\\n示例：`fmt.Printf(\"a\\nb\")`\\n\\n- 列表项 1\\n- 列表项 2",
			want: "第一段\n\n示例：`fmt.Printf(\"a\\nb\")`\n\n- 列表项 1\n- 列表项 2",
		},
		{
			name: "crlf literal newlines restored",
			in:   `line1\r\nline2\r\nline3`,
			want: "line1\nline2\nline3",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := normalizeSendBody(tc.in)
			if got != tc.want {
				t.Fatalf("normalizeSendBody(%q)\n got: %q\nwant: %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestReadSendBody(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "msg.md")
	content := "# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write temp file: %v", err)
	}

	gotFile, err := readSendBody(path, strings.NewReader(""))
	if err != nil {
		t.Fatalf("readSendBody file: %v", err)
	}
	if gotFile != content {
		t.Fatalf("file body mismatch: got %q, want %q", gotFile, content)
	}

	gotStdin, err := readSendBody("-", strings.NewReader("from stdin\nline 2"))
	if err != nil {
		t.Fatalf("readSendBody stdin: %v", err)
	}
	if gotStdin != "from stdin\nline 2" {
		t.Fatalf("stdin body mismatch: got %q", gotStdin)
	}

	if _, err := readSendBody(filepath.Join(dir, "missing.md"), strings.NewReader("")); err == nil {
		t.Fatalf("expected error for missing file")
	}
}

func TestReadNonTTYStdin(t *testing.T) {
	// Regular file (like a shell heredoc) is read verbatim.
	dir := t.TempDir()
	path := filepath.Join(dir, "heredoc.txt")
	want := "updated `foo.go` and $HOME\nline 2"
	if err := os.WriteFile(path, []byte(want), 0o600); err != nil {
		t.Fatalf("write temp file: %v", err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open temp file: %v", err)
	}
	defer f.Close()
	got, ok, err := readNonTTYStdin(f)
	if err != nil || !ok || got != want {
		t.Fatalf("regular file stdin: got=%q ok=%v err=%v", got, ok, err)
	}

	// Character device (/dev/null) is skipped without reading.
	devNull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatalf("open devnull: %v", err)
	}
	defer devNull.Close()
	if got, ok, err := readNonTTYStdin(devNull); err != nil || ok || got != "" {
		t.Fatalf("devnull stdin must be skipped: got=%q ok=%v err=%v", got, ok, err)
	}
}

func TestSendFromStdinAndReadPaginationFlags(t *testing.T) {
	var gotBody string
	var gotReadURI string

	startUnixTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/conversations":
			_, _ = w.Write([]byte(`{"conversations":[{"id":"c-eng","kind":"public","slug":"eng"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/conversations/c-eng/messages":
			raw, _ := io.ReadAll(r.Body)
			var payload struct {
				BodyMarkdown string `json:"body_markdown"`
			}
			_ = json.Unmarshal(raw, &payload)
			gotBody = payload.BodyMarkdown
			_, _ = w.Write([]byte(`{"message":{"id":"m-1","seq":1}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/conversations/c-eng/messages":
			gotReadURI = r.URL.RequestURI()
			_, _ = w.Write([]byte(`{"messages":[],"read_seq":10,"following":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// Simulate heredoc stdin for `sumi send '#eng'`.
	dir := t.TempDir()
	stdinPath := filepath.Join(dir, "stdin.md")
	wantBody := "check `internal/cli/cli.go` and $PATH\n\nline 2"
	if err := os.WriteFile(stdinPath, []byte(wantBody), 0o600); err != nil {
		t.Fatalf("write stdin file: %v", err)
	}
	f, err := os.Open(stdinPath)
	if err != nil {
		t.Fatalf("open stdin file: %v", err)
	}
	origStdin := os.Stdin
	os.Stdin = f
	t.Cleanup(func() {
		os.Stdin = origStdin
		_ = f.Close()
	})

	var out bytes.Buffer
	if code := Run([]string{"send", "#eng"}, &out); code != 0 {
		t.Fatalf("send from stdin failed: code=%d out=%s", code, out.String())
	}
	if gotBody != wantBody {
		t.Fatalf("stdin body mismatch:\n got: %q\nwant: %q", gotBody, wantBody)
	}

	out.Reset()
	if code := Run([]string{"read", "#eng", "--limit", "15", "--after-seq", "42", "--before-seq", "99"}, &out); code != 0 {
		t.Fatalf("read with pagination flags failed: code=%d out=%s", code, out.String())
	}
	if gotReadURI != "/conversations/c-eng/messages?limit=15&after_seq=42&before_seq=99" {
		t.Fatalf("unexpected read URI: %s", gotReadURI)
	}
}
