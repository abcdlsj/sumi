package cli

import (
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
