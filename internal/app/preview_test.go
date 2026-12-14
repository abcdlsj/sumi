package app

import "testing"

func TestPreviewTextStripsMarkdown(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "bold and inline code",
			in:   "**【tab patch 逻辑】专用 thread**：`patch_tab`",
			want: "【tab patch 逻辑】专用 thread：patch_tab",
		},
		{
			name: "branch inline code keeps underscores",
			in:   "当前状态（分支 `feat/app-home-tab/sumi_agent_workspace`）",
			want: "当前状态（分支 feat/app-home-tab/sumi_agent_workspace）",
		},
		{
			name: "headings lists quotes links images",
			in:   "### Title\n> quoted line\n- see [docs](https://example.com) and ![shot](a.png)",
			want: "Title quoted line see docs and shot",
		},
		{
			name: "fenced code block",
			in:   "check this:\n```go\nfmt.Println(1)\n```",
			want: "check this: fmt.Println(1)",
		},
		{
			name: "strikethrough and italics",
			in:   "~~old~~ *new* __bold__",
			want: "old new bold",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := previewText(tc.in); got != tc.want {
				t.Fatalf("previewText(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
