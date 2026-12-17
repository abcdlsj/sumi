package cli

import (
	"testing"
	"time"
)

func TestParseScheduleAt(t *testing.T) {
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 17, 6, 0, 0, 0, time.UTC)
	cases := map[string]time.Time{
		"+30m":                 now.Add(30 * time.Minute),
		"+2h":                  now.Add(2 * time.Hour),
		"2026-12-17 14:30":     time.Date(2026, 12, 17, 6, 30, 0, 0, time.UTC),
		"2026-12-17T14:30:00Z": time.Date(2026, 12, 17, 14, 30, 0, 0, time.UTC),
	}
	for in, want := range cases {
		got, err := parseScheduleAt(in, loc, now)
		if err != nil || !got.Equal(want) {
			t.Fatalf("parseScheduleAt(%q) = %v, %v; want %v", in, got, err, want)
		}
	}
	for _, bad := range []string{"+-5m", "+abc", "tomorrow", ""} {
		if _, err := parseScheduleAt(bad, loc, now); err == nil {
			t.Fatalf("parseScheduleAt(%q) should fail", bad)
		}
	}
}
