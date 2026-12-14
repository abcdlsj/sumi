package bridge

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// DiscoveredServer describes a Sumi server discovered on the active Tailnet.
type DiscoveredServer struct {
	URL        string `json:"url"`
	Host       string `json:"host"`
	DNSName    string `json:"dns_name,omitempty"`
	OS         string `json:"os,omitempty"`
	AppVersion string `json:"app_version,omitempty"`
}

// DiscoverResult is returned by DiscoverServers.
type DiscoverResult struct {
	OK      bool               `json:"ok"`
	Servers []DiscoveredServer `json:"servers,omitempty"`
	Error   string             `json:"error,omitempty"`
}

type peerTarget struct {
	host       string
	dnsName    string
	os         string
	candidates []string
}

type sumiHealthPayload struct {
	Status     string `json:"status"`
	AppVersion string `json:"app_version"`
	WebHash    string `json:"web_hash"`
}

// DiscoverServers probes online peers on the Tailnet for a Sumi /api/v1/health endpoint.
func (m *Manager) DiscoverServers(timeoutMs int) DiscoverResult {
	m.mu.RLock()
	srv := m.srv
	lc := m.lc
	state := m.status.State
	watchCtx := m.watchCtx
	m.mu.RUnlock()

	if state != StateRunning || srv == nil || lc == nil {
		return DiscoverResult{OK: false, Error: "tailnet is not running"}
	}

	if timeoutMs <= 0 {
		timeoutMs = 3500
	} else if timeoutMs < 1000 {
		timeoutMs = 1000
	} else if timeoutMs > 10000 {
		timeoutMs = 10000
	}

	parent := watchCtx
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	st, err := lc.Status(ctx)
	if err != nil {
		return DiscoverResult{OK: false, Error: err.Error()}
	}

	var peers []peerTarget
	for _, peer := range st.Peer {
		if peer == nil || !peer.Online {
			continue
		}
		if strings.EqualFold(peer.OS, "iOS") || strings.EqualFold(peer.OS, "android") {
			continue
		}
		dnsName := strings.TrimSuffix(strings.TrimSpace(peer.DNSName), ".")
		var ip string
		for _, addr := range peer.TailscaleIPs {
			if addr.Is4() {
				ip = addr.String()
				break
			}
		}
		if ip == "" && len(peer.TailscaleIPs) > 0 {
			ip = peer.TailscaleIPs[0].String()
		}

		var candidates []string
		if dnsName != "" {
			candidates = []string{
				"https://" + dnsName + ":8087",
				"https://" + dnsName,
				"http://" + dnsName + ":8087",
			}
		} else if ip != "" {
			candidates = []string{
				"http://" + ip + ":8087",
			}
		} else {
			continue
		}

		host := strings.TrimSpace(peer.HostName)
		if host == "" {
			if dnsName != "" {
				host = strings.Split(dnsName, ".")[0]
			} else {
				host = ip
			}
		}
		peers = append(peers, peerTarget{
			host:       host,
			dnsName:    dnsName,
			os:         peer.OS,
			candidates: candidates,
		})
	}

	if len(peers) == 0 {
		return DiscoverResult{OK: true}
	}

	tr := &http.Transport{
		DialContext:         srv.Dial,
		DisableKeepAlives:   true,
		TLSHandshakeTimeout: 2 * time.Second,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr}

	found := discoverPeerTargets(ctx, client, peers)
	return DiscoverResult{OK: true, Servers: found}
}

func discoverPeerTargets(ctx context.Context, client *http.Client, peers []peerTarget) []DiscoveredServer {
	var (
		wg  sync.WaitGroup
		mu  sync.Mutex
		out []DiscoveredServer
	)

	// Limit total concurrent peer probes so we don't spike sockets on large tailnets.
	sem := make(chan struct{}, 8)

	for _, p := range peers {
		wg.Add(1)
		go func(peer peerTarget) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}

			type probeOutcome struct {
				idx     int
				url     string
				version string
			}
			results := make([]*probeOutcome, len(peer.candidates))
			var inner sync.WaitGroup
			for idx, base := range peer.candidates {
				inner.Add(1)
				go func(i int, baseURL string) {
					defer inner.Done()
					pCtx, pCancel := context.WithTimeout(ctx, 2*time.Second)
					defer pCancel()
					if version, ok := probeSumiHealth(pCtx, client, baseURL); ok {
						results[i] = &probeOutcome{idx: i, url: baseURL, version: version}
					}
				}(idx, base)
			}
			inner.Wait()

			// Pick the highest-priority candidate for this peer.
			for _, r := range results {
				if r != nil {
					mu.Lock()
					out = append(out, DiscoveredServer{
						URL:        r.url,
						Host:       peer.host,
						DNSName:    peer.dnsName,
						OS:         peer.os,
						AppVersion: r.version,
					})
					mu.Unlock()
					return
				}
			}
		}(p)
	}
	wg.Wait()

	sort.Slice(out, func(i, j int) bool {
		hi := strings.ToLower(out[i].Host)
		hj := strings.ToLower(out[j].Host)
		if hi != hj {
			return hi < hj
		}
		return out[i].URL < out[j].URL
	})
	return out
}

func probeSumiHealth(ctx context.Context, client *http.Client, baseURL string) (string, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/api/v1/health", nil)
	if err != nil {
		return "", false
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return "", false
	}
	var payload sumiHealthPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", false
	}
	if !strings.EqualFold(payload.Status, "ok") {
		return "", false
	}
	if payload.WebHash == "" && payload.AppVersion == "" {
		return "", false
	}
	return payload.AppVersion, true
}
