package app

import (
	"reflect"
	"testing"
)

func TestParseMentionNamesSkipsCode(t *testing.T) {
	cases := []struct {
		body      string
		wantAll   bool
		wantNames []string
	}{
		{"hi @Ink and @all", true, []string{"ink"}},
		{"quoted `@all` is not a mention", false, nil},
		{"``@all`` double ticks too, but @Kitt counts", false, []string{"kitt"}},
		{"```\nsumi send @all\n```\nafter @Ship", false, []string{"ship"}},
		{"~~~sh\n@all\n~~~", false, nil},
		{"unclosed fence\n```\n@all", false, nil},
		{"a lone ` backtick then @Ink", false, []string{"ink"}},
		{"email a@b.com is not a mention", false, nil},
	}
	for _, c := range cases {
		all, names := parseMentionNames(c.body)
		if all != c.wantAll || !reflect.DeepEqual(names, c.wantNames) {
			t.Errorf("parseMentionNames(%q) = %v %v, want %v %v", c.body, all, names, c.wantAll, c.wantNames)
		}
	}
}
