package bridge

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDiscoverPeerTargetsPrioritizesSumiAndFiltersNonSumi(t *testing.T) {
	sumiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/health" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"app_version":"6.16.0","status":"ok","version":2,"web_hash":"6f3b8c4bf578"}`))
	}))
	defer sumiSrv.Close()

	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}))
	defer otherSrv.Close()

	peers := []peerTarget{
		{
			host:       "bilibili",
			dnsName:    "bilibili.tail3d6e0.ts.net",
			os:         "macOS",
			candidates: []string{otherSrv.URL, sumiSrv.URL},
		},
		{
			host:       "other-box",
			dnsName:    "other.tail3d6e0.ts.net",
			os:         "linux",
			candidates: []string{otherSrv.URL},
		},
	}

	found := discoverPeerTargets(context.Background(), http.DefaultClient, peers)
	if len(found) != 1 {
		t.Fatalf("expected 1 Sumi server, got %d (%+v)", len(found), found)
	}
	if found[0].URL != sumiSrv.URL || found[0].Host != "bilibili" || found[0].AppVersion != "6.16.0" {
		t.Fatalf("unexpected discovered server: %+v", found[0])
	}
}
