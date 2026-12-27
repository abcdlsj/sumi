package tailnet

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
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

var tailscaleJSON = func(ctx context.Context, args ...string) ([]byte, error) {
	bin := findTailscaleBinary()
	if bin == "" {
		return nil, errors.New("tailscale CLI not found on server host")
	}
	tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(tctx, bin, append(args, "--json")...).Output()
	if err != nil {
		return nil, fmt.Errorf("tailscale %s: %w", strings.Join(args, " "), err)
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

type serveConfig struct {
	TCP map[string]struct{ HTTPS bool }
	Web map[string]struct {
		Handlers map[string]struct{ Proxy string }
	}
}

// Match this listener, not other services sharing the same MagicDNS name.
func serveHTTPS(ctx context.Context, dns, port string) string {
	if dns == "" || port == "" {
		return ""
	}
	raw, err := tailscaleJSON(ctx, "serve", "status")
	var config serveConfig
	if err != nil || json.Unmarshal(raw, &config) != nil {
		return ""
	}
	var best uint64
	for addr, site := range config.Web {
		host, external, err := net.SplitHostPort(addr)
		if err != nil || !strings.EqualFold(cleanDNSName(host), dns) || !config.TCP[external].HTTPS {
			continue
		}
		n, err := strconv.ParseUint(external, 10, 16)
		if err != nil || n == 0 {
			continue
		}
		// More specific Serve mounts can send the Computer credential elsewhere.
		proxy := site.Handlers["/"].Proxy
		if _, ok := site.Handlers["/ws/"]; ok {
			continue
		}
		if _, ok := site.Handlers["/ws/computer"]; ok {
			continue
		}
		target, err := url.Parse(proxy)
		if err != nil || target.Scheme != "http" || target.Port() != port || target.User != nil ||
			(target.Path != "" && target.Path != "/") || target.RawQuery != "" || target.Fragment != "" {
			continue
		}
		if h := target.Hostname(); !strings.EqualFold(h, "localhost") && h != "127.0.0.1" && h != "::1" {
			continue
		}
		// Prefer the same port, then the lowest matching HTTPS port.
		if external == port {
			best = n
			break
		}
		if best == 0 || n < best {
			best = n
		}
	}
	if best == 0 {
		return ""
	}
	if best == 443 {
		return "https://" + dns
	}
	return "https://" + net.JoinHostPort(dns, strconv.FormatUint(best, 10))
}

func suggestServerURL(ctx context.Context, selfIP, selfDNS, fallbackOrigin string) string {
	scheme, port, host := "http", "", selfIP
	if u, err := url.Parse(strings.TrimSpace(fallbackOrigin)); err == nil && u.Host != "" {
		if u.Scheme == "http" || u.Scheme == "https" {
			scheme = u.Scheme
		}
		port = u.Port()
		if scheme == "https" && selfDNS != "" && strings.EqualFold(u.Hostname(), selfDNS) {
			host = selfDNS
		}
	}
	// A reverse proxy may have changed the request's host and port.
	localPort := port
	if addr, ok := ctx.Value(http.LocalAddrContextKey).(*net.TCPAddr); ok {
		localPort = strconv.Itoa(addr.Port)
	}
	if served := serveHTTPS(ctx, selfDNS, localPort); served != "" {
		return served
	}
	if host == "" {
		host = selfDNS
	}
	if host == "" {
		return ""
	}
	if port != "" {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return scheme + "://" + host
}

// Discover queries the local host's Tailscale daemon for online macOS/Linux peers.
// When probeSSH is true, unconnected peers are probed in parallel via non-interactive SSH.
func Discover(ctx context.Context, probeSSH bool, existingHostnames map[string]bool, fallbackOrigin string) DiscoveryResult {
	raw, err := tailscaleJSON(ctx, "status")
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
		SuggestedServerURL: suggestServerURL(ctx, selfIP, selfDNS, fallbackOrigin),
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

//go:embed install.sh
var installScript string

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

	provisionScript := `
PATH="$HOME/.sumi/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
ERR_PREFIX=ERR=
INSTALLED=0
` + installScript + `
VER=$("$BIN" version 2>/dev/null | head -n 1 || true)
mkdir -p "$HOME/.sumi"
nohup "$BIN" computer --server "$1" --token "$2" </dev/null >>"$HOME/.sumi/computer.log" 2>&1 &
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
