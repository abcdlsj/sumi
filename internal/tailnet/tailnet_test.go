package tailnet

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestDiscoverFiltersPeersAndProbesSSH(t *testing.T) {
	origStatus := runTailscaleStatus
	origSSH := runSSHCommand
	t.Cleanup(func() {
		runTailscaleStatus = origStatus
		runSSHCommand = origSSH
	})

	runTailscaleStatus = func(context.Context) ([]byte, error) {
		return []byte(`{
			"BackendState": "Running",
			"Self": {
				"ID": "self-1",
				"HostName": "mbp14",
				"DNSName": "mbp14.tail123.ts.net.",
				"OS": "macOS",
				"TailscaleIPs": ["100.64.0.1", "fd7a::1"],
				"Online": true
			},
			"Peer": {
				"k1": {"ID": "p-linux", "HostName": "dev-box", "DNSName": "dev-box.tail123.ts.net.", "OS": "linux", "TailscaleIPs": ["100.64.0.2"], "Online": true},
				"k2": {"ID": "p-mac", "HostName": "studio-mac", "DNSName": "studio-mac.tail123.ts.net.", "OS": "macOS", "TailscaleIPs": ["100.64.0.3"], "Online": true},
				"k3": {"ID": "p-ios", "HostName": "iphone", "DNSName": "iphone.tail123.ts.net.", "OS": "iOS", "TailscaleIPs": ["100.64.0.4"], "Online": true},
				"k4": {"ID": "p-off", "HostName": "offline-box", "DNSName": "offline-box.tail123.ts.net.", "OS": "linux", "TailscaleIPs": ["100.64.0.5"], "Online": false}
			}
		}`), nil
	}

	runSSHCommand = func(_ context.Context, ip, _ string, _ ...string) (string, string, error) {
		if ip == "100.64.0.2" {
			return "ARCH=x86_64\nBIN=/home/dev/.sumi/bin/sumi\nVER=6.16.0\nRUN=0\n", "", nil
		}
		return "", "Permission denied", errors.New("exit 255")
	}

	res := Discover(context.Background(), true, map[string]bool{"studio-mac": true}, "http://127.0.0.1:8087")
	if !res.Available {
		t.Fatalf("expected available=true, got reason=%q", res.Reason)
	}
	if res.SuggestedServerURL != "http://100.64.0.1:8087" {
		t.Fatalf("suggested_server_url=%q, want http://100.64.0.1:8087", res.SuggestedServerURL)
	}
	if len(res.Peers) != 2 {
		t.Fatalf("expected 2 online macOS/Linux peers, got %d: %+v", len(res.Peers), res.Peers)
	}
	// Unconnected peer comes first.
	if res.Peers[0].Hostname != "dev-box" || res.Peers[0].Connected {
		t.Fatalf("expected dev-box first unconnected, got %+v", res.Peers[0])
	}
	if res.Peers[0].SSHReachable == nil || !*res.Peers[0].SSHReachable {
		t.Fatalf("expected dev-box ssh_reachable=true")
	}
	if res.Peers[0].SumiInstalled == nil || !*res.Peers[0].SumiInstalled || res.Peers[0].SumiVersion != "6.16.0" {
		t.Fatalf("expected dev-box sumi installed 6.16.0, got %+v", res.Peers[0])
	}
	if res.Peers[1].Hostname != "studio-mac" || !res.Peers[1].Connected {
		t.Fatalf("expected studio-mac connected, got %+v", res.Peers[1])
	}
}

func TestProvisionValidationAndSuccess(t *testing.T) {
	origSSH := runSSHCommand
	t.Cleanup(func() { runSSHCommand = origSSH })

	var gotIP string
	var gotArgs []string
	runSSHCommand = func(_ context.Context, ip, _ string, args ...string) (string, string, error) {
		gotIP = ip
		gotArgs = append([]string(nil), args...)
		return "INSTALLED=1\nSTARTED=1\nVER=6.16.0\n", "", nil
	}

	peer := Peer{ID: "p-1", Hostname: "dev-box", IP: "100.64.0.2", OS: "linux"}
	// Reject invalid server URL and non-hex token.
	if _, err := Provision(context.Background(), peer, "http://100.64.0.1:8087;rm -rf /", "abcdef0123456789abcdef", true); err == nil {
		t.Fatalf("expected error for metacharacters in serverURL")
	}
	if _, err := Provision(context.Background(), peer, "http://100.64.0.1:8087", "not-a-hex-token!", true); err == nil {
		t.Fatalf("expected error for invalid token")
	}

	out, err := Provision(context.Background(), peer, "http://100.64.0.1:8087/", "0123456789abcdef0123456789abcdef", true)
	if err != nil {
		t.Fatalf("provision failed: %v", err)
	}
	if !out.Installed || !out.Started || out.Version != "6.16.0" {
		t.Fatalf("unexpected provision result: %+v", out)
	}
	if gotIP != "100.64.0.2" {
		t.Fatalf("gotIP=%q", gotIP)
	}
	if len(gotArgs) != 3 || gotArgs[0] != "http://100.64.0.1:8087" || !strings.HasPrefix(gotArgs[1], "012345") || gotArgs[2] != "1" {
		t.Fatalf("unexpected script args: %+v", gotArgs)
	}
}
