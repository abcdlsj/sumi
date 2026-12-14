package tailnet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Peer describes an online macOS or Linux machine on the local host's Tailnet.
type Peer struct {
	ID            string `json:"id"`
	Hostname      string `json:"hostname"`
	DNSName       string `json:"dns_name,omitempty"`
	IP            string `json:"ip"`
	OS            string `json:"os"` // "macos" | "linux"
	Online        bool   `json:"online"`
	Connected     bool   `json:"connected"`
	SSHReachable  *bool  `json:"ssh_reachable,omitempty"`
	SumiInstalled *bool  `json:"sumi_installed,omitempty"`
	SumiPath      string `json:"sumi_path,omitempty"`
	SumiVersion   string `json:"sumi_version,omitempty"`
	SumiRunning   *bool  `json:"sumi_running,omitempty"`
	Arch          string `json:"arch,omitempty"`
	ProbeError    string `json:"probe_error,omitempty"`
}

// DiscoveryResult is returned to the UI when scanning the server host's Tailnet.
type DiscoveryResult struct {
	Available          bool   `json:"available"`
	Reason             string `json:"reason,omitempty"`
	SelfHostname       string `json:"self_hostname,omitempty"`
	SelfDNSName        string `json:"self_dns_name,omitempty"`
	SelfIP             string `json:"self_ip,omitempty"`
	SuggestedServerURL string `json:"suggested_server_url,omitempty"`
	Peers              []Peer `json:"peers"`
}

// ProvisionResult reports what happened when connecting a Tailnet peer over SSH.
type ProvisionResult struct {
	Installed bool   `json:"installed"`
	Started   bool   `json:"started"`
	Version   string `json:"version,omitempty"`
}

type statusJSON struct {
	BackendState string                `json:"BackendState"`
	Self         statusPeer            `json:"Self"`
	Peer         map[string]statusPeer `json:"Peer"`
}

type statusPeer struct {
	ID           string   `json:"ID"`
	HostName     string   `json:"HostName"`
	DNSName      string   `json:"DNSName"`
	OS           string   `json:"OS"`
	TailscaleIPs []string `json:"TailscaleIPs"`
	Online       bool     `json:"Online"`
}

// runTailscaleStatus is overridden in unit tests.
var runTailscaleStatus = func(ctx context.Context) ([]byte, error) {
	bin := findTailscaleBinary()
	if bin == "" {
		return nil, errors.New("tailscale CLI not found on server host")
	}
	tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(tctx, bin, "status", "--json").Output()
	if err != nil {
		return nil, fmt.Errorf("tailscale status: %w", err)
	}
	return out, nil
}

// runSSHCommand executes a shell script via stdin on a validated Tailscale peer IP with BatchMode enabled.
// Overridden in unit tests.
var runSSHCommand = func(ctx context.Context, ip, stdinScript string, scriptArgs ...string) (string, string, error) {
	sshBin, err := exec.LookPath("ssh")
	if err != nil {
		return "", "", errors.New("ssh client not found on server host")
	}
	remoteCmd := "sh -s"
	if len(scriptArgs) > 0 {
		quoted := make([]string, len(scriptArgs))
		for i, a := range scriptArgs {
			quoted[i] = shellSingleQuote(a)
		}
		remoteCmd = "sh -s -- " + strings.Join(quoted, " ")
	}
	args := []string{
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=3",
		"-o", "StrictHostKeyChecking=accept-new",
		"-o", "NumberOfPasswordPrompts=0",
		"--",
		ip,
		remoteCmd,
	}
	cmd := exec.CommandContext(ctx, sshBin, args...)
	cmd.Stdin = strings.NewReader(stdinScript)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err = cmd.Run()
	return stdout.String(), stderr.String(), err
}

func findTailscaleBinary() string {
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p
	}
	for _, candidate := range []string{
		"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
		"/usr/local/bin/tailscale",
		"/opt/homebrew/bin/tailscale",
		"/usr/bin/tailscale",
	} {
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate
		}
	}
	return ""
}

func normalizeOS(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "macos", "darwin":
		return "macos", true
	case "linux":
		return "linux", true
	default:
		return "", false
	}
}

func firstIPv4(ips []string) string {
	for _, raw := range ips {
		ip := net.ParseIP(strings.TrimSpace(raw))
		if ip != nil && ip.To4() != nil {
			return ip.String()
		}
	}
	for _, raw := range ips {
		ip := net.ParseIP(strings.TrimSpace(raw))
		if ip != nil {
			return ip.String()
		}
	}
	return ""
}

func cleanDNSName(raw string) string {
	return strings.TrimSuffix(strings.TrimSpace(raw), ".")
}

func suggestServerURL(selfIP, selfDNS, fallbackOrigin string) string {
	host := selfIP
	if host == "" {
		host = selfDNS
	}
	if host == "" {
		return ""
	}
	scheme := "http"
	port := ""
	if u, err := url.Parse(strings.TrimSpace(fallbackOrigin)); err == nil && u.Host != "" {
		if u.Scheme == "http" || u.Scheme == "https" {
			scheme = u.Scheme
		}
		port = u.Port()
	}
	if port != "" {
		return fmt.Sprintf("%s://%s", scheme, net.JoinHostPort(host, port))
	}
	return fmt.Sprintf("%s://%s", scheme, host)
}

// Discover queries the local host's Tailscale daemon for online macOS/Linux peers.
// When probeSSH is true, unconnected peers are probed in parallel via non-interactive SSH.
func Discover(ctx context.Context, probeSSH bool, existingHostnames map[string]bool, fallbackOrigin string) DiscoveryResult {
	raw, err := runTailscaleStatus(ctx)
	if err != nil {
		return DiscoveryResult{
			Available: false,
			Reason:    err.Error(),
			Peers:     []Peer{},
		}
	}
	var st statusJSON
	if err := json.Unmarshal(raw, &st); err != nil {
		return DiscoveryResult{
			Available: false,
			Reason:    "invalid tailscale status output",
			Peers:     []Peer{},
		}
	}
	if st.BackendState != "Running" {
		reason := "Tailscale is not running on this server"
		if st.BackendState != "" {
			reason = fmt.Sprintf("Tailscale state is %s", st.BackendState)
		}
		return DiscoveryResult{
			Available: false,
			Reason:    reason,
			Peers:     []Peer{},
		}
	}

	selfIP := firstIPv4(st.Self.TailscaleIPs)
	selfDNS := cleanDNSName(st.Self.DNSName)
	peers := make([]Peer, 0, len(st.Peer))
	for id, p := range st.Peer {
		if !p.Online {
			continue
		}
		osName, ok := normalizeOS(p.OS)
		if !ok {
			continue
		}
		ip := firstIPv4(p.TailscaleIPs)
		if ip == "" {
			continue
		}
		peerID := p.ID
		if peerID == "" {
			peerID = id
		}
		hostname := strings.TrimSpace(p.HostName)
		dnsName := cleanDNSName(p.DNSName)
		if hostname == "" {
			hostname = dnsName
		}
		connected := isConnected(existingHostnames, hostname, dnsName, ip)
		peers = append(peers, Peer{
			ID:        peerID,
			Hostname:  hostname,
			DNSName:   dnsName,
			IP:        ip,
			OS:        osName,
			Online:    true,
			Connected: connected,
		})
	}

	sort.Slice(peers, func(i, j int) bool {
		if peers[i].Connected != peers[j].Connected {
			return !peers[i].Connected
		}
		return strings.ToLower(peers[i].Hostname) < strings.ToLower(peers[j].Hostname)
	})

	if probeSSH && len(peers) > 0 {
		const maxProbes = 12
		const concurrency = 6
		sem := make(chan struct{}, concurrency)
		var wg sync.WaitGroup
		probed := 0
		for i := range peers {
			if peers[i].Connected {
				continue
			}
			if probed >= maxProbes {
				break
			}
			probed++
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				probePeerSSH(ctx, &peers[idx])
			}(i)
		}
		wg.Wait()
	}

	return DiscoveryResult{
		Available:          true,
		SelfHostname:       strings.TrimSpace(st.Self.HostName),
		SelfDNSName:        selfDNS,
		SelfIP:             selfIP,
		SuggestedServerURL: suggestServerURL(selfIP, selfDNS, fallbackOrigin),
		Peers:              peers,
	}
}

func isConnected(existing map[string]bool, names ...string) bool {
	if len(existing) == 0 {
		return false
	}
	for _, n := range names {
		k := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(n), ".local"))
		if k != "" && existing[k] {
			return true
		}
	}
	return false
}

const sshProbeScript = `
PATH="$HOME/.sumi/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
ARCH=$(uname -m 2>/dev/null || true)
BIN=$(command -v sumi 2>/dev/null || true)
if [ -z "$BIN" ] && [ -x "$HOME/.sumi/bin/sumi" ]; then BIN="$HOME/.sumi/bin/sumi"; fi
VER=""
if [ -n "$BIN" ]; then VER=$("$BIN" version 2>/dev/null | head -n 1 || true); fi
RUN=0
if [ -S "$HOME/.sumi/run/computer.ctl.sock" ]; then RUN=1; fi
printf "ARCH=%s\nBIN=%s\nVER=%s\nRUN=%s\n" "$ARCH" "$BIN" "$VER" "$RUN"
`

func probePeerSSH(ctx context.Context, p *Peer) {
	pctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	stdout, _, err := runSSHCommand(pctx, p.IP, sshProbeScript)
	if err != nil {
		f := false
		p.SSHReachable = &f
		return
	}
	t := true
	p.SSHReachable = &t
	vals := parseKV(stdout)
	p.Arch = normalizeArch(vals["ARCH"])
	p.SumiPath = vals["BIN"]
	installed := p.SumiPath != ""
	p.SumiInstalled = &installed
	p.SumiVersion = strings.TrimSpace(vals["VER"])
	running := vals["RUN"] == "1"
	p.SumiRunning = &running
}

func parseKV(s string) map[string]string {
	out := make(map[string]string)
	for _, line := range strings.Split(s, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok {
			out[k] = strings.TrimSpace(v)
		}
	}
	return out
}

func normalizeArch(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "arm64", "aarch64":
		return "arm64"
	case "x86_64", "amd64":
		return "amd64"
	default:
		return strings.TrimSpace(raw)
	}
}

var validHexToken = regexp.MustCompile(`^[a-fA-F0-9]{16,128}$`)

// Provision installs sumi (when missing and installIfMissing is true) and launches
// `sumi computer` in the background on a verified Tailnet peer over SSH.
func Provision(ctx context.Context, peer Peer, serverURL, token string, installIfMissing bool) (ProvisionResult, error) {
	if net.ParseIP(peer.IP) == nil {
		return ProvisionResult{}, errors.New("invalid peer IP address")
	}
	u, err := url.Parse(strings.TrimSpace(serverURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ProvisionResult{}, errors.New("server_url must be a valid http:// or https:// URL")
	}
	cleanURL := strings.TrimRight(u.String(), "/")
	if strings.ContainsAny(cleanURL, "'\"\\\n\r;&|$`") {
		return ProvisionResult{}, errors.New("server_url contains unsupported characters")
	}
	if !validHexToken.MatchString(token) {
		return ProvisionResult{}, errors.New("invalid computer token")
	}

	installFlag := "0"
	if installIfMissing {
		installFlag = "1"
	}

	const provisionScript = `
set -e
PATH="$HOME/.sumi/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
SERVER_URL="$1"
TOKEN="$2"
ALLOW_INSTALL="$3"
INSTALLED=0

BIN=$(command -v sumi 2>/dev/null || true)
if [ -z "$BIN" ] && [ -x "$HOME/.sumi/bin/sumi" ]; then BIN="$HOME/.sumi/bin/sumi"; fi

if [ -z "$BIN" ]; then
  if [ "$ALLOW_INSTALL" != "1" ]; then
    echo "ERR=sumi binary not found on remote host" >&2
    exit 1
  fi
  OS_RAW=$(uname -s)
  ARCH_RAW=$(uname -m)
  case "$OS_RAW" in
    Darwin) OS_TARGET="apple-darwin" ;;
    Linux) OS_TARGET="unknown-linux-gnu" ;;
    *) echo "ERR=unsupported OS: $OS_RAW" >&2; exit 1 ;;
  esac
  case "$ARCH_RAW" in
    arm64|aarch64) ARCH_TARGET="aarch64" ;;
    x86_64|amd64) ARCH_TARGET="x86_64" ;;
    *) echo "ERR=unsupported arch: $ARCH_RAW" >&2; exit 1 ;;
  esac
  TARGET="${ARCH_TARGET}-${OS_TARGET}"
  VER=$(curl -fsSL "https://github.com/abcdlsj/sumi/releases/latest/download/latest.json" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  if [ -z "$VER" ]; then
    VER=$(curl -fsSL "https://api.github.com/repos/abcdlsj/sumi/releases/latest" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\?\([^"]*\)".*/\1/p' | head -n 1)
  fi
  if [ -z "$VER" ]; then
    echo "ERR=failed to resolve latest sumi release version" >&2
    exit 1
  fi
  mkdir -p "$HOME/.sumi/releases/v${VER}" "$HOME/.sumi/bin"
  TMP_BIN="$HOME/.sumi/releases/v${VER}/sumi.tmp.$$"
  FINAL_BIN="$HOME/.sumi/releases/v${VER}/sumi"
  curl -fsSL "https://github.com/abcdlsj/sumi/releases/download/v${VER}/sumi-${VER}-${TARGET}" -o "$TMP_BIN"
  chmod 0755 "$TMP_BIN"
  mv -f "$TMP_BIN" "$FINAL_BIN"
  ln -sfn "$FINAL_BIN" "$HOME/.sumi/bin/sumi"
  BIN="$HOME/.sumi/bin/sumi"
  INSTALLED=1
fi

VER=$("$BIN" version 2>/dev/null | head -n 1 || true)
mkdir -p "$HOME/.sumi"
nohup "$BIN" computer --server "$SERVER_URL" --token "$TOKEN" </dev/null >>"$HOME/.sumi/computer.log" 2>&1 &
PID=$!
sleep 1
if ! kill -0 "$PID" 2>/dev/null; then
  echo "ERR=sumi computer exited immediately; check ~/.sumi/computer.log on the remote host" >&2
  exit 1
fi
printf "INSTALLED=%s\nSTARTED=1\nVER=%s\n" "$INSTALLED" "$VER"
`

	pctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	stdout, stderr, err := runSSHCommand(pctx, peer.IP, provisionScript, cleanURL, token, installFlag)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if idx := strings.Index(msg, "ERR="); idx >= 0 {
			msg = strings.TrimSpace(msg[idx+4:])
			if nl := strings.IndexByte(msg, '\n'); nl >= 0 {
				msg = msg[:nl]
			}
		}
		if msg == "" {
			msg = "SSH provisioning failed; verify Tailscale SSH or key auth to this machine"
		}
		return ProvisionResult{}, errors.New(msg)
	}
	vals := parseKV(stdout)
	return ProvisionResult{
		Installed: vals["INSTALLED"] == "1",
		Started:   vals["STARTED"] == "1",
		Version:   vals["VER"],
	}, nil
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
