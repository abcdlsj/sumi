//go:build darwin

package main

import "testing"

func TestParseScutilProxy(t *testing.T) {
	cases := []struct {
		name string
		out  string
		want string
	}{
		{
			name: "http proxy enabled",
			out: `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}`,
			want: "http://127.0.0.1:7890",
		},
		{
			name: "https fallback",
			out: `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}`,
			want: "http://127.0.0.1:7897",
		},
		{
			name: "socks fallback",
			out: `<dictionary> {
  HTTPEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : ::1
}`,
			want: "socks5://[::1]:7891",
		},
		{
			name: "all disabled",
			out: `<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
}`,
			want: "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseScutilProxy(tc.out); got != tc.want {
				t.Fatalf("parseScutilProxy() = %q, want %q", got, tc.want)
			}
		})
	}
}
