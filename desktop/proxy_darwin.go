//go:build darwin

package main

import (
	"context"
	"net"
	"os/exec"
	"strings"
	"time"

	"github.com/abcdlsj/sumi/internal/computer"
)

func detectSystemHTTPProxy(ctx context.Context) string {
	pCtx, cancel := context.WithTimeout(ctx, 1*time.Second)
	defer cancel()
	out, err := exec.CommandContext(pCtx, "/usr/sbin/scutil", "--proxy").Output()
	if err != nil {
		return ""
	}
	return parseScutilProxy(string(out))
}

func parseScutilProxy(out string) string {
	vals := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if key != "" && val != "" {
			vals[key] = val
		}
	}
	candidates := []struct {
		enableKey string
		hostKey   string
		portKey   string
		scheme    string
	}{
		{"HTTPEnable", "HTTPProxy", "HTTPPort", "http"},
		{"HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http"},
		{"SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5"},
	}
	for _, c := range candidates {
		if vals[c.enableKey] != "1" {
			continue
		}
		host := vals[c.hostKey]
		port := vals[c.portKey]
		if host == "" || port == "" || port == "0" {
			continue
		}
		raw := c.scheme + "://" + net.JoinHostPort(host, port)
		if normalized, err := computer.NormalizeHTTPProxy(raw); err == nil && normalized != "" {
			return normalized
		}
	}
	return ""
}
